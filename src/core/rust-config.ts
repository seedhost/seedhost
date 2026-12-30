import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { durableWriteFile, renameRetryingWindowsLock } from './atomic-fs.js';

export type RustModFramework = 'vanilla' | 'oxide';
export type RustMapLevel = 'Procedural Map' | 'Barren' | 'HapisIsland' | 'SavasIsland';

export const RUST_MAP_LEVELS: readonly RustMapLevel[] = [
  'Procedural Map',
  'Barren',
  'HapisIsland',
  'SavasIsland',
];

export const RUST_CONFIG_FILE = 'seedhost-rust.json';
export const DEFAULT_RUST_PORT = 28015;
export const DEFAULT_RUST_QUERY_PORT = 28017;
export const DEFAULT_RUST_RCON_PORT = 28016;
export const DEFAULT_RUST_WORLD_SIZE = 3500;
export const DEFAULT_RUST_MAX_PLAYERS = 50;
export const DEFAULT_RUST_SAVE_INTERVAL = 300;
export const DEFAULT_RUST_TICKRATE = 30;
export const MAX_RUST_SEED = 2_147_483_647;

export interface RustServerConfig {
  identity: string;
  hostname: string;
  description: string;
  headerImage: string;
  url: string;
  level: RustMapLevel;
  worldSize: number;
  seed: number;
  maxPlayers: number;
  port: number;
  queryPort: number;
  rconPort: number;
  rconPassword: string;
  saveInterval: number;
  tickrate: number;
  modFramework: RustModFramework;
  pve: boolean;
  tags: string;
}

export type RustServerConfigInput = Partial<RustServerConfig>;

export interface PublicRustServerConfig extends Omit<RustServerConfig, 'rconPassword'> {
  hasRconPassword: boolean;
}

const IDENTITY_RE = /^[A-Za-z0-9_-]{1,32}$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const RCON_PASSWORD_RE = /^[A-Za-z0-9._-]{12,128}$/;

export function randomRustSeed(): number {
  return randomInt(1, MAX_RUST_SEED);
}

export function generateRustRconPassword(): string {
  return randomBytes(18).toString('hex');
}

export function rustExecutableName(platform: string = process.platform): string {
  return platform === 'win32' ? 'RustDedicated.exe' : 'RustDedicated';
}

function validateOptionalHttpsUrl(value: unknown, field: string): string {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string' || value.length > 512 || CONTROL_CHARS_RE.test(value)) {
    throw new Error(`Invalid Rust ${field} URL`);
  }
  const trimmed = value.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Rust ${field} URL`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Rust ${field} must be an http(s) URL`);
  }
  return trimmed;
}

function validatePort(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1024 || value > 65535) {
    throw new Error(`Rust ${field} must be a whole port number from 1024 to 65535`);
  }
  return value;
}

export function defaultRustConfig(overrides: RustServerConfigInput = {}): RustServerConfig {
  const base: RustServerConfig = {
    identity: 'seedhost',
    hostname: 'SeedHost Rust Server',
    description: 'Hosted with SeedHost',
    headerImage: '',
    url: '',
    level: 'Procedural Map',
    worldSize: DEFAULT_RUST_WORLD_SIZE,
    seed: randomRustSeed(),
    maxPlayers: DEFAULT_RUST_MAX_PLAYERS,
    port: DEFAULT_RUST_PORT,
    queryPort: DEFAULT_RUST_QUERY_PORT,
    rconPort: DEFAULT_RUST_RCON_PORT,
    rconPassword: generateRustRconPassword(),
    saveInterval: DEFAULT_RUST_SAVE_INTERVAL,
    tickrate: DEFAULT_RUST_TICKRATE,
    modFramework: 'vanilla',
    pve: false,
    tags: '',
  };
  return validateRustConfig({ ...base, ...overrides });
}

