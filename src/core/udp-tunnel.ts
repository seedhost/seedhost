import { safeDirectEndpoint, PlayitApiRefusal } from './playit-network.js';
import { AGENT_CHECK_IN_MS, AGENT_OVER_LIMIT_HELP, agentLogRefusal, createOnceAgentCheckedIn } from './public-address.js';
import type { PlayitApi } from './bedrock-tunnel.js';

/*
 * A UDP tunnel on an approved playit agent, forwarding to one port on this PC's loopback. Rust servers and Simple
 * Voice Chat use it. A tunnel is found again by its exact name on that agent, so there is never a second one.
 * playit refuses an untyped tunnel without a description (TunnelTypeRequiresDescription), which only its
 * /v1/tunnels/create takes. The request below is the one playit.gg's own "new tunnel" page sends.
 */

export interface UdpEndpoint { address: string; port: number }
/** An explicit refusal or failed repoint, not a transient lookup error that permits cached reuse. */
export class UdpTunnelUnavailable extends Error { readonly code = 'UDP_TUNNEL_UNAVAILABLE'; }
/**
 * A kind of tunnel: `prefix` starts every tunnel name, `label` is what messages call the address. `type` is playit's own
 * name for the software; without one, `description` tells playit what the tunnel is for.
 */
export type UdpTunnelKind = { prefix: string; label: string } & ({ type: string } | { description: string });

