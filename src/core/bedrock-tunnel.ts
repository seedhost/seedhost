import { safeDirectEndpoint, PlayitApiRefusal } from './playit-network.js';
import { AGENT_CHECK_IN_MS, AGENT_OVER_LIMIT_HELP, agentLogRefusal, createOnceAgentCheckedIn } from './public-address.js';

/*
 * The Bedrock half of a public address: one playit "minecraft-bedrock" UDP tunnel per world, carried by the same
 * agent as the world's Java tunnel (a server's own agent, or the hosting group's agent). Bedrock players need both
 * the address and the port, so an endpoint is only reported when playit lists both.
 */

export type PlayitApi = (key: string, route: string, payload?: unknown) => Promise<any>;
export interface BedrockEndpoint { address: string; port: number }
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const EDGE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,6}(?:ply\.gg|joinmc\.link)$/;
const portOK = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The address and port a Bedrock player types, from playit's tunnel listing; null until playit assigned both. */
export function bedrockEndpoint(tunnel: any): BedrockEndpoint | null {
  const entries = Array.isArray(tunnel?.connect_addresses) ? tunnel.connect_addresses.slice(0, 32) : [];
  let numeric: BedrockEndpoint | null = null;
  for (const entry of entries) {
    const value = entry?.value, raw = value?.address;
    if (typeof raw !== 'string' || raw.length > 300) continue;
    const withPort = /^([^:]+):(\d{1,5})$/.exec(raw);
    const host = (withPort ? withPort[1]! : raw).toLowerCase();
    const port = withPort ? Number(withPort[2]) : value?.default_port;
    if (!portOK(port)) continue;
    if (EDGE.test(host)) return { address: host, port };
    const direct = safeDirectEndpoint({ host, port });
    if (direct && !numeric) numeric = { address: direct.host, port: direct.port };
  }
  return numeric;
}

const isBedrock = (tunnel: any, agentId: string, name?: string) =>
  uuid(tunnel?.id) && tunnel?.tunnel_type === 'minecraft-bedrock' && tunnel?.origin?.details?.agent_id === agentId && (name === undefined || tunnel?.name === name);
function localPortOf(tunnel: any): number | null {
  const fields = tunnel?.origin?.details?.config_data?.fields;
  if (!Array.isArray(fields)) return null;
  const ip = fields.filter((f: any) => f?.name === 'local_ip'), port = fields.filter((f: any) => f?.name === 'local_port');
  return ip.length === 1 && port.length === 1 && ip[0].value === '127.0.0.1' && /^\d{1,5}$/.test(String(port[0].value)) ? Number(port[0].value) : null;
}
async function list(api: PlayitApi, key: string): Promise<any[]> {
  const data = await api(key, '/v1/tunnels/list');
  if (!Array.isArray(data?.tunnels) || data.tunnels.length > 1000 || data.tunnels.some((row: any) => !uuid(row?.id))) throw new Error('Unexpected playit tunnel list');
  return data.tunnels;
}

function requireEnabled(entry: any): void {
  if (entry.origin?.details?.config_invalid || (entry.port_type != null && entry.port_type !== 'udp')) {
    throw new Error('The Bedrock tunnel configuration is invalid. Check the UDP route on playit.gg.');
  }
  if (entry.user_enabled === false || entry.disabled_by_admin === true) {
    throw new Error('The Bedrock tunnel is disabled on playit.gg. Check it in your playit account.');
  }
}

function offline(tunnel: any): boolean {
  const reasons = tunnel.offline_reasons;
  return reasons != null && (!Array.isArray(reasons) || reasons.length > 0);
}

/** Check an earlier Bedrock reservation against the same snapshot as Java, without moving or creating it. */
export function confirmedBedrockEndpoint(tunnels: any[], agentId: string, name: string, localPort: number, tunnelId: string): BedrockEndpoint | null {
  const routes = tunnels.filter(row => isBedrock(row, agentId, name));
  if (routes.length !== 1 || routes[0].id !== tunnelId || localPortOf(routes[0]) !== localPort) {
    throw new Error('The Bedrock tunnel is missing or its route changed on playit.gg. Check it in your playit account.');
  }
  requireEnabled(routes[0]);
  if (offline(routes[0])) throw new Error('The Bedrock tunnel is offline. Check that the playit agent is connected.');
  return bedrockEndpoint(routes[0]);
}

export interface BedrockTunnelOptions {
  agentId: string;
  name: string;
  localPort: number;
  pollMs?: number;
  createVisibleMs?: number;
  agentReadyMs?: number;
  agentLogPath?: string;
  /** Poll only this prior reservation: health checks must not re-create or move it. */
  expectedTunnelId?: string;
  /** A group starts the agent and checks its tunnel in parallel. */
  settleMs?: number;
  /** Resolves once the agent has started (or failed to); the settling time counts from there. */
  agentReady?: Promise<void>;
}