export function validateRustConfig(raw: unknown): RustServerConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid Rust server configuration');
  }
  const input = raw as Record<string, unknown>;
  const identity = typeof input.identity === 'string' ? input.identity.trim() : '';
  if (!IDENTITY_RE.test(identity)) {
    throw new Error('Rust server identity must be 1–32 letters, numbers, dashes, or underscores');
  }
  const hostname = typeof input.hostname === 'string' ? input.hostname.trim() : '';
  if (!hostname || hostname.length > 128 || CONTROL_CHARS_RE.test(hostname)) {
    throw new Error('Rust hostname must be 1–128 printable characters');
  }
  if (input.description !== undefined && typeof input.description !== 'string') throw new Error('Rust description must be text');
  const description = typeof input.description === 'string' ? input.description.replace(/\r/g, '').trim() : '';
  if (description.length > 512 || /[\x00-\x08\x0b-\x1f\x7f]/.test(description)) {
    throw new Error('Rust description must be at most 512 printable characters');
  }
  const headerImage = validateOptionalHttpsUrl(input.headerImage, 'headerImage');
  const url = validateOptionalHttpsUrl(input.url, 'url');
  const level = input.level as RustMapLevel;
  if (typeof level !== 'string' || !(RUST_MAP_LEVELS as readonly string[]).includes(level)) {
    throw new Error(`Unsupported Rust map level (${RUST_MAP_LEVELS.join(', ')})`);
  }
  const worldSize = input.worldSize;
  if (typeof worldSize !== 'number' || !Number.isInteger(worldSize) || worldSize < 1000 || worldSize > 6000) {
    throw new Error('Rust world size must be a whole number from 1000 to 6000');
  }
  const seed = input.seed;
  if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > MAX_RUST_SEED) {
    throw new Error(`Rust world seed must be a whole number from 0 to ${MAX_RUST_SEED}`);
  }
  const maxPlayers = input.maxPlayers;
  if (typeof maxPlayers !== 'number' || !Number.isInteger(maxPlayers) || maxPlayers < 1 || maxPlayers > 500) {
    throw new Error('Rust max players must be a whole number from 1 to 500');
  }
  const port = validatePort(input.port, 'game port');
  const queryPort = validatePort(input.queryPort, 'query port');
  const rconPort = validatePort(input.rconPort, 'RCON port');
  if (port === rconPort || queryPort === rconPort) {
    throw new Error('Rust RCON port must be distinct from the game and query ports');
  }
  const rconPassword = typeof input.rconPassword === 'string' && input.rconPassword.trim()
    ? input.rconPassword.trim()
    : generateRustRconPassword();
  if (!RCON_PASSWORD_RE.test(rconPassword)) {
    throw new Error('Rust RCON password must be 12–128 safe characters (letters, numbers, ., _, -)');
  }
  const saveInterval = input.saveInterval;
  if (typeof saveInterval !== 'number' || !Number.isInteger(saveInterval) || saveInterval < 60 || saveInterval > 3600) {
    throw new Error('Rust save interval must be a whole number of seconds from 60 to 3600');
  }
  const tickrate = input.tickrate;
  if (typeof tickrate !== 'number' || !Number.isInteger(tickrate) || tickrate < 10 || tickrate > 100) {
    throw new Error('Rust tickrate must be a whole number from 10 to 100');
  }
  const modFramework = input.modFramework;
  if (modFramework !== 'vanilla' && modFramework !== 'oxide') {
    throw new Error('Rust mod framework must be vanilla or oxide');
  }
  if (input.pve !== undefined && typeof input.pve !== 'boolean') throw new Error('Choose on or off for Rust PvE');
  if (input.tags !== undefined && typeof input.tags !== 'string') throw new Error('Rust tags must be text');
  const pve = input.pve ?? false;
  const tags = input.tags?.trim() ?? '';
  if (tags.length > 128 || CONTROL_CHARS_RE.test(tags) || /["\\]/.test(tags)) {
    throw new Error('Rust tags must be at most 128 safe characters');
  }

  return {
    identity,
    hostname,
    description,
    headerImage,
    url,
    level,
    worldSize,
    seed,
    maxPlayers,
    port,
    queryPort,
    rconPort,
    rconPassword,
    saveInterval,
    tickrate,
    modFramework,
    pve,
    tags,
  };
}

export function redactRustConfigForUi(config: RustServerConfig): PublicRustServerConfig {
  const { rconPassword, ...rest } = config;
  return { ...rest, hasRconPassword: Boolean(rconPassword) };
}

