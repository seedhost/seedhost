import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { randomUUID } from 'node:crypto';
import type { TLSSocket } from 'node:tls';
import { connectPeer, isVerifiedPeerSocket, readFrame, writeFrame, type PeerIdentity } from './peer-transport.js';
import { relayRequest, RelayTooOld } from './relay-client.js';
import type { GameRoute } from './game-gateway.js';
import type { UdpEndpoint } from './udp-tunnel.js';

/*
 * Voice chat for a group that is "kept online": the group's playit agent runs on the always-on PC, so its UDP voice
 * tunnel ends there. This carries each datagram over the group's pinned TLS connection to the PC that hosts.
 *
 *   player -> playit -> always-on PC (RelayVoiceGateway) -> TLS -> hosting PC (startHostVoiceGateway) -> voice chat mod
 *
 * One connection carries every player. Each player address gets a session number, and the hosting PC gives each session
 * its own local UDP socket, because the mod tells players apart by address. Late audio is worthless: when the
 * connection falls behind, datagrams are dropped rather than queued.
 *
 * Frame: length (u16, counts session + payload), session (u16), payload. Length 0 is a keep-alive.
 */

export const MAX_VOICE_SESSIONS = 64;
const MAX_DATAGRAM = 4096;
const MAX_BACKLOG = 64 * 1024;
const SESSION_IDLE_MS = 60_000;
/** Players send every second; only an address quiet for longer than this may lose its place to a new one. */
const SESSION_QUIET_MS = 5_000;
const KEEPALIVE_MS = 5_000;
const DEAD_MS = 20_000;
type RelayEndpoint = { host: string; port: number; fingerprint: string };
export type VoiceAddressState = { state: 'ready' | 'pending' | 'error' | 'off'; endpoint: UdpEndpoint | null; detail: string };
const sameRoute = (a: GameRoute | null, b: GameRoute): boolean => !!a && a.owner === b.owner && a.generation === b.generation && a.lineage === b.lineage;

/** Datagrams over one byte stream. Returns the sender; `onClosed` runs once, however the connection ends. */
function carry(socket: TLSSocket, onDatagram: (session: number, payload: Buffer) => void, onClosed: () => void): (session: number, payload: Buffer) => void {
  let buffered: Buffer = Buffer.alloc(0), heard = Date.now(), over = false;
  const beat = setInterval(() => {
    if (Date.now() - heard > DEAD_MS) { socket.destroy(); return; }
    if (!socket.destroyed && socket.writableLength < MAX_BACKLOG) socket.write(Buffer.from([0, 0]));
  }, KEEPALIVE_MS);
  beat.unref?.();
  const end = () => { if (over) return; over = true; clearInterval(beat); socket.destroy(); onClosed(); };
  socket.setNoDelay(true);
  socket.setTimeout(0);
  socket.on('error', end); socket.on('close', end); socket.on('end', end);
  const take = (chunk: Buffer) => {
    heard = Date.now();
    buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
    let at = 0;
    while (buffered.length - at >= 2) {
      const length = buffered.readUInt16BE(at);
      if (length === 0) { at += 2; continue; }
      if (length < 3 || length > MAX_DATAGRAM + 2) { end(); return; }
      if (buffered.length - at < 2 + length) break;
      onDatagram(buffered.readUInt16BE(at + 2), buffered.subarray(at + 4, at + 2 + length));
      at += 2 + length;
    }
    buffered = at ? Buffer.from(buffered.subarray(at)) : buffered;
  };
  socket.on('data', take);
  socket.resume();
  return (session, payload) => {
    if (over || socket.destroyed || !payload.length || payload.length > MAX_DATAGRAM || socket.writableLength > MAX_BACKLOG) return;
    const head = Buffer.allocUnsafe(4);
    head.writeUInt16BE(payload.length + 2, 0); head.writeUInt16BE(session, 2);
    socket.write(Buffer.concat([head, payload]));
  };
}

/** The always-on PC's side: a loopback UDP port (only its own playit agent reaches it) and the hosting PC's connection. */
export class RelayVoiceGateway {
  private udp?: UdpSocket;
  private opening?: Promise<number>;
  private host?: { socket: TLSSocket; route: GameRoute; send: (session: number, payload: Buffer) => void };
  /** Names this run's session numbers, so a hosting PC never mixes them up with an earlier run's. */
  private readonly epoch = randomUUID();
  private readonly sessions = new Map<string, { id: number; port: number; address: string; at: number }>();
  private readonly byId = new Map<number, string>();
  private nextId = 1;
  private timer?: NodeJS.Timeout;
  private closed = false;
  constructor(private readonly route: () => Promise<GameRoute | null>) {}

