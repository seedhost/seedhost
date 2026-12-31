import { EventEmitter } from 'node:events';

export interface RustRconPacket {
  Identifier: number;
  Message: string;
  Name?: string;
  Type?: string;
  Stacktrace?: string;
}

export interface RustPlayerInfo {
  steamId: string;
  displayName: string;
  address: string;
  ping: number;
  connectedSeconds: number;
  violationLevel: number;
  health: number;
}

export interface RustServerStatusInfo {
  hostname: string | null;
  version: string | null;
  map: string | null;
  playersOnline: number | null;
  maxPlayers: number | null;
  fps: number | null;
  entities: number | null;
  raw: string;
}

export interface RustRconSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(event: 'open' | 'message' | 'close' | 'error', listener: (ev: any) => void): void;
  removeEventListener(event: 'open' | 'message' | 'close' | 'error', listener: (ev: any) => void): void;
}

export interface RustWebRconOptions {
  host?: string;
  port: number;
  password: string;
  commandTimeoutMs?: number;
  connectTimeoutMs?: number;
  socketFactory?: (url: string) => RustRconSocketLike;
}

interface PendingCommand {
  resolve: (message: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const WS_OPEN = 1;
const SAFE_PLUGIN_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const STEAM_ID_64 = /^\d{17}$/;

function sanitizeSingleLine(value: string, maxLen = 512): string {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value)) {
    throw new Error('Rust RCON argument must be a single line without control characters');
  }
  const trimmed = value.trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > maxLen) {
    throw new Error(`Rust RCON argument must be 1–${maxLen} bytes`);
  }
  return trimmed;
}

/** A player's display name for an admin command: only a label, so any name is made to fit instead of being refused. */
function playerLabel(name: unknown, fallback: string): string {
  const clean = String(name ?? '').replace(/[\ud800-\udfff]/gu, ' ').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  let label = '';
  for (const char of clean) { if (Buffer.byteLength(label + char) > 64) break; label += char; }
  return label.trim() || fallback;
}

