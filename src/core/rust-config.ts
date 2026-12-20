import { randomBytes, randomInt } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { durableWriteFile, durableWriteJson } from './atomic-fs.js';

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
  const pve = Boolean(input.pve);
  const tags = typeof input.tags === 'string' ? input.tags.trim() : '';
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

export async function writeRustConfig(serverDir: string, config: RustServerConfig): Promise<RustServerConfig> {
  const valid = validateRustConfig(config);
  const st = await lstat(serverDir).catch(() => null);
  if (st && (!st.isDirectory() || st.isSymbolicLink())) {
    throw new Error('Rust server folder must be an ordinary directory');
  }
  await mkdir(serverDir, { recursive: true });
  await durableWriteJson(path.join(serverDir, RUST_CONFIG_FILE), { version: 1, config: valid }, { ensureDir: true, mode: 0o600 });
  const cfgDir = path.join(rustIdentityDir(serverDir, valid.identity), 'cfg');
  await mkdir(cfgDir, { recursive: true });
  await durableWriteFile(path.join(cfgDir, 'server.cfg'), formatRustServerCfg(valid), { ensureDir: true });
  return valid;
}

export async function readRustServerCfgRaw(serverDir: string, identity: string): Promise<string> {
  const cfgPath = path.join(rustIdentityDir(serverDir, identity), 'cfg', 'server.cfg');
  try {
    return await readFile(cfgPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}
