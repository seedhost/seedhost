import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { validateCustomJavaArgs } from './java-arguments.js';
import { modTarget } from './mod-index.js';
import { isGameVersion } from './modrinth.js';
import { requiredJavaMajor, type JavaRuntime } from './server-setup.js';
import { detectServer, type DetectedServer } from './server-zip.js';

/*
 * How this PC starts a group's world. The world's own files decide what is launched (a server .jar, or the Forge /
 * NeoForge installer's argument file); this PC decides the Java, the memory and the tuning flags. Start scripts that
 * came with the world are never run, and no path outside the server folder is ever taken from it.
 */

/** The installer's own argument file, the only `@file` a launch plan may name. */
const INSTALLER_ARGS = /^@libraries\/net\/(?:neoforged\/(?:neoforge|forge)|minecraftforge\/forge)\/[\w.+-]+\/(?:win|unix)_args\.txt$/;
const PLAIN_SERVER_JAR = /^(?:server|minecraft_server[._][\w.+-]+)\.jar$/i;
const AMBIGUOUS = 'Group Start requires an unambiguous server JAR in the world’s folder; unsupported layouts cannot use Group Start.';

/** The arguments after this PC's own memory and tuning flags. */
async function launchPlan(serverDir: string, localArgs: readonly string[], detected: DetectedServer | null): Promise<string[]> {
  const at = localArgs.indexOf('-jar'), localJar = at >= 0 ? localArgs[at + 1] : undefined;
  const ownChoice = async () => localJar && /^[\w.+ -]+\.jar$/i.test(localJar) && (await lstat(path.join(serverDir, localJar)).catch(() => null))?.isFile()
    ? ['-jar', localJar, 'nogui'] : null;
  const jar = detected?.args[0] === '-jar' ? detected.args[1]! : null;
  if (detected && jar && PLAIN_SERVER_JAR.test(jar)) {
    // A plain server.jar beside other jars says nothing about which one this server really runs.
    const jars = (await readdir(serverDir, { withFileTypes: true })).filter(entry => entry.isFile() && /\.jar$/i.test(entry.name));
    if (jars.length > 1) detected = null;
  }
  const plan = detected?.args ?? await ownChoice();
  if (!plan) throw new Error(AMBIGUOUS);
  return plan;
}

const launcherAt = (args: readonly string[]) => args.findIndex(arg => arg === '-jar' || INSTALLER_ARGS.test(arg));

async function launchArgs(serverDir: string, localArgs: readonly string[], detected: DetectedServer | null): Promise<string[]> {
  const launcher = launcherAt(localArgs);
  if (localArgs.length && launcher < 0) throw new Error('Unsupported local Java launch plan; configure a supported JAR plan for this group');
  const prefix = localArgs.slice(0, Math.max(0, launcher));
  const heap = prefix.filter(arg => /^-Xm[sx]\d+[MG]$/i.test(arg));
  const custom = validateCustomJavaArgs(prefix.filter(arg => !heap.includes(arg)));
  return [...heap, ...custom, ...await launchPlan(serverDir, localArgs, detected)];
}

export async function groupJavaLaunchArgs(serverDir: string, localArgs: string[] = []): Promise<string[]> {
  return launchArgs(serverDir, localArgs, await detectServer(serverDir, 'folder').catch(() => null));
}

/** Memory for a server nobody sized on this PC yet: more with mods, never more than half of what the PC has. */
export function defaultServerMemoryMiB(server: Pick<DetectedServer, 'loader' | 'mods'>, totalMiB: number, chosen?: number): number {
  const preferred = chosen ?? (server.mods > 0 && server.loader !== 'paper' && server.loader !== 'purpur' ? 4096 : 2048);
  return chosen ?? (totalMiB > 0 ? Math.max(1024, Math.min(preferred, Math.floor(totalMiB / 2 / 512) * 512)) : preferred);
}

export interface GroupLaunchDeps {
  /** Where Seed Hosting keeps the Java it installs. */
  runtimeRoot: string;
  javaForRelease: (gameVersion: string, runtimeRoot: string) => Promise<JavaRuntime>;
  probe: (executable: string) => Promise<JavaRuntime>;
  discover: (runtimeRoot: string) => Promise<JavaRuntime[]>;
  systemMemoryMiB?: number;
}

/** The whole launch profile for a group world on this PC, with Java found or installed like a new server's. */
export async function resolveGroupLaunch<T extends { executable: string; args: readonly string[] }>(serverDir: string, local: T, deps: GroupLaunchDeps): Promise<T & { args: string[] }> {
  const detected = await detectServer(serverDir, 'folder').catch(() => null);
  let args = await launchArgs(serverDir, local.args, detected);
  const gameVersion = detected?.gameVersion ?? (await modTarget(serverDir).catch(() => null))?.gameVersion ?? null;
  const known = isGameVersion(gameVersion) ? gameVersion : null;
  const saved = local.executable ? await deps.probe(local.executable).catch(() => null) : null;
  let java = saved && !saved.is32Bit && (!known || saved.major >= requiredJavaMajor(known)) ? saved : null;
  if (!java && known) java = await deps.javaForRelease(known, deps.runtimeRoot);
  if (!java) {
    const found = await deps.discover(deps.runtimeRoot);
    if (found.length !== 1) throw new Error('Seed Hosting can’t tell which Minecraft version this world runs, so it can’t pick a Java for it. Choose one in this server’s settings, then press Start again.');
    java = found[0]!;
  }
  if (!args.some(arg => /^-Xmx\d+[MG]$/i.test(arg))) {
    const memory = defaultServerMemoryMiB(detected ?? { loader: 'vanilla', mods: 0 }, deps.systemMemoryMiB ?? 0);
    args = ['-Xms512M', `-Xmx${memory}M`, ...args.filter(arg => !/^-Xms/i.test(arg))];
  }
  return { ...local, executable: java.executable, args };
}