const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const EDGE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,6}(?:ply\.gg|joinmc\.link)$/;
const portOK = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The address and port playit assigned, or null until it has assigned both. */
export function udpEndpoint(tunnel: any): UdpEndpoint | null {
  const entries = Array.isArray(tunnel?.connect_addresses) ? tunnel.connect_addresses.slice(0, 32) : [];
  let numeric: UdpEndpoint | null = null;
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

function matches(tunnel: any, kind: UdpTunnelKind, agentId: string, name?: string): boolean {
  const isUdp = tunnel?.port_type === 'udp' || tunnel?.tunnel_type === 'rust' || tunnel?.tunnel_type == null || ('type' in kind && tunnel?.tunnel_type === kind.type);
  return uuid(tunnel?.id) && isUdp && tunnel?.origin?.details?.agent_id === agentId
    && (name === undefined ? typeof tunnel?.name === 'string' && tunnel.name.startsWith(kind.prefix) : tunnel?.name === name);
}

// Older voice reservations can be raw UDP. An explicit different type is
// never ours to move or delete merely because it uses the same name.
function compatible(tunnel: any, kind: UdpTunnelKind): boolean {
  return !('type' in kind) || ((tunnel.port_type == null || tunnel.port_type === 'udp') &&
    (tunnel.tunnel_type == null || tunnel.tunnel_type === kind.type));
}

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

export interface UdpTunnelOptions {
  agentId: string;
  name: string;
  localPort: number;
  pollMs?: number;
  createVisibleMs?: number;
  agentReadyMs?: number;
  agentLogPath?: string;
  /** True once this PC stopped hosting: nothing is created or re-pointed after that. */
  cancelled?: () => boolean;
}

/** Exactly one tunnel with this name on this agent, forwarding to 127.0.0.1:localPort. Its public address never changes. */
export async function ensureUdpTunnel(api: PlayitApi, key: string, kind: UdpTunnelKind, options: UdpTunnelOptions): Promise<{ tunnelId: string; endpoint: UdpEndpoint | null }> {
  const { agentId, name, localPort } = options;
  if (!uuid(agentId) || typeof name !== 'string' || !name.startsWith(kind.prefix) || !/^[\w -]{1,80}$/.test(name.slice(kind.prefix.length)) || !portOK(localPort)) {
    throw new Error(`Invalid ${kind.label} tunnel request`);
  }
  const stillWanted = () => { if (options.cancelled?.()) throw new Error(`The ${kind.label} address is no longer needed on this PC.`); };
  const lookup = async () => {
    const tunnels = (await list(api, key)).filter(t => matches(t, kind, agentId, name));
    stillWanted();
    if (tunnels.length > 1) throw new UdpTunnelUnavailable(`playit lists more than one ${kind.label} tunnel for this server. Remove the extra one in your playit account.`);
    return tunnels[0];
  };
  let tunnel = await lookup();
  if (!tunnel) {
    const request = {
      name, enabled: true,
      protocol: 'type' in kind ? { type: 'tunnel-type', details: kind.type }
        : { type: 'raw-ports', details: { port_type: 'udp', port_count: 1, software_description: kind.description } },
      origin: { type: 'agent', data: { agent_id: agentId, config: { fields: [{ name: 'local_ip', value: '127.0.0.1' }, { name: 'local_port', value: String(localPort) }] } } },
      endpoint: { type: 'region', details: { region: 'global', port: null } },
    };
    const created = await createOnceAgentCheckedIn(() => api(key, '/v1/tunnels/create', request), {
      waitMs: options.agentReadyMs ?? AGENT_CHECK_IN_MS, guard: stillWanted,
      pollMs: options.pollMs ?? 1500,
      refusal: options.agentLogPath ? () => agentLogRefusal(options.agentLogPath!, AGENT_OVER_LIMIT_HELP) : undefined,
      message: `playit hasn’t seen this PC’s playit agent come online yet, so it can’t make the ${kind.label} address. Try again in a minute.`,
    });
    // playit lists a new tunnel a few seconds after acknowledging it.
    const deadline = Date.now() + (options.createVisibleMs ?? 60_000);
    for (;;) {
      tunnel = await lookup();
      if (tunnel && (!uuid(created?.id) || tunnel.id === created.id)) break;
      if (Date.now() >= deadline) throw new Error(`playit accepted the ${kind.label} address but has not listed it yet. It is checked again on the next start.`);
      await sleep(Math.max(1, options.pollMs ?? 1500));
    }
  }
  const requireEnabled = (entry: any) => {
    if ('type' in kind && (!compatible(entry, kind) || entry.origin?.details?.config_invalid || !portOK(localPortOf(entry)))) {
      throw new UdpTunnelUnavailable(`The ${kind.label} tunnel route changed. Check its UDP settings on playit.gg.`);
    }
    if (entry.user_enabled === false || entry.disabled_by_admin === true) {
      throw new UdpTunnelUnavailable(`The ${kind.label} tunnel is disabled on playit.gg. Check it in your playit account.`);
    }
  };
  requireEnabled(tunnel);
  if (localPortOf(tunnel) !== localPort) {
    stillWanted();
    // Same tunnel, same public address: only where it forwards to on this PC changes.
    await api(key, '/tunnels/update', { tunnel_id: tunnel.id, local_ip: '127.0.0.1', local_port: localPort, agent_id: agentId, enabled: true });
    const id = tunnel.id;
    tunnel = await lookup();
    if (tunnel?.id !== id || localPortOf(tunnel) !== localPort) throw new UdpTunnelUnavailable(`playit did not point the ${kind.label} tunnel at this PC’s ${kind.label} port.`);
    requireEnabled(tunnel);
  }
  return { tunnelId: tunnel.id, endpoint: udpEndpoint(tunnel) };
}

/** Delete this agent's tunnels of one kind (only the named one when a name is given); confirmed gone before returning. */
export async function removeUdpTunnels(api: PlayitApi, key: string, kind: UdpTunnelKind, options: { agentId: string; name?: string; pollMs?: number }): Promise<number> {
  if (!uuid(options.agentId)) throw new Error('Invalid playit agent');
  const mine = async () => (await list(api, key)).filter(t => matches(t, kind, options.agentId, options.name) && compatible(t, kind));
  let found = await mine();
  const count = found.length;
  for (const tunnel of found) {
    try { await api(key, '/tunnels/delete', { tunnel_id: tunnel.id }); }
    catch (error) { if (!(error instanceof PlayitApiRefusal && error.code === 'TunnelNotFound')) throw error; }
  }
  for (let attempt = 0; found.length && attempt < 10; attempt++) {
    if (attempt) await sleep(options.pollMs ?? 1500);
    found = await mine();
  }
  if (found.length) throw new Error(`playit still lists the ${kind.label} tunnel. It is removed again on the next cleanup.`);
  return count;
}