function quoteRustArg(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Rust WebRCON client (`+rcon.web 1`).
 * Connects strictly to loopback (`127.0.0.1` or `::1`) unless explicitly overridden in tests.
 */
export class RustWebRconClient extends EventEmitter {
  private readonly host: string;
  private readonly port: number;
  private readonly password: string;
  private readonly commandTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly socketFactory: (url: string) => RustRconSocketLike;

  private ws: RustRconSocketLike | null = null;
  private connected = false;
  private cancelHandshake?: () => void;
  private nextId = 100;
  private readonly pending = new Map<number, PendingCommand>();

  constructor(options: RustWebRconOptions) {
    super();
    const host = options.host ?? '127.0.0.1';
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
      throw new Error('Rust WebRCON is restricted to local loopback connections for security');
    }
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
      throw new Error('Invalid Rust WebRCON port');
    }
    if (!options.password || typeof options.password !== 'string') {
      throw new Error('Rust WebRCON password is required');
    }
    this.host = host;
    this.port = options.port;
    this.password = options.password;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 8_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
    this.socketFactory = options.socketFactory ?? ((url) => new WebSocket(url) as unknown as RustRconSocketLike);
  }

  get isConnected(): boolean {
    return this.connected && this.ws?.readyState === WS_OPEN;
  }

  async connect(): Promise<void> {
    if (this.isConnected) return;
    this.close();
    const host = this.host === '::1' ? '[::1]' : this.host;
    const url = `ws://${host}:${this.port}/${encodeURIComponent(this.password)}`;
    const ws = this.socketFactory(url);
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupInit();
        try { ws.close(); } catch { /* ignore */ }
        if (this.ws === ws) this.ws = null;
        reject(new Error(`Timed out connecting to Rust WebRCON on ${this.host}:${this.port}`));
      }, this.connectTimeoutMs);

      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupInit();
        this.connected = true;
        this.attachLiveHandlers(ws);
        this.emit('connected');
        resolve();
      };
      const onError = (ev: any) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupInit();
        if (this.ws === ws) this.ws = null;
        reject(new Error(ev?.message || `Failed to connect to Rust WebRCON on ${this.host}:${this.port}`));
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupInit();
        if (this.ws === ws) this.ws = null;
        reject(new Error('Rust WebRCON closed before completing handshake (check RCON password)'));
      };
      const cleanupInit = () => {
        this.cancelHandshake = undefined;
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
      };
      this.cancelHandshake = () => {
        settled = true;
        clearTimeout(timer);
        cleanupInit();
        reject(new Error('Rust WebRCON client closed'));
      };
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    });
  }

  private attachLiveHandlers(ws: RustRconSocketLike): void {
    ws.addEventListener('message', (ev: any) => {
      if (this.ws !== ws) return;
      const raw = typeof ev?.data === 'string' ? ev.data : String(ev?.data ?? '');
      let packet: RustRconPacket;
      try {
        packet = JSON.parse(raw) as RustRconPacket;
      } catch {
        if (raw.trim()) this.emit('log', { type: 'Generic', message: raw });
        return;
      }
      if (!packet || typeof packet.Message !== 'string') return;
      const id = typeof packet.Identifier === 'number' ? packet.Identifier : 0;
      const msg = packet.Message;
      if (id > 0 && this.pending.has(id)) {
        const entry = this.pending.get(id)!;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        if (/^(error|exception)$/i.test(packet.Type ?? '')) {
          entry.reject(new Error('Rust reported a command error. Check the server console.'));
        } else entry.resolve(msg);
        return;
      }
      if (msg) {
        this.emit('log', { type: packet.Type ?? 'Generic', message: msg });
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.connected = false;
      this.rejectAllPending(new Error('Rust WebRCON connection closed'));
      this.emit('disconnected');
    });

    ws.addEventListener('error', (ev: any) => {
      if (this.ws !== ws) return;
      this.emit('error', new Error(ev?.message || 'Rust WebRCON socket error'));
    });
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }

  close(): void {
    this.cancelHandshake?.();
    this.connected = false;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try { ws.close(1000, 'SeedHost closing'); } catch { /* ignore */ }
    }
    this.rejectAllPending(new Error('Rust WebRCON client closed'));
  }

  command(cmd: string, timeoutMs = this.commandTimeoutMs): Promise<string> {
    return this.request(cmd, timeoutMs);
  }

  private async request(cmd: string, timeoutMs: number, sent?: () => void): Promise<string> {
    const clean = sanitizeSingleLine(cmd, 1024);
    if (!this.isConnected || !this.ws) {
      throw new Error('Rust WebRCON is not connected');
    }
    if (this.pending.size >= 64) {
      throw new Error('Too many concurrent Rust WebRCON commands');
    }
    const id = this.nextId++;
    if (this.nextId > 1_000_000) this.nextId = 100;

    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Rust RCON command timed out: ${clean.split(' ')[0]}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws!.send(JSON.stringify({ Identifier: id, Message: clean, Name: 'SeedHost' }));
        sent?.();
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error as Error);
      }
    });
  }

  async status(): Promise<RustServerStatusInfo> {
    const raw = await this.command('status');
    return parseRustStatusOutput(raw);
  }

  async playerList(): Promise<RustPlayerInfo[]> {
    const raw = await this.command('playerlist');
    return parseRustPlayerList(raw);
  }

  async save(): Promise<string> {
    return this.command('server.save');
  }

  /** Save, then quit. Returns whether the quit went out: false means the connection was gone before it. */
  async quit(): Promise<boolean> {
    try { await this.command('server.save', 10_000); } catch { /* proceed to quit even if save reply races */ }
    if (!this.isConnected) return false;
    let sent = false;
    try { await this.request('quit', 4_000, () => { sent = true; }); } catch { /* socket closes during quit */ }
    return sent;
  }

  async say(message: string): Promise<string> {
    const clean = sanitizeSingleLine(message, 400);
    return this.command(`say ${quoteRustArg(clean)}`);
  }

  async kick(steamIdOrName: string, reason = 'Kicked by admin'): Promise<string> {
    const target = sanitizeSingleLine(steamIdOrName, 128);
    const why = sanitizeSingleLine(reason, 200);
    return this.command(`kick ${quoteRustArg(target)} ${quoteRustArg(why)}`);
  }

  async ban(steamId: string, name = 'Player', reason = 'Banned by admin'): Promise<string> {
    const id = sanitizeSingleLine(steamId, 32);
    if (!STEAM_ID_64.test(id)) throw new Error('Rust ban requires a 17-digit SteamID64');
    return this.command(`banid ${id} ${quoteRustArg(playerLabel(name, 'Player'))} ${quoteRustArg(sanitizeSingleLine(reason, 200))}`);
  }

  async unban(steamId: string): Promise<string> {
    const id = sanitizeSingleLine(steamId, 32);
    if (!STEAM_ID_64.test(id)) throw new Error('Rust unban requires a 17-digit SteamID64');
    return this.command(`unban ${id}`);
  }

  private async saveRoles(): Promise<void> {
    try { await this.command('server.writecfg'); }
    catch (cause) {
      throw new Error('The role may have changed, but Rust did not confirm saving it. Check the server before retrying.', { cause });
    }
  }

  async setOwner(steamId: string, name = 'Admin'): Promise<string> {
    const id = sanitizeSingleLine(steamId, 32);
    if (!STEAM_ID_64.test(id)) throw new Error('Rust ownerid requires a 17-digit SteamID64');
    const out = await this.command(`ownerid ${id} ${quoteRustArg(playerLabel(name, 'Admin'))}`);
    await this.saveRoles();
    return out;
  }

  async setModerator(steamId: string, name = 'Moderator'): Promise<string> {
    const id = sanitizeSingleLine(steamId, 32);
    if (!STEAM_ID_64.test(id)) throw new Error('Rust moderatorid requires a 17-digit SteamID64');
    const out = await this.command(`moderatorid ${id} ${quoteRustArg(playerLabel(name, 'Moderator'))}`);
    await this.saveRoles();
    return out;
  }

  async removeOwner(steamId: string): Promise<string> {
    const id = sanitizeSingleLine(steamId, 32);
    if (!STEAM_ID_64.test(id)) throw new Error('Rust removeowner requires a 17-digit SteamID64');
    const out = await this.command(`removeowner ${id}`);
    await this.saveRoles();
    return out;
  }

  async removeModerator(steamId: string): Promise<string> {
    const id = sanitizeSingleLine(steamId, 32);
    if (!STEAM_ID_64.test(id)) throw new Error('Rust removemoderator requires a 17-digit SteamID64');
    const out = await this.command(`removemoderator ${id}`);
    await this.saveRoles();
    return out;
  }

  async reloadOxidePlugin(pluginName: string): Promise<string> {
    const clean = pluginName.trim().replace(/\.cs$/i, '');
    if (!SAFE_PLUGIN_NAME.test(clean)) throw new Error('Invalid Oxide plugin name');
    return this.command(`oxide.reload ${clean}`);
  }
}

