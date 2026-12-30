import { createHash } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { assertRustDirectory, publishRustFiles } from './rust-config.js';

export interface RustPluginEntry {
  name: string;
  filename: string;
  enabled: boolean;
  sizeBytes: number;
  modifiedAt: number;
  hasConfig: boolean;
  configPath: string | null;
}

const SAFE_PLUGIN_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_PLUGIN_FILENAME = /^[A-Za-z0-9_-]{1,64}\.cs$/;
const MAX_PLUGIN_BYTES = 2 * 1024 * 1024; // 2 MiB max single C# plugin file
const MAX_PLUGIN_CONFIG_BYTES = 1 * 1024 * 1024;

function pluginsDir(serverDir: string): string {
  return path.join(serverDir, 'oxide', 'plugins');
}

function disabledPluginsDir(serverDir: string): string {
  return path.join(serverDir, 'oxide', 'plugins-disabled');
}

function pluginConfigDir(serverDir: string): string {
  return path.join(serverDir, 'oxide', 'config');
}

export function normalizeRustPluginName(raw: string): string {
  if (typeof raw !== 'string') throw new Error('Invalid Oxide plugin name');
  const trimmed = raw.trim().replace(/\.cs$/i, '');
  if (!SAFE_PLUGIN_NAME.test(trimmed)) {
    throw new Error('Oxide plugin name must be 1–64 letters, numbers, dashes, or underscores');
  }
  return trimmed;
}

async function pluginLocation(serverDir: string, name: string) {
  const find = async (dir: string) => {
    await assertRustDirectory(serverDir, dir);
    const file = path.join(dir, `${name}.cs`);
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (info && (!info.isFile() || info.isSymbolicLink())) throw new Error(`Oxide plugin "${name}" must be an ordinary file`);
    return info ? file : null;
  };
  const active = await find(pluginsDir(serverDir));
  const disabled = await find(disabledPluginsDir(serverDir));
  if (active && disabled) throw new Error(`Oxide plugin "${name}" is in both plugins and plugins-disabled. Move one copy aside first.`);
  return { active, disabled };
}

/** File identities for one Engineer turn; never attach file contents or stamps to the prompt. */
export async function rustPluginVersions(serverDir: string): Promise<Map<string, string>> {
  const versions = new Map<string, string>();
  await listRustPlugins(serverDir, versions);
  return versions;
}

export async function listRustPlugins(serverDir: string, versions?: Map<string, string>): Promise<RustPluginEntry[]> {
  const results: RustPluginEntry[] = [];
  const cfgDir = pluginConfigDir(serverDir);
  await assertRustDirectory(serverDir, cfgDir);

  const scan = async (dir: string, enabled: boolean) => {
    await assertRustDirectory(serverDir, dir);
    const entries = await readdir(dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [] as string[];
      throw err;
    });
    for (const filename of entries) {
      if (!SAFE_PLUGIN_FILENAME.test(filename)) continue;
      const full = path.join(dir, filename);
      const st = await lstat(full).catch(() => null);
      if (!st || !st.isFile() || st.isSymbolicLink()) continue;
      const name = filename.slice(0, -3);
      const cfgFile = path.join(cfgDir, `${name}.json`);
      const cfgStat = await lstat(cfgFile).catch(() => null);
      const hasConfig = Boolean(cfgStat && cfgStat.isFile() && !cfgStat.isSymbolicLink());
      if (versions) {
        const stamp = JSON.stringify([enabled, st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs,
          cfgStat?.ino, cfgStat?.size, cfgStat?.mtimeMs, cfgStat?.ctimeMs]);
        if (versions.has(name)) throw new Error('Two copies of the same plugin were found. Check the plugins folder.');
        versions.set(name, stamp);
      }
      results.push({
        name,
        filename,
        enabled,
        sizeBytes: st.size,
        modifiedAt: Math.floor(st.mtimeMs),
        hasConfig,
        configPath: hasConfig ? cfgFile : null,
      });
    }
  };

  await scan(pluginsDir(serverDir), true);
  await scan(disabledPluginsDir(serverDir), false);
  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

interface PluginSource { name: string; bytes: Buffer }