export function sanitizeRustLogLine(line: string, rconPassword?: string): string {
  let clean = line;
  if (rconPassword && rconPassword.length >= 6) {
    clean = clean.split(rconPassword).join('[REDACTED]');
  }
  clean = clean.replace(/(\+?rcon\.password\s+)("[^"]*"|\S+)/gi, '$1[REDACTED]');
  return clean;
}

/**
 * Build argv passed to `RustDedicated` with `shell: false`.
 * RCON binds strictly to `127.0.0.1` so credentials never listen on public interfaces.
 */
export function buildRustLaunchArgs(config: RustServerConfig): string[] {
  const valid = validateRustConfig(config);
  const args: string[] = [
    '-batchmode',
    '-nographics',
    '+server.ip', '0.0.0.0',
    '+server.port', String(valid.port),
    '+server.queryport', String(valid.queryPort),
    '+server.identity', valid.identity,
    '+server.hostname', valid.hostname,
    '+server.level', valid.level,
    '+server.worldsize', String(valid.worldSize),
    '+server.seed', String(valid.seed),
    '+server.maxplayers', String(valid.maxPlayers),
    '+server.saveinterval', String(valid.saveInterval),
    '+server.tickrate', String(valid.tickrate),
    '+server.pve', valid.pve ? 'true' : 'false',
    '+rcon.ip', '127.0.0.1',
    '+rcon.port', String(valid.rconPort),
    '+rcon.password', valid.rconPassword,
    '+rcon.web', '1',
    '-logfile', '-',
  ];
  if (valid.description) args.push('+server.description', valid.description.replace(/\n/g, '\\n'));
  if (valid.headerImage) args.push('+server.headerimage', valid.headerImage);
  if (valid.url) args.push('+server.url', valid.url);
  if (valid.tags) args.push('+server.tags', valid.tags);
  return args;
}

function escapeCfgString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n');
}

export function formatRustServerCfg(config: RustServerConfig): string {
  const valid = validateRustConfig(config);
  const lines = [
    '// Managed by SeedHost — edits here persist across Rust restarts.',
    `server.hostname "${escapeCfgString(valid.hostname)}"`,
    `server.description "${escapeCfgString(valid.description)}"`,
    `server.maxplayers ${valid.maxPlayers}`,
    `server.worldsize ${valid.worldSize}`,
    `server.seed ${valid.seed}`,
    `server.saveinterval ${valid.saveInterval}`,
    `server.tickrate ${valid.tickrate}`,
    `server.pve ${valid.pve ? 'true' : 'false'}`,
  ];
  if (valid.headerImage) lines.push(`server.headerimage "${escapeCfgString(valid.headerImage)}"`);
  if (valid.url) lines.push(`server.url "${escapeCfgString(valid.url)}"`);
  if (valid.tags) lines.push(`server.tags "${escapeCfgString(valid.tags)}"`);
  return lines.join('\n') + '\n';
}

/** Do not follow a junction into another instance. A missing suffix can be created by the caller. */
export async function assertRustDirectory(serverDir: string, directory: string): Promise<void> {
  const relative = path.relative(serverDir, directory);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Rust directory must be inside the server folder');
  }
  let current = serverDir;
  for (const part of ['', ...relative.split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!info) return;
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Rust folder must be an ordinary directory, not a link');
  }
}

export function rustIdentityDir(serverDir: string, identity: string): string {
  if (!IDENTITY_RE.test(identity)) throw new Error('Invalid Rust server identity');
  return path.join(serverDir, 'server', identity);
}

export async function readRustConfig(serverDir: string): Promise<RustServerConfig | null> {
  const file = path.join(serverDir, RUST_CONFIG_FILE);
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 128 * 1024) {
      throw new Error('Rust configuration file is invalid or oversized');
    }
    const raw = JSON.parse((await handle.readFile()).toString('utf8'));
    if (!raw || typeof raw !== 'object' || raw.version !== 1 || !raw.config) {
      throw new Error('Unsupported Rust configuration version');
    }
    return validateRustConfig(raw.config);
  } finally {
    await handle.close();
  }
}

export class RustConfigChangedError extends Error {}

async function existingConfig(file: string): Promise<Buffer | null> {
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Rust configuration must be an ordinary file');
  return readFile(file);
}

function mergeServerCfg(config: RustServerConfig, previous: Buffer | null): string {
  const generated = formatRustServerCfg(config);
  if (!previous?.length) return generated;
  // Keep custom rules and comments. Neither stale GUI fields nor conflicting launch/RCON
  // directives should override the new settings. Do not silently transcode binary input.
  const text = previous.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(previous)) throw new Error('Rust server.cfg must be UTF-8. Check the file before saving.');
  const header = generated.split('\n', 1)[0];
  const managed = /^\s*\+?(?:server\.(?:hostname|description|maxplayers|worldsize|seed|saveinterval|tickrate|pve|headerimage|url|tags|level|ip|port|queryport|identity)|rcon\.(?:ip|port|password|web))(?:\s|$)/i;
  const extra = text.replace(/^\uFEFF/, '').split(/(?<=\n)/).filter(line => line.trim() !== header && !managed.test(line));
  return generated + extra.join('');
}

interface RustConfigPublication {
  /** A wipe stages saves before publishing its config. Don't overwrite intervening edits. */
  expected?: RustServerConfig;
  checkSession?: () => void;
  commit?: (config: RustServerConfig) => Promise<void>;
}

