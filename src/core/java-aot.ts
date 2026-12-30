import { createHash } from 'node:crypto';
import { lstat, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { probeJava, type JavaRuntime } from './server-setup.js';
import { configuredLauncherGame } from './server-zip.js';

const javaProbeCache = new Map<string, { sig: string; runtime: JavaRuntime }>();

async function cachedProbeJava(executable: string): Promise<JavaRuntime | null> {
  try {
    const st = await stat(executable, { bigint: true });
    if (!st.isFile()) return null;
    const sig = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    const key = process.platform === 'win32' ? executable.toLowerCase() : executable;
    const existing = javaProbeCache.get(key);
    if (existing && existing.sig === sig) return existing.runtime;
    const runtime = await probeJava(executable).catch(() => null);
    if (!runtime) return null; // A busy executable can be probed again next launch.
    if (javaProbeCache.size > 32) javaProbeCache.clear();
    javaProbeCache.set(key, { sig, runtime });
    return runtime;
  } catch {
    return null;
  }
}

function hasExistingAotOrCdsFlags(args: readonly string[]): boolean {
  return args.some((arg) =>
    /^-XX:(?:AOTCache|AOTCacheOutput|AOTConfiguration|AOTMode|SharedArchiveFile|ArchiveClassesAtExit)/i.test(arg)
    || /^-Xshare:/i.test(arg),
  );
}

async function optionalDirectory(dir: string) {
  try { return (await readdir(dir)).sort(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function listTree(root: string, limit: number, changed: (time: bigint) => void): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const names = prefix ? (await readdir(dir)).sort() : await optionalDirectory(dir);
    for (const name of names) {
      if (out.length >= limit) throw new Error('Incomplete library inventory');
      const full = path.join(dir, name);
      const st = await lstat(full, { bigint: true });
      if (st.isSymbolicLink()) throw new Error('Unknown linked library');
      if (st.isDirectory()) await walk(full, `${prefix}${name}/`);
      else if (st.isFile()) { changed(st.ctimeNs); out.push(`${prefix}${name}:${st.size}:${st.mtimeNs}`); }
    }
  };
  await walk(root, '');
  return out;
}

async function fingerprintServerInputs(
  runtime: JavaRuntime,
  serverDir: string,
  jarArg: string,
  args: readonly string[],
): Promise<{ key: string; changedAt: bigint }> {
  // Keep the v2 filenames. Restores and launcher updates can retain size and mtime;
  // never use an existing cache older than any file's last metadata change.
  let changedAt = 0n;
  const changed = (time: bigint) => { if (time > changedAt) changedAt = time; };
  const hash = createHash('sha256');
  hash.update(JSON.stringify({
    v: 2,
    exe: process.platform === 'win32' ? runtime.executable.toLowerCase() : runtime.executable,
    javaVersion: runtime.version,
    args,
    env: [
      process.env.JAVA_TOOL_OPTIONS ?? '',
      process.env.JDK_JAVA_OPTIONS ?? '',
      process.env._JAVA_OPTIONS ?? '',
    ],
  }));
  const jarPath = path.isAbsolute(jarArg) ? jarArg : path.join(serverDir, jarArg);
  const jarStat = await stat(jarPath, { bigint: true });
  changed(jarStat.ctimeNs);
  changed((await stat(runtime.executable, { bigint: true })).ctimeNs);
  const split = /^(fabric|quilt)-server-launch(?:er)?\.jar$/i.exec(path.basename(jarPath));
  if (split) {
    const game = await configuredLauncherGame(serverDir, split[1]!.toLowerCase() === 'fabric' ? 'fabric' : 'quilt');
    if (game) changed(game.changedAt);
    const target = await lstat(game?.target ?? path.join(serverDir, 'server.jar'), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (!game && error.code === 'ENOENT') return null; // Older self-contained launcher.
      throw error;
    });
    if (target) changed(target.ctimeNs);
  }
  hash.update(`|jar:${jarStat.size}:${jarStat.mtimeNs}`);
  // The launcher's libraries (Fabric Loader, Mixin, ASM, and the bundled game libraries): a loader update must
  // never reuse a cache made for the previous loader.
  for (const entry of await listTree(path.join(serverDir, 'libraries'), 4096, changed)) hash.update(`|lib:${entry}`);
  const modsDir = path.join(serverDir, 'mods');
  for (const name of await optionalDirectory(modsDir)) {
    const entryStat = await lstat(path.join(modsDir, name), { bigint: true });
    if (entryStat.isSymbolicLink()) throw new Error('Unknown linked mod');
    if (entryStat.isFile()) { changed(entryStat.ctimeNs); hash.update(`|mod:${name}:${entryStat.size}:${entryStat.mtimeNs}`); }
  }
  return { key: hash.digest('hex'), changedAt };
}

export interface JavaAotPlan {
  mode: 'none' | 'use';
  /** Where a cache for exactly these launch inputs lives (it may not exist). */
  aotPath?: string;
  args: string[];
}

/**
 * On Java 25+ (JEP 483/514), uses an Ahead-of-Time class/linking cache that already exists for exactly these launch
 * inputs (stored OUTSIDE the managed server folder, so snapshots stay clean). It never asks Java to record a new one:
 * Java writes a recorded cache while it exits, which made that Stop 5–19 s slower (measured on Fabric, vanilla and
 * Paper), while a Fabric start was no faster with the cache and vanilla/Paper starts only 0.5–1.5 s faster.
 * Never modifies saved launch profiles and fails open to the plain launch args on any mismatch.
 */
export async function resolveJavaAotArgs(options: {
  cacheRoot: string;
  serverDir: string;
  executable: string;
  args: readonly string[];
}): Promise<JavaAotPlan> {
  const baseArgs = [...options.args];
  try {
    const jarIndex = baseArgs.indexOf('-jar');
    if (jarIndex < 0 || jarIndex + 1 >= baseArgs.length) return { mode: 'none', args: baseArgs };
    const jarArg = baseArgs[jarIndex + 1];
    if (!jarArg || jarArg.startsWith('-')) return { mode: 'none', args: baseArgs };
    if (hasExistingAotOrCdsFlags(baseArgs)) return { mode: 'none', args: baseArgs };
    const runtime = await cachedProbeJava(options.executable);
    if (!runtime || runtime.major < 25) return { mode: 'none', args: baseArgs };

    const { key, changedAt } = await fingerprintServerInputs(runtime, options.serverDir, jarArg, baseArgs);
    const filename = `mc-${key.slice(0, 24)}.aot`;
    const aotPath = path.join(options.cacheRoot, filename);
    const existing = await lstat(aotPath, { bigint: true }).catch(() => null);
    const prefix = baseArgs.slice(0, jarIndex);
    const suffix = baseArgs.slice(jarIndex);

    if (existing?.isFile() && existing.size > 0 && existing.mtimeNs >= changedAt) {
      return {
        mode: 'use',
        aotPath,
        args: [...prefix, '-XX:AOTMode=auto', `-XX:AOTCache=${aotPath}`, ...suffix],
      };
    }
    return { mode: 'none', aotPath, args: baseArgs };
  } catch {
    return { mode: 'none', args: baseArgs };
  }
}