  get port(): number | null { return this.udp ? this.udp.address().port : null; }

  /** Listen on `wanted` when it is free, else on any port. Loopback only. */
  listen(wanted = 0): Promise<number> {
    if (this.closed) return Promise.reject(new Error('Voice gateway is closed'));
    return this.opening ??= (async () => {
      const bind = (port: number) => new Promise<UdpSocket>((resolve, reject) => {
        const socket = createSocket('udp4');
        socket.once('error', (error) => { socket.close(); reject(error); });
        socket.bind({ port, address: '127.0.0.1', exclusive: true }, () => { socket.removeAllListeners('error'); resolve(socket); });
      });
      const udp = await bind(wanted).catch((error) => { if (!wanted) throw error; return bind(0); });
      if (this.closed) { udp.close(); throw new Error('Voice gateway is closed'); }
      udp.on('error', () => undefined); // One unreachable player must not end voice for the rest.
      udp.on('message', (message, from) => this.fromPlayer(message, from.address, from.port));
      this.udp = udp;
      this.timer = setInterval(() => void this.tidy(), 1000);
      this.timer.unref?.();
      return udp.address().port;
    })().catch((error) => { this.opening = undefined; throw error; });
  }

  private fromPlayer(message: Buffer, address: string, port: number): void {
    if (!this.host) return;
    const key = `${address}:${port}`;
    let session = this.sessions.get(key);
    if (!session) {
      // Full: only an address that went quiet gives up its place, so a burst of strangers can't push a player out.
      if (this.sessions.size >= MAX_VOICE_SESSIONS) {
        const [quiet, old] = [...this.sessions].reduce((a, b) => b[1].at < a[1].at ? b : a);
        if (Date.now() - old.at < SESSION_QUIET_MS) return;
        this.sessions.delete(quiet); this.byId.delete(old.id);
      }
      while (this.byId.has(this.nextId)) this.nextId = this.nextId % 65535 + 1;
      session = { id: this.nextId, port, address, at: 0 };
      this.nextId = this.nextId % 65535 + 1;
      this.sessions.set(key, session); this.byId.set(session.id, key);
    }
    session.at = Date.now();
    this.host.send(session.id, message);
  }

  /** Forget silent players, and drop a hosting PC that no longer holds the world. */
  private async tidy(): Promise<void> {
    const now = Date.now();
    for (const [key, session] of this.sessions) if (now - session.at > SESSION_IDLE_MS) { this.sessions.delete(key); this.byId.delete(session.id); }
    const host = this.host;
    if (!host) return;
    const route = await this.route().catch(() => null);
    if (this.host === host && !sameRoute(route, host.route)) host.socket.destroy();
  }

  async register(socket: TLSSocket, source: string, generation: unknown, lineage: unknown): Promise<void> {
    if (!isVerifiedPeerSocket(socket) || !this.udp || this.closed) throw new Error('Voice gateway is unavailable');
    const route = await this.route();
    if (!route || route.owner !== source || route.generation !== generation || route.lineage !== lineage) throw new Error('Voice denied: this PC does not hold the group’s world');
    await writeFrame(socket, { type: 'relay-voice-ready', epoch: this.epoch });
    // Custody can change while the ready frame drains. A late completion must never
    // evict the new host or carry its audio, even until the next periodic check.
    const current = await this.route().catch(() => null);
    if (this.closed || socket.destroyed || !sameRoute(current, route)) { socket.destroy(); return; }
    // The same PC reconnecting replaces its earlier connection.
    this.host?.socket.destroy();
    const send = carry(socket, (session, payload) => {
      const target = this.sessions.get(this.byId.get(session) ?? '');
      if (target && this.host?.socket === socket) this.udp?.send(payload, target.port, target.address);
    }, () => { if (this.host?.socket === socket) this.host = undefined; });
    this.host = { socket, route, send };
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    this.host?.socket.destroy();
    this.host = undefined;
    this.sessions.clear(); this.byId.clear();
    const udp = this.udp; this.udp = undefined;
    if (udp) await new Promise<void>((resolve) => udp.close(() => resolve()));
  }
}