async function installSources(serverDir: string, sources: PluginSource[]): Promise<RustPluginEntry[]> {
  await assertRustDirectory(serverDir, pluginConfigDir(serverDir));
  const edits: Array<{ name: string; enabled: boolean; file: string; old: Buffer | null; next: Buffer; checkTarget: () => Promise<void> }> = [];
  for (const { name, bytes } of sources) {
    if (bytes.length > MAX_PLUGIN_BYTES) throw new Error('Oxide plugin exceeds 2 MiB size limit');
    if (!pluginText(bytes).trim()) throw new Error('Oxide plugin source cannot be empty');
    const { active, disabled } = await pluginLocation(serverDir, name);
    // Updating a disabled plugin must not activate it, or discard it before a successful write.
    const file = disabled ?? path.join(pluginsDir(serverDir), `${name}.cs`);
    const old = active || disabled ? await readFile(file) : null;
    const checkTarget = async () => {
      const current = await pluginLocation(serverDir, name);
      if (active !== current.active || disabled !== current.disabled) throw new Error('Plugin location changed. Check the plugins folder and try again.');
    };
    edits.push({ file, old, next: bytes, checkTarget, name, enabled: !disabled });
  }
  for (const { file } of edits) await mkdir(path.dirname(file), { recursive: true });
  const installed: RustPluginEntry[] = [];
  await publishRustFiles(serverDir, edits, async () => {
    for (const { file, name, enabled } of edits) {
      const st = await lstat(file);
      const cfgFile = path.join(pluginConfigDir(serverDir), `${name}.json`);
      const cfgStat = await lstat(cfgFile).catch(() => null);
      const hasConfig = Boolean(cfgStat && cfgStat.isFile() && !cfgStat.isSymbolicLink());
      installed.push({ name, filename: `${name}.cs`, enabled, sizeBytes: st.size, modifiedAt: Math.floor(st.mtimeMs),
        hasConfig, configPath: hasConfig ? cfgFile : null });
    }
  });
  return installed;
}

export async function installRustPluginFromSource(
  serverDir: string,
  filename: string,
  sourceCode: string,
): Promise<RustPluginEntry> {
  if (typeof sourceCode !== 'string') throw new Error('Oxide plugin source cannot be empty');
  return (await installSources(serverDir, [{ name: normalizeRustPluginName(filename), bytes: Buffer.from(sourceCode, 'utf8') }]))[0]!;
}

async function readPluginSource(sourceFilePath: string): Promise<PluginSource> {
  if (typeof sourceFilePath !== 'string' || !path.isAbsolute(sourceFilePath)) {
    throw new Error('Select an absolute .cs Oxide plugin file');
  }
  const base = path.basename(sourceFilePath);
  if (!SAFE_PLUGIN_FILENAME.test(base)) {
    throw new Error('Oxide plugins must be .cs files with safe filenames (letters, numbers, _, -)');
  }
  const handle = await open(sourceFilePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0 || info.size > MAX_PLUGIN_BYTES) {
      throw new Error('Oxide plugin file must be a non-empty .cs file up to 2 MiB');
    }
    return { name: normalizeRustPluginName(base), bytes: await handle.readFile() };
  } finally {
    await handle.close();
  }
}

/** A single picker action is one publication, even if its last file is unreadable or the drive fills. */
export async function installRustPluginsFromFiles(serverDir: string, paths: string[]): Promise<RustPluginEntry[]> {
  const sources = [];
  for (const sourceFilePath of paths) sources.push(await readPluginSource(sourceFilePath));
  return installSources(serverDir, sources);
}

export async function installRustPluginFromFile(serverDir: string, sourceFilePath: string): Promise<RustPluginEntry> {
  return (await installRustPluginsFromFiles(serverDir, [sourceFilePath]))[0]!;
}

