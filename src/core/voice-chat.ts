import { createSocket } from 'node:dgram';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import path from 'node:path';
import { durableWriteFile, durableWriteJson } from './atomic-fs.js';
import { isUdpPortFree } from './bedrock.js';
import { listMods } from './mods.js';
import { isPluginLoader, type ModLoader } from './modrinth.js';
import type { UdpEndpoint, UdpTunnelKind } from './udp-tunnel.js';

/*
 * Simple Voice Chat (Modrinth `simple-voice-chat`) sends audio over a UDP port of its own, so a Minecraft (TCP) address
 * never carries it. Before each start SeedHost picks a free port, finds the world's public voice address and writes
 * both into the mod's own settings file. A `voice_host` the person typed is never changed: `seedhost-voice.json`
 * remembers the value SeedHost wrote, and any other value is theirs.
 */

export const VOICE_CHAT_PROJECT = '9eGKb6K1';
export const DEFAULT_VOICE_PORT = 24454;
export const VOICE_TUNNEL: UdpTunnelKind = { prefix: 'Seed Hosting Voice ', label: 'voice chat', type: 'mc-simple-voice-chat' };
export const VOICE_FILE = 'seedhost-voice.json';
const CONFIG_NAME = 'voicechat-server.properties';
const MAX_CONFIG = 256 * 1024;

export type { UdpEndpoint as VoiceEndpoint } from './udp-tunnel.js';

/** Whether this server has Simple Voice Chat, however it was installed (SeedHost, a modpack or by hand). */
export async function hasVoiceChat(serverDir: string, loader: ModLoader | null): Promise<boolean> {
  return (await listMods(serverDir, 'server', loader).catch(() => [])).some((mod) => /^voicechat-(?:fabric|quilt|forge|neoforge|bukkit|paper)-/i.test(mod.name));
}

export function voiceConfigFile(serverDir: string, loader: ModLoader | null): string {
  return path.join(serverDir, loader && isPluginLoader(loader) ? 'plugins' : 'config', 'voicechat', CONFIG_NAME);
}

async function readSmall(file: string): Promise<string | null> {
  let handle;
  try { handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_CONFIG) throw new Error('The voice chat settings file can’t be read.');
    return await handle.readFile('utf8');
  } finally { await handle.close(); }
}

