import { safeDirectEndpoint, PlayitApiRefusal } from './playit-network.js';
import { AGENT_CHECK_IN_MS, AGENT_OVER_LIMIT_HELP, agentLogRefusal, createOnceAgentCheckedIn } from './public-address.js';
import type { PlayitApi } from './bedrock-tunnel.js';

/*
 * Rust public address via playit.gg: one UDP tunnel per Rust server pointing to 127.0.0.1:<rustPort>.
 * Players connect in Rust via F1 console: `client.connect <address>:<port>`.
 */

export interface RustEndpoint {
  address: string;
  port: number;
}

const uuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const EDGE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,6}(?:ply\.gg|joinmc\.link)$/;
const portOK = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function rustConnectCommand(endpoint: RustEndpoint): string {
  return `client.connect ${endpoint.address}:${endpoint.port}`;
}

export function rustEndpoint(tunnel: any): RustEndpoint | null {
  const entries = Array.isArray(tunnel?.connect_addresses) ? tunnel.connect_addresses.slice(0, 32) : [];
  let numeric: RustEndpoint | null = null;
  for (const entry of entries) {
    const value = entry?.value;
    const raw = value?.address;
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

function isRustTunnel(tunnel: any, agentId: string, name?: string): boolean {
  const isUdp = tunnel?.port_type === 'udp' || tunnel?.tunnel_type === 'rust' || tunnel?.tunnel_type === null || tunnel?.tunnel_type === undefined;
  return uuid(tunnel?.id)
    && isUdp
    && tunnel?.origin?.details?.agent_id === agentId
    && (name === undefined ? typeof tunnel?.name === 'string' && tunnel.name.startsWith('Seed Hosting Rust ') : tunnel?.name === name);
}

function localPortOf(tunnel: any): number | null {
  const fields = tunnel?.origin?.details?.config_data?.fields;
  if (!Array.isArray(fields)) return null;
  const ip = fields.filter((f: any) => f?.name === 'local_ip');
  const port = fields.filter((f: any) => f?.name === 'local_port');
  return ip.length === 1 && port.length === 1 && ip[0].value === '127.0.0.1' && /^\d{1,5}$/.test(String(port[0].value))
    ? Number(port[0].value)
    : null;
}

async function listTunnels(api: PlayitApi, key: string): Promise<any[]> {
  const data = await api(key, '/v1/tunnels/list');
  if (!Array.isArray(data?.tunnels) || data.tunnels.length > 1000) throw new Error('Unexpected playit tunnel list');
  return data.tunnels;
}

export interface RustTunnelOptions {
  agentId: string;
  name: string;
  localPort: number;
  pollMs?: number;
  createVisibleMs?: number;
  agentReadyMs?: number;
  agentLogPath?: string;
}

/** Ensure exactly one Rust UDP tunnel with `name` on `agentId`, forwarding to `127.0.0.1:localPort`. */
export async function ensureRustTunnel(
  api: PlayitApi,
  key: string,
  options: RustTunnelOptions,
): Promise<{ tunnelId: string; endpoint: RustEndpoint | null; connectCommand: string | null }> {
  const { agentId, name, localPort } = options;
  if (!uuid(agentId) || typeof name !== 'string' || !/^Seed Hosting Rust [\w -]{1,80}$/.test(name) || !portOK(localPort)) {
    throw new Error('Invalid Rust tunnel request');
  }
  let tunnels = (await listTunnels(api, key)).filter((t) => isRustTunnel(t, agentId, name));
  if (tunnels.length > 1) {
    throw new Error('playit lists more than one Rust tunnel for this server. Remove the extra one in your playit account.');
  }
  let tunnel = tunnels[0];
  if (!tunnel) {
    const request = {
      name,
      tunnel_type: null,
      port_type: 'udp',
      port_count: 1,
      origin: { type: 'agent', data: { agent_id: agentId, local_ip: '127.0.0.1', local_port: localPort } },
      enabled: true,
      alloc: { type: 'region', details: { region: 'global' } },
      firewall_id: null,
      proxy_protocol: null,
    };
    const created = await createOnceAgentCheckedIn(
      () => api(key, '/tunnels/create', request),
      {
        waitMs: options.agentReadyMs ?? AGENT_CHECK_IN_MS,
        pollMs: options.pollMs ?? 1500,
        refusal: options.agentLogPath ? () => agentLogRefusal(options.agentLogPath!, AGENT_OVER_LIMIT_HELP) : undefined,
        message: 'playit hasn’t seen this PC’s playit agent come online yet, so it can’t make the Rust UDP address. Try again in a minute.',
      },
    );
    const deadline = Date.now() + (options.createVisibleMs ?? 60_000);
    for (;;) {
      tunnels = (await listTunnels(api, key)).filter((t) => isRustTunnel(t, agentId, name) && (!uuid(created?.id) || t.id === created.id));
      if (tunnels.length) { tunnel = tunnels[0]; break; }
      if (Date.now() >= deadline) {
        throw new Error('playit accepted the Rust UDP address but has not listed it yet. It is checked again on the next start.');
      }
      await sleep(Math.max(1, options.pollMs ?? 1500));
    }
  }
  if (localPortOf(tunnel) !== localPort) {
    await api(key, '/tunnels/update', {
      tunnel_id: tunnel.id,
      local_ip: '127.0.0.1',
      local_port: localPort,
      agent_id: agentId,
      enabled: true,
    });
    tunnel = (await listTunnels(api, key)).find((t) => t?.id === tunnel.id);
    if (!tunnel || localPortOf(tunnel) !== localPort) {
      throw new Error('playit did not point the Rust UDP tunnel at this PC’s Rust port.');
    }
  }
  const ep = rustEndpoint(tunnel);
  return {
    tunnelId: tunnel.id,
    endpoint: ep,
    connectCommand: ep ? rustConnectCommand(ep) : null,
  };
}

export async function removeRustTunnels(
  api: PlayitApi,
  key: string,
  options: { agentId: string; name?: string; pollMs?: number },
): Promise<number> {
  if (!uuid(options.agentId)) throw new Error('Invalid playit agent');
  let found = (await listTunnels(api, key)).filter((t) => isRustTunnel(t, options.agentId, options.name));
  const count = found.length;
  for (const tunnel of found) {
    try { await api(key, '/tunnels/delete', { tunnel_id: tunnel.id }); }
    catch (error) { if (!(error instanceof PlayitApiRefusal && error.code === 'TunnelNotFound')) throw error; }
  }
  for (let attempt = 0; found.length && attempt < 10; attempt++) {
    if (attempt) await sleep(options.pollMs ?? 1500);
    found = (await listTunnels(api, key)).filter((t) => isRustTunnel(t, options.agentId, options.name));
  }
  if (found.length) {
    throw new Error('playit still lists the Rust tunnel. It is removed again on the next cleanup.');
  }
  return count;
}
