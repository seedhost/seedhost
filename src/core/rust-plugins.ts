import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { durableWriteFile } from './atomic-fs.js';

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

export async function listRustPlugins(serverDir: string): Promise<RustPluginEntry[]> {
  const results: RustPluginEntry[] = [];
  const cfgDir = pluginConfigDir(serverDir);

  const scan = async (dir: string, enabled: boolean) => {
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

export async function installRustPluginFromSource(
  serverDir: string,
  filename: string,
  sourceCode: string,
): Promise<RustPluginEntry> {
  const cleanName = normalizeRustPluginName(filename);
  if (typeof sourceCode !== 'string' || !sourceCode.trim()) {
    throw new Error('Oxide plugin source cannot be empty');
  }
  const bytes = Buffer.from(sourceCode, 'utf8');
  if (bytes.length > MAX_PLUGIN_BYTES) {
    throw new Error('Oxide plugin exceeds 2 MiB size limit');
  }
  const targetDir = pluginsDir(serverDir);
  await mkdir(targetDir, { recursive: true });
  const target = path.join(targetDir, `${cleanName}.cs`);
  // Remove any stale disabled copy of the same plugin so only one active copy exists.
  await rm(path.join(disabledPluginsDir(serverDir), `${cleanName}.cs`), { force: true }).catch(() => undefined);
  await durableWriteFile(target, bytes, { ensureDir: true });
  const st = await lstat(target);
  const cfgFile = path.join(pluginConfigDir(serverDir), `${cleanName}.json`);
  const cfgStat = await lstat(cfgFile).catch(() => null);
  const hasConfig = Boolean(cfgStat && cfgStat.isFile() && !cfgStat.isSymbolicLink());
  return {
    name: cleanName,
    filename: `${cleanName}.cs`,
    enabled: true,
    sizeBytes: st.size,
    modifiedAt: Math.floor(st.mtimeMs),
    hasConfig,
    configPath: hasConfig ? cfgFile : null,
  };
}

export async function installRustPluginFromFile(
  serverDir: string,
  sourceFilePath: string,
): Promise<RustPluginEntry> {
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
    const content = (await handle.readFile()).toString('utf8');
    return await installRustPluginFromSource(serverDir, base, content);
  } finally {
    await handle.close();
  }
}

export async function setRustPluginEnabled(
  serverDir: string,
  pluginName: string,
  enabled: boolean,
): Promise<RustPluginEntry> {
  const cleanName = normalizeRustPluginName(pluginName);
  const activePath = path.join(pluginsDir(serverDir), `${cleanName}.cs`);
  const disabledPath = path.join(disabledPluginsDir(serverDir), `${cleanName}.cs`);

  const from = enabled ? disabledPath : activePath;
  const to = enabled ? activePath : disabledPath;
  const toDir = path.dirname(to);

  const already = await lstat(to).catch(() => null);
  const src = await lstat(from).catch(() => null);
  if (!src && !already) {
    throw new Error(`Oxide plugin "${cleanName}" was not found`);
  }
  if (src) {
    if (!src.isFile() || src.isSymbolicLink()) {
      throw new Error(`Oxide plugin "${cleanName}" must be an ordinary file`);
    }
    await mkdir(toDir, { recursive: true });
    await rename(from, to);
  }

  const st = await lstat(to);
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

export async function removeRustPlugin(serverDir: string, pluginName: string): Promise<{ removed: boolean }> {
  const cleanName = normalizeRustPluginName(pluginName);
  let removed = false;
  for (const dir of [pluginsDir(serverDir), disabledPluginsDir(serverDir)]) {
    const file = path.join(dir, `${cleanName}.cs`);
    const st = await lstat(file).catch(() => null);
    if (st && st.isFile() && !st.isSymbolicLink()) {
      await rm(file, { force: true });
      removed = true;
    }
  }
  return { removed };
}

export async function readRustPluginConfig(serverDir: string, pluginName: string): Promise<string | null> {
  const cleanName = normalizeRustPluginName(pluginName);
  const cfgPath = path.join(pluginConfigDir(serverDir), `${cleanName}.json`);
  try {
    const st = await lstat(cfgPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_PLUGIN_CONFIG_BYTES) {
      throw new Error('Plugin configuration file is invalid or oversized');
    }
    return await readFile(cfgPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function writeRustPluginConfig(
  serverDir: string,
  pluginName: string,
  rawJson: string,
): Promise<{ path: string }> {
  const cleanName = normalizeRustPluginName(pluginName);
  if (typeof rawJson !== 'string' || Buffer.byteLength(rawJson, 'utf8') > MAX_PLUGIN_CONFIG_BYTES) {
    throw new Error('Plugin configuration JSON is invalid or oversized');
  }
  // Fail closed on invalid JSON before touching disk.
  const parsed = JSON.parse(rawJson);
  const formatted = JSON.stringify(parsed, null, 2) + '\n';
  const cfgDir = pluginConfigDir(serverDir);
  await mkdir(cfgDir, { recursive: true });
  const cfgPath = path.join(cfgDir, `${cleanName}.json`);
  await durableWriteFile(cfgPath, formatted, { ensureDir: true });
  return { path: cfgPath };
}