/** Ask the PC keeping the group online for the group's voice address (it makes one the first time). */
export async function relayVoiceAddress(identity: PeerIdentity, relay: RelayEndpoint): Promise<VoiceAddressState> {
  const socket = await connectPeer(identity, relay.fingerprint, relay.host, relay.port);
  try {
    await writeFrame(socket, relayRequest('voice-address'));
    const reply = await readFrame(socket, 4096, 15000);
    if (reply?.type === 'error') {
      if (/Unsupported relay request/.test(String(reply.message))) throw new RelayTooOld('Voice chat needs a newer SeedHost on the PC that keeps the group online. Update it there.');
      throw new Error(`Relay refused: ${String(reply.message).slice(0, 512)}`);
    }
    const endpoint = reply?.endpoint ?? null;
    if (reply?.type !== 'relay-voice-address' || !['ready', 'pending', 'error', 'off'].includes(reply.state) || typeof reply.detail !== 'string' ||
        (endpoint !== null && (typeof endpoint.address !== 'string' || !/^[a-z0-9.-]{1,253}$/.test(endpoint.address) || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535)) ||
        (reply.state === 'ready') !== (endpoint !== null)) throw new Error('Invalid voice address reply');
    return { state: reply.state, endpoint: endpoint && { address: endpoint.address, port: endpoint.port }, detail: reply.detail.replace(/\p{Cc}+/gu, ' ').slice(0, 300) };
  } finally { socket.destroy(); }
}

/** The hosting PC's side: keep one connection to the always-on PC and hand its datagrams to the voice chat mod here. */
export function startHostVoiceGateway(identity: PeerIdentity, relay: RelayEndpoint, localPort: number,
  options: { expectedRoute: { generation: number; lineage: string }; onStatus?: (ready: boolean, detail: string) => void }): { close: () => Promise<void> } {
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) throw new Error('Invalid voice chat port');
  let stopped = false, epoch: string | null = null, live: TLSSocket | undefined, wake: (() => void) | undefined;
  let send: ((session: number, payload: Buffer) => void) | undefined;
  // Kept across a short reconnect, so the mod keeps seeing each player at the same local address.
  const players = new Map<number, { socket: UdpSocket; at: number }>();
  const drop = (id: number) => { const player = players.get(id); if (player) { players.delete(id); player.socket.close(); } };
  const deliver = (id: number, payload: Buffer) => {
    let player = players.get(id);
    if (!player) {
      if (players.size >= MAX_VOICE_SESSIONS) drop([...players].reduce((a, b) => b[1].at < a[1].at ? b : a)[0]);
      const socket = createSocket('udp4');
      player = { socket, at: 0 };
      players.set(id, player);
      socket.on('error', () => undefined); // The mod isn't listening yet, or no more.
      socket.on('message', (message, from) => { if (from.port === localPort) send?.(id, message); });
      socket.bind(0, '127.0.0.1');
    }
    player.at = Date.now();
    player.socket.send(payload, localPort, '127.0.0.1', () => undefined);
  };
  const tidy = setInterval(() => { for (const [id, player] of players) if (Date.now() - player.at > SESSION_IDLE_MS) drop(id); }, 5000);
  tidy.unref?.();
  const report = (ready: boolean, detail: string) => { try { options.onStatus?.(ready, detail); } catch { /* an observer never ends voice */ } };
  const run = (async () => {
    for (let wait = 500; !stopped;) {
      try {
        const socket = await connectPeer(identity, relay.fingerprint, relay.host, relay.port);
        live = socket;
        if (stopped) { socket.destroy(); break; }
        await writeFrame(socket, { ...relayRequest('voice-tunnel'), generation: options.expectedRoute.generation, lineage: options.expectedRoute.lineage });
        const reply = await readFrame(socket, 4096, 15000);
        if (reply?.type !== 'relay-voice-ready' || typeof reply.epoch !== 'string') throw new Error(typeof reply?.message === 'string' ? reply.message : 'The group refused the voice connection');
        if (reply.epoch !== epoch) { for (const id of [...players.keys()]) drop(id); epoch = reply.epoch; }
        const closed = new Promise<void>((resolve) => { send = carry(socket, deliver, resolve); });
        wait = 500;
        report(true, 'Voice chat reaches this PC through the group’s address');
        await closed;
        send = undefined;
        if (!stopped) report(false, 'Voice chat is reconnecting to the group');
      } catch (error) {
        live?.destroy();
        if (!stopped) report(false, String((error as Error)?.message ?? error).slice(0, 300));
      }
      if (stopped) break;
      await new Promise<void>((resolve) => { const timer = setTimeout(resolve, wait); timer.unref?.(); wake = () => { clearTimeout(timer); resolve(); }; });
      wait = Math.min(wait * 2, 10_000);
    }
  })();
  return { close: async () => {
    stopped = true; clearInterval(tidy);
    live?.destroy(); wake?.();
    await run;
    for (const id of [...players.keys()]) drop(id);
  } };
}
