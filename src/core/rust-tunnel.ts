import type { PlayitApi } from './bedrock-tunnel.js';
import { ensureUdpTunnel, removeUdpTunnels, udpEndpoint, type UdpEndpoint, type UdpTunnelKind, type UdpTunnelOptions } from './udp-tunnel.js';

/*
 * Rust public address via playit.gg: one UDP tunnel per Rust server pointing to 127.0.0.1:<rustPort>.
 * Players connect in Rust via F1 console: `client.connect <address>:<port>`.
 */

export type RustEndpoint = UdpEndpoint;
export type RustTunnelOptions = UdpTunnelOptions;
const RUST: UdpTunnelKind = { prefix: 'Seed Hosting Rust ', label: 'Rust UDP', description: 'Rust dedicated game server' };

export function rustConnectCommand(endpoint: RustEndpoint): string {
  return `client.connect ${endpoint.address}:${endpoint.port}`;
}

export const rustEndpoint = udpEndpoint;

/** Ensure exactly one Rust UDP tunnel with `name` on `agentId`, forwarding to `127.0.0.1:localPort`. */
export async function ensureRustTunnel(api: PlayitApi, key: string, options: RustTunnelOptions): Promise<{ tunnelId: string; endpoint: RustEndpoint | null; connectCommand: string | null }> {
  const { tunnelId, endpoint } = await ensureUdpTunnel(api, key, RUST, options);
  return { tunnelId, endpoint, connectCommand: endpoint ? rustConnectCommand(endpoint) : null };
}

export function removeRustTunnels(api: PlayitApi, key: string, options: { agentId: string; name?: string; pollMs?: number }): Promise<number> {
  return removeUdpTunnels(api, key, RUST, options);
}
