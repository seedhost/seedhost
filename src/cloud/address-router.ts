// Public Minecraft Java listener for SeedHost Cloud group addresses (`<label>.play.seedhost.org`).
// Reads only the first handshake packet, picks the group by the hostname the player typed, and pipes the untouched
// bytes to that group's loopback game gateway. It never parses anything after the handshake.
import { connect, createServer, type Server, type Socket } from 'node:net';
import { answerNobodyHosting } from '../core/game-gateway.js';

export interface RouteTarget { host: string; port: number }

const RESERVED = new Set(['www', 'mail', 'admin', 'api', 'play', 'premium', 'accounts', 'account', 'seedhost', 'support', 'status', 'help', 'login', 'billing', 'stripe', 'root', 'test']);

/** A group address label: 3–32 of a-z, 0-9 and single hyphens, not at either end, not a reserved word. */
export function validAddressLabel(label: string): boolean {
  return typeof label === 'string' && /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,31}$/.test(label) && !RESERVED.has(label);
}

/** The label the player typed in front of `suffix`, or null when the host is not exactly `<label>.<suffix>`. */
export function addressLabelFromHost(host: string, suffix: string): string | null {
  let name = String(host).split('\0')[0]!.trim().toLowerCase();
  if (name.endsWith('.')) name = name.slice(0, -1);
  const tail = '.' + suffix.toLowerCase();
  if (!name.endsWith(tail)) return null;
  const label = name.slice(0, -tail.length);
  return label && !label.includes('.') ? label : null;
}

/** Parse a complete handshake from the front of `data`: null = need more bytes; throws = not Minecraft. */
export function parseHandshake(data: Buffer, maxPacket = 1024): { host: string; state: number; length: number } | null {
  let at = 0;
  const varint = (): number | null => {
    let value = 0, shift = 0, byte: number;
    do {
      if (at >= data.length) return null;
      if (shift > 28) throw new Error('VarInt too long');
      byte = data[at++]!; value |= (byte & 0x7f) << shift; shift += 7;
    } while (byte & 0x80);
    return value >>> 0;
  };
  const length = varint();
  if (length === null) return null;
  if (length < 1 || length > maxPacket) throw new Error('Not a Minecraft handshake');
  if (at + length > data.length) return null;
  const end = at + length;
  if (varint() !== 0) throw new Error('Not a Minecraft handshake');
  varint(); // protocol version
  const hostLength = varint();
  if (hostLength === null || hostLength > 600 || at + hostLength + 2 > end) throw new Error('Bad handshake address');
  const host = data.subarray(at, at + hostLength).toString('utf8');
  at += hostLength + 2; // + unsigned short port
  const state = varint();
  if (state === null || at !== end || ![1, 2, 3].includes(state)) throw new Error('Bad handshake state');
  return { host, state, length: end };
}

export interface CloudAddressRouterOptions {
  suffix: string;
  resolve: (label: string) => RouteTarget | null | Promise<RouteTarget | null>;
  handshakeTimeoutMs?: number;
  maxConnections?: number;
  idleMs?: number;
}

const UNKNOWN = { motd: 'No SeedHost world at this address', kick: 'No SeedHost world at this address. Check the address with the world\'s owner.' };
const DOWN = { motd: 'This SeedHost world can\'t be reached right now', kick: 'This SeedHost world can\'t be reached right now. Try again in a minute.' };

export class CloudAddressRouter {
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  private readonly timeoutMs: number;
  private readonly maxConnections: number;
  private readonly idleMs: number;

  constructor(private readonly options: CloudAddressRouterOptions) {
    this.timeoutMs = options.handshakeTimeoutMs ?? 5000;
    this.maxConnections = options.maxConnections ?? 2048;
    this.idleMs = options.idleMs ?? 10 * 60 * 1000;
  }

  get connectionCount(): number { return this.sockets.size; }

  async listen({ host = '127.0.0.1', port = 25565 }: { host?: string; port?: number } = {}): Promise<RouteTarget> {
    const server = createServer({ pauseOnConnect: true }, player => this.accept(player));
    this.server = server;
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(); }); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Address router did not bind');
    return { host: address.address, port: address.port };
  }

  private track(socket: Socket): void {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    socket.on('error', () => undefined);
  }

  private accept(player: Socket): void {
    if (this.sockets.size >= this.maxConnections) { player.destroy(); return; }
    this.track(player);
    player.setNoDelay(true);
    let buffered = Buffer.alloc(0);
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; player.destroy(); } }, this.timeoutMs);
    const onData = (chunk: Buffer) => {
      if (done) return;
      buffered = Buffer.concat([buffered, chunk]);
      let parsed: ReturnType<typeof parseHandshake>;
      try {
        if (buffered.length > 2048) throw new Error('Handshake too large');
        parsed = parseHandshake(buffered);
      } catch { done = true; clearTimeout(timer); player.destroy(); return; }
      if (!parsed) return;
      done = true; clearTimeout(timer);
      player.off('data', onData);
      player.pause();
      void this.route(player, buffered, parsed.host);
    };
    player.on('data', onData);
    player.resume();
  }

  private async route(player: Socket, buffered: Buffer, host: string): Promise<void> {
    const answer = (text: { motd: string; kick: string }) => { player.unshift(buffered); void answerNobodyHosting(player, text); };
    const label = addressLabelFromHost(host, this.options.suffix);
    let target: RouteTarget | null = null;
    try { target = label && validAddressLabel(label) ? await this.options.resolve(label) : null; } catch { target = null; }
    if (player.destroyed) return;
    if (!target) { answer(UNKNOWN); return; }
    const upstream = connect(target.port, target.host);
    this.track(upstream);
    upstream.setNoDelay(true);
    const failed = () => { if (!player.destroyed) answer(DOWN); };
    upstream.once('error', failed);
    upstream.once('connect', () => {
      upstream.off('error', failed);
      upstream.write(buffered);
      player.pipe(upstream); upstream.pipe(player);
      for (const s of [player, upstream]) { s.setTimeout(this.idleMs, () => { player.destroy(); upstream.destroy(); }); }
      player.once('close', () => upstream.destroy());
      upstream.once('close', () => player.destroy());
      player.resume();
    });
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    const server = this.server; this.server = undefined;
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