/** Exactly one Bedrock tunnel with this name on this agent, forwarding to 127.0.0.1:localPort. Never a second one. */
export async function ensureBedrockTunnel(api: PlayitApi, key: string, options: BedrockTunnelOptions): Promise<{ tunnelId: string; endpoint: BedrockEndpoint | null }> {
  const { agentId, name, localPort } = options;
  if (!uuid(agentId) || typeof name !== 'string' || !/^Seed Hosting Bedrock [\w -]{1,80}$/.test(name) || !portOK(localPort)) throw new Error('Invalid Bedrock tunnel request');
  const lookup = async () => {
    const tunnels = (await list(api, key)).filter(t => isBedrock(t, agentId, name));
    if (tunnels.length > 1) throw new Error('playit lists more than one Bedrock tunnel for this world. Remove the extra one in your playit account.');
    return tunnels[0];
  };
  let tunnel = await lookup();
  if (options.expectedTunnelId && (!tunnel || tunnel.id !== options.expectedTunnelId || localPortOf(tunnel) !== localPort)) {
    throw new Error('The Bedrock tunnel is missing or its route changed on playit.gg. Check it in your playit account.');
  }
  if (!tunnel) {
    const request = {
      name, tunnel_type: 'minecraft-bedrock', port_type: 'udp', port_count: 1,
      origin: { type: 'agent', data: { agent_id: agentId, local_ip: '127.0.0.1', local_port: localPort } }, enabled: true,
      alloc: { type: 'region', details: { region: 'global' } }, firewall_id: null, proxy_protocol: null,
    };
    const created = await createOnceAgentCheckedIn(
      () => api(key, '/tunnels/create', request),
      {
        waitMs: options.agentReadyMs ?? AGENT_CHECK_IN_MS,
        pollMs: options.pollMs ?? 2000,
        refusal: options.agentLogPath ? () => agentLogRefusal(options.agentLogPath!, AGENT_OVER_LIMIT_HELP) : undefined,
        message: 'playit hasn’t seen this PC’s playit agent come online yet, so it can’t make the Bedrock address. Try again in a minute.',
      },
    );
    // playit lists a new tunnel a few seconds after acknowledging it.
    const deadline = Date.now() + (options.createVisibleMs ?? 60_000);
    for (;;) {
      tunnel = await lookup();
      if (tunnel && (!uuid(created?.id) || tunnel.id === created.id)) break;
      if (Date.now() >= deadline) throw new Error('playit accepted the Bedrock address but has not listed it yet. It is checked again on the next start.');
      await sleep(Math.max(1, options.pollMs ?? 2000));
    }
  }
  requireEnabled(tunnel);
  const previousPort = localPortOf(tunnel);
  if (!portOK(previousPort)) throw new Error('The Bedrock tunnel was changed outside SeedHost. It was not moved.');
  if (previousPort !== localPort) {
    // Same tunnel, same public address and port: only where it forwards to on this PC changes.
    await api(key, '/tunnels/update', { tunnel_id: tunnel.id, local_ip: '127.0.0.1', local_port: localPort, agent_id: agentId, enabled: true });
    const id = tunnel.id;
    tunnel = await lookup();
    if (tunnel?.id !== id || localPortOf(tunnel) !== localPort) throw new Error('playit did not point the Bedrock tunnel at this PC’s Bedrock port.');
    requireEnabled(tunnel);
  }
  // An assigned endpoint may predate the new host's agent. During the short
  // group startup window only observe the same tunnel, never issue another move.
  // That window starts once the agent is up: starting it can include downloading playit.
  if (offline(tunnel) || !bedrockEndpoint(tunnel)) await options.agentReady;
  const until = Date.now() + (options.settleMs ?? 0);
  for (;;) {
    const unavailable = offline(tunnel);
    const endpoint = bedrockEndpoint(tunnel);
    if ((!unavailable && endpoint) || Date.now() >= until) {
      if (unavailable) throw new Error('The Bedrock tunnel is offline. Check that the playit agent is connected.');
      return { tunnelId: tunnel.id, endpoint };
    }
    await sleep(Math.max(1, Math.min(options.pollMs ?? 500, until - Date.now())));
    const matches = (await list(api, key)).filter(entry => isBedrock(entry, agentId, name));
    if (matches.length !== 1 || matches[0].id !== tunnel.id || localPortOf(matches[0]) !== localPort) {
      throw new Error('The Bedrock tunnel changed during setup. Check it on playit.gg.');
    }
    tunnel = matches[0];
    requireEnabled(tunnel);
  }
}

/** Delete this agent's Bedrock tunnels (only the named one when a name is given); confirmed gone before returning. */
export async function removeBedrockTunnels(api: PlayitApi, key: string, options: { agentId: string; name?: string; pollMs?: number }): Promise<number> {
  if (!uuid(options.agentId)) throw new Error('Invalid playit agent');
  let found = (await list(api, key)).filter((t) => isBedrock(t, options.agentId, options.name));
  const count = found.length;
  for (const tunnel of found) {
    try { await api(key, '/tunnels/delete', { tunnel_id: tunnel.id }); }
    catch (error) { if (!(error instanceof PlayitApiRefusal && error.code === 'TunnelNotFound')) throw error; }
  }
  for (let attempt = 0; found.length && attempt < 10; attempt++) {
    if (attempt) await sleep(options.pollMs ?? 1500);
    found = (await list(api, key)).filter((t) => isBedrock(t, options.agentId, options.name));
  }
  if (found.length) throw new Error('playit still lists the Bedrock tunnel. It is removed again the next time this world starts.');
  return count;
}