export async function writeRustConfig(serverDir: string, config: RustServerConfig, publication: RustConfigPublication = {}): Promise<RustServerConfig> {
  const valid = validateRustConfig(config);
  const cfgDir = path.join(rustIdentityDir(serverDir, valid.identity), 'cfg');
  await assertRustDirectory(serverDir, cfgDir);
  await mkdir(cfgDir, { recursive: true });
  const json = path.join(serverDir, RUST_CONFIG_FILE);
  const cfg = path.join(cfgDir, 'server.cfg');
  const prior = await existingConfig(json);
  if (publication.expected && JSON.stringify(await readRustConfig(serverDir)) !== JSON.stringify(publication.expected)) {
    throw new RustConfigChangedError('Rust settings changed. Review them and try again.');
  }
  const before = await existingConfig(cfg);
  await publishRustFiles(serverDir, [
    { file: json, old: prior, checkSession: publication.checkSession, next: Buffer.from(JSON.stringify({ version: 1, config: valid })) },
    { file: cfg, old: before, checkSession: publication.checkSession, next: Buffer.from(mergeServerCfg(valid, before)) },
  ], () => { publication.checkSession?.(); return publication.commit?.(valid); });
  return valid;
}

const publishing = new Set<string>();
interface RustEdit { file: string; old: Buffer | null; next: Buffer; checkTarget?: () => Promise<void>; checkSession?: () => void }

/** Reserve rollback bytes and repeat the stale-file check at each replace, including Windows retries. */
export async function publishRustFiles(serverDir: string, edits: RustEdit[], commit?: () => Promise<void> | undefined): Promise<void> {
  const keys = edits.map(({ file }) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file));
  if (new Set(keys).size !== keys.length) throw new Error('Choose one file per Rust plugin name.');
  if (keys.some(key => publishing.has(key))) throw new RustConfigChangedError('A Rust settings save is in progress. Review the settings and try again.');
  const pending = edits.map(item => ({ ...item, backup: path.join(serverDir, `.seedhost-rust-config-${path.basename(item.file)}-${randomUUID()}.old`), attempted: false }));
  const changed = (file: string) => new RustConfigChangedError(`Rust ${path.basename(file)} changed. Review it and save again.`);
  const check = async (file: string, expected: Buffer | null) => {
    await assertRustDirectory(serverDir, path.dirname(file));
    const current = await existingConfig(file);
    if (expected ? !current?.equals(expected) : current) throw changed(file);
  };
  const keep: string[] = [];
  for (const key of keys) publishing.add(key);
  try {
    // Reserve rollback space before changing any file. A directory sync can fail AFTER a rename.
    for (const item of pending) if (item.old && !item.old.equals(item.next)) await durableWriteFile(item.backup, item.old, { verify: true });
    for (const item of pending) {
      if (item.old?.equals(item.next)) { item.checkSession?.(); continue; }
      await durableWriteFile(item.file, item.next, { verify: true, beforeRename: async () => {
        await item.checkTarget?.();
        await check(item.file, item.old);
        item.checkSession?.();
        item.attempted = true;
      } });
    }
    for (const { file, next } of pending) await check(file, next);
    await commit?.();
  } catch (error) {
    const failures: unknown[] = [];
    for (const item of pending.reverse()) {
      if (!item.attempted) continue;
      try {
        // Only roll back our own replacement, never an intervening manual save.
        await assertRustDirectory(serverDir, path.dirname(item.file));
        const current = await existingConfig(item.file);
        if (!current && item.old) throw changed(item.file); // retain the only known copy
        if (!current?.equals(item.next)) continue;
        if (item.old) await renameRetryingWindowsLock(item.backup, item.file, () => check(item.file, item.next));
        else await rm(item.file, { force: true });
      } catch (rollback) {
        if (item.old) keep.push(item.backup);
        failures.push(rollback);
      }
    }
    if (failures.length) {
      const recovery = keep.length ? ` Original settings kept in ${keep.join(', ')}.` : '';
      throw new Error(`Rust settings could not be restored. Check the files before starting.${recovery}`, { cause: new AggregateError([error, ...failures]) });
    }
    throw error;
  } finally {
    for (const key of keys) publishing.delete(key);
    for (const { backup } of pending) if (!keep.includes(backup)) await rm(backup, { force: true }).catch(() => undefined);
  }
}

export async function readRustServerCfgRaw(serverDir: string, identity: string): Promise<string> {
  const cfgDir = path.join(rustIdentityDir(serverDir, identity), 'cfg');
  await assertRustDirectory(serverDir, cfgDir);
  return (await existingConfig(path.join(cfgDir, 'server.cfg')))?.toString('utf8') ?? '';
}