export async function setRustPluginEnabled(
  serverDir: string,
  pluginName: string,
  enabled: boolean,
  beforeChange?: () => Promise<void>,
): Promise<RustPluginEntry> {
  const cleanName = normalizeRustPluginName(pluginName);
  const { active, disabled } = await pluginLocation(serverDir, cleanName);
  const from = active ?? disabled;
  if (!from) throw new Error(`Oxide plugin "${cleanName}" was not found`);
  const to = path.join(enabled ? pluginsDir(serverDir) : disabledPluginsDir(serverDir), `${cleanName}.cs`);
  await assertRustDirectory(serverDir, pluginConfigDir(serverDir));
  if (from !== to) {
    await mkdir(path.dirname(to), { recursive: true });
    const taken = await lstat(to).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const collision = 'The plugin destination changed. Check both copies before trying again.';
    if (taken) throw new Error(collision);
    const source = await lstat(from, { bigint: true });
    if (beforeChange) {
      await beforeChange();
      // An approval can wait on disk while another copy appears. Don't yield to a session
      // change between the final approval and dispatching the rename.
      if (lstatSync(to, { throwIfNoEntry: false })) throw new Error(collision);
    }
    try { await rename(from, to); }
    catch (error) {
      // A failure reported after the move still happened. Accept it only when the exact result is visible.
      const missing = await lstat(from).then(() => false, (e: NodeJS.ErrnoException) => e.code === 'ENOENT');
      const arrived = await lstat(to, { bigint: true }).catch(() => null);
      if (!missing || !arrived?.isFile() || arrived.dev !== source.dev || arrived.ino !== source.ino || arrived.size !== source.size) throw error;
    }
  }

  // The plugin has moved by now. A readback that fails once is retried; a lasting failure must say so.
  const st = await lstat(to).catch(() => lstat(to)).catch((cause: unknown) => {
    throw new Error(`Oxide plugin "${cleanName}" was ${enabled ? 'enabled' : 'disabled'}, but SeedHost could not verify it. Check the plugin list before trying again.`, { cause });
  });
  const cfgFile = path.join(pluginConfigDir(serverDir), `${cleanName}.json`);
  const cfgStat = await lstat(cfgFile).catch(() => null);
  const hasConfig = Boolean(cfgStat && cfgStat.isFile() && !cfgStat.isSymbolicLink());
  return {
    name: cleanName,
    filename: `${cleanName}.cs`,
    enabled,
    sizeBytes: st.size,
    modifiedAt: Math.floor(st.mtimeMs),
    hasConfig,
    configPath: hasConfig ? cfgFile : null,
  };
}

export async function removeRustPlugin(serverDir: string, pluginName: string, beforeChange?: () => Promise<void>): Promise<{ removed: boolean }> {
  const cleanName = normalizeRustPluginName(pluginName);
  const { active, disabled } = await pluginLocation(serverDir, cleanName);
  const file = active ?? disabled;
  if (!file) return { removed: false };
  if (beforeChange) await beforeChange();
  try { await rm(file); }
  catch (error) {
    // The removal may have completed before the error was reported. Accept it only when the file is really gone.
    if (await lstat(file).then(() => true, (missing: NodeJS.ErrnoException) => missing.code !== 'ENOENT')) throw error;
  }
  return { removed: true };
}

function pluginText(bytes: Buffer): string {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('Save the plugin file as UTF-8 and try again.');
  return text;
}

export async function readRustPluginConfig(serverDir: string, pluginName: string): Promise<string | null> {
  const cleanName = normalizeRustPluginName(pluginName);
  await assertRustDirectory(serverDir, pluginConfigDir(serverDir));
  const cfgPath = path.join(pluginConfigDir(serverDir), `${cleanName}.json`);
  try {
    const st = await lstat(cfgPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_PLUGIN_CONFIG_BYTES) {
      throw new Error('Plugin configuration file is invalid or oversized');
    }
    return pluginText(await readFile(cfgPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function pluginConfigHash(content: string | null): string | null {
  return content === null ? null : createHash('sha256').update(content).digest('hex');
}

export async function writeRustPluginConfig(
  serverDir: string,
  pluginName: string,
  rawJson: string,
  expectedHash?: string | null,
  checkSession?: () => void,
): Promise<{ path: string }> {
  const cleanName = normalizeRustPluginName(pluginName);
  if (typeof rawJson !== 'string' || Buffer.byteLength(rawJson, 'utf8') > MAX_PLUGIN_CONFIG_BYTES) {
    throw new Error('Plugin configuration JSON is invalid or oversized');
  }
  // Validate but don't round large IDs or expand compact input past the reader's size limit.
  JSON.parse(rawJson);
  const cfgDir = pluginConfigDir(serverDir);
  await assertRustDirectory(serverDir, cfgDir);
  const cfgPath = path.join(cfgDir, `${cleanName}.json`);
  const current = await readRustPluginConfig(serverDir, cleanName);
  if (expectedHash !== undefined && pluginConfigHash(current) !== expectedHash) {
    throw new Error('Plugin settings changed. Copy your edits and reopen the plugin.');
  }
  await mkdir(cfgDir, { recursive: true });
  await publishRustFiles(serverDir, [{ file: cfgPath, old: current === null ? null : Buffer.from(current), next: Buffer.from(rawJson), checkSession }]);
  return { path: cfgPath };
}