export function parseRustPlayerList(raw: string): RustPlayerInfo[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '[]') return [];
  let parsed: unknown;
  try {
    // Some WebRCON versions emit unquoted 17-digit IDs, above Number.MAX_SAFE_INTEGER.
    // Never send a rounded ID to an admin command, even on a runtime without source context.
    parsed = JSON.parse(trimmed, (key: string, value: unknown, context?: { source?: string }) => {
      if (key === 'SteamID' && typeof value === 'number' && !Number.isSafeInteger(value)) {
        return context?.source && STEAM_ID_64.test(context.source) ? context.source : '';
      }
      return value;
    });
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      steamId: String(item.SteamID ?? ''),
      displayName: String(item.DisplayName ?? 'Unknown'),
      address: String(item.Address ?? ''),
      ping: Number.isFinite(Number(item.Ping)) ? Number(item.Ping) : 0,
      connectedSeconds: Number.isFinite(Number(item.ConnectedSeconds)) ? Number(item.ConnectedSeconds) : 0,
      violationLevel: Number.isFinite(Number(item.ViolationLevel)) ? Number(item.ViolationLevel) : 0,
      health: Number.isFinite(Number(item.Health)) ? Number(item.Health) : 0,
    }))
    .filter((p) => Boolean(p.steamId));
}

export function parseRustStatusOutput(raw: string): RustServerStatusInfo {
  const hostname = /^hostname:\s*(.+)$/mi.exec(raw)?.[1]?.trim() ?? null;
  const version = /^version\s*:\s*(.+)$/mi.exec(raw)?.[1]?.trim() ?? null;
  const map = /^map\s*:\s*(.+)$/mi.exec(raw)?.[1]?.trim() ?? null;
  const playersMatch = /^players\s*:\s*(\d+)\s*\((\d+)\s*max\)/mi.exec(raw);
  const fpsMatch = /(\d+(?:\.\d+)?)\s*fps/i.exec(raw);
  const entitiesMatch = /(\d+)\s+entities/i.exec(raw);
  return {
    hostname,
    version,
    map,
    playersOnline: playersMatch ? Number(playersMatch[1]) : null,
    maxPlayers: playersMatch ? Number(playersMatch[2]) : null,
    fps: fpsMatch ? Math.round(Number(fpsMatch[1])) : null,
    entities: entitiesMatch ? Number(entitiesMatch[1]) : null,
    raw,
  };
}