export interface VoiceSettings { port: number; host: string }
const valueOf = (text: string, key: string): string | null => {
  const found = [...text.matchAll(new RegExp(`^[ \\t]*${key}[ \\t]*[=:](.*)$`, 'gm'))].at(-1);
  return found ? found[1]!.trim().replace(/\\([:=#!\\ ])/g, '$1') : null;
};
export function parseVoiceSettings(text: string | null): VoiceSettings {
  const port = Number(valueOf(text ?? '', 'port') ?? DEFAULT_VOICE_PORT);
  return { port: Number.isInteger(port) && port <= 65535 && (port >= 1 || port === -1) ? port : DEFAULT_VOICE_PORT, host: valueOf(text ?? '', 'voice_host') ?? '' };
}

/** Change only these keys; every other line, comment and line ending stays. The mod adds whatever is missing itself. */
export function withVoiceSettings(text: string | null, changes: Partial<VoiceSettings>): string {
  let next = text ?? '';
  const newline = next.includes('\r\n') ? '\r\n' : '\n';
  for (const [key, value] of [['port', changes.port], ['voice_host', changes.host]] as const) {
    if (value === undefined) continue;
    const line = `${key}=${value}`, pattern = new RegExp(`^[ \\t]*${key}[ \\t]*[=:][^\\r\\n]*`, 'gm');
    if (pattern.test(next)) next = next.replace(pattern, () => line);
    else next += (next && !next.endsWith('\n') ? newline : '') + line + newline;
  }
  return next;
}

export async function readVoiceSettings(serverDir: string, loader: ModLoader | null): Promise<VoiceSettings> {
  return parseVoiceSettings(await readSmall(voiceConfigFile(serverDir, loader)));
}

/** The `voice_host` SeedHost wrote last, or null. */
async function managedHost(serverDir: string): Promise<string | null> {
  try {
    const saved = JSON.parse(await readSmall(path.join(serverDir, VOICE_FILE)) ?? 'null');
    return saved?.version === 1 && typeof saved.host === 'string' && saved.host.length <= 300 ? saved.host : null;
  } catch { return null; }
}

export const voiceHostOf = (endpoint: UdpEndpoint): string => `${endpoint.address}:${endpoint.port}`;
/** Whether the person set `voice_host` themselves (SeedHost then leaves it, and makes no voice address). */
export async function ownVoiceHost(serverDir: string, loader: ModLoader | null): Promise<string | null> {
  const { host } = await readVoiceSettings(serverDir, loader);
  return host && host !== await managedHost(serverDir) ? host : null;
}

/**
 * Write this start's port and public address. null: there is none, so players use the address they joined with.
 * undefined: it could not be looked up right now, so the last one stays (a tunnel keeps its address).
 */
export async function saveVoiceSettings(serverDir: string, loader: ModLoader | null, port: number, endpoint: UdpEndpoint | null | undefined): Promise<void> {
  const file = voiceConfigFile(serverDir, loader), text = await readSmall(file), before = parseVoiceSettings(text);
  const host = endpoint === undefined ? before.host : endpoint ? voiceHostOf(endpoint) : '';
  const theirs = Boolean(before.host) && before.host !== await managedHost(serverDir);
  const note = path.join(serverDir, VOICE_FILE), changingHost = !theirs && host !== '' && host !== before.host;
  const next = withVoiceSettings(text, { ...(before.port !== port || text === null ? { port } : {}), ...(!theirs && before.host !== host ? { host } : {}) });
  if (next === (text ?? '')) return;
  try {
    if (changingHost) await durableWriteJson(note, { version: 1, host }, { mode: 0o644 });
    await durableWriteFile(file, next, { mode: 0o644, ensureDir: true });
  } catch (error) {
    // A failed replacement can leave the previous host in the config with the new host's
    // note. Restore only our own note, and only if the file really did not change.
    if (changingHost && await readSmall(file).catch(() => undefined) === text && await managedHost(serverDir) === host) {
      if (before.host) await durableWriteJson(note, { version: 1, host: before.host }, { mode: 0o644 }).catch(() => undefined);
      else await rm(note, { force: true }).catch(() => undefined);
    }
    throw error;
  }
}

/** Voice chat is turned off: drop the address SeedHost wrote, then its note. One the person typed stays. */
export async function forgetVoiceSettings(serverDir: string, loader: ModLoader | null): Promise<void> {
  const file = voiceConfigFile(serverDir, loader), text = await readSmall(file).catch(() => null), managed = await managedHost(serverDir);
  if (text !== null && managed && parseVoiceSettings(text).host === managed) await durableWriteFile(file, withVoiceSettings(text, { host: '' }), { mode: 0o644 });
  await rm(path.join(serverDir, VOICE_FILE), { force: true });
}

/** The world's own voice port when it is free on this PC, else the next free one. */
export async function chooseVoicePort(wanted: number, isFree: (port: number) => Promise<boolean> = isUdpPortFree): Promise<number> {
  const first = wanted >= 1 && wanted <= 65535 ? wanted : DEFAULT_VOICE_PORT;
  if (await isFree(first)) return first;
  for (let port = DEFAULT_VOICE_PORT; port < DEFAULT_VOICE_PORT + 64; port++) if (port !== first && await isFree(port)) return port;
  throw new Error(`No free UDP port near ${DEFAULT_VOICE_PORT} for voice chat. Close the program using it and start again.`);
}

/** Simple Voice Chat's own "external ping" (its PingHandler): the server echoes 24 bytes, so a reply proves the route. */
const PING_V1 = Buffer.from('58bc9ae9c7a845e4a11cefbb67199425', 'hex');
export function pingVoiceChat(endpoint: UdpEndpoint, { timeoutMs = 4000, everyMs = 700 }: { timeoutMs?: number; everyMs?: number } = {}): Promise<number | null> {
  return new Promise((resolve) => {
    const socket = createSocket('udp4'), sent = new Map<string, number>();
    let finished = false;
    const done = (value: number | null) => {
      if (finished) return;
      finished = true; clearInterval(repeat); clearTimeout(deadline); socket.close(); resolve(value);
    };
    const send = () => {
      const payload = randomBytes(24);
      sent.set(payload.toString('hex'), performance.now());
      // UDP may lose one packet, so a few are sent.
      socket.send(Buffer.concat([Buffer.from([0xff]), PING_V1, Buffer.from([payload.length]), payload]), endpoint.port, endpoint.address, (error) => { if (error) done(null); });
    };
    socket.on('error', () => done(null));
    socket.on('message', (message) => {
      const at = sent.get(message.toString('hex'));
      if (at !== undefined) done(Math.max(1, Math.round(performance.now() - at)));
    });
    const repeat = setInterval(send, everyMs), deadline = setTimeout(() => done(null), timeoutMs);
    send();
  });
}
