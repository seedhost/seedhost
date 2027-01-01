import { lstat, readdir } from 'node:fs/promises';
import { availableParallelism, freemem } from 'node:os';
import path from 'node:path';
import type { SeedHostApplication } from './application.js';
import { isOrdinaryFolder } from './atomic-fs.js';
import { diagnoseConsoleLines, listCrashReports, type CrashDiagnosis } from './crash-reports.js';
import { latestEngineerLog, redactEngineerText } from './engineer-privacy.js';
import { checkMods, readServerMods, type ModPlatform } from './mod-preflight.js';
import { planMemory, planProperties, type OptimizeHardware } from './server-optimize.js';
import type { ServerPropertyPatch } from './server-properties.js';

type State = Awaited<ReturnType<SeedHostApplication['getState']>>;
type World = NonNullable<State['server']>;

// The tracker's default for a running process is healthy even before its first reply. The
// Engineer must distinguish silence, a previous sample and a measurement from this run.
function tickEvidence(server: World, now: number) {
  const quiet = (status: string) => ({ status, tps1m: null, mspt: null, overloadCount5m: 0 });
  if (server.state !== 'running') return quiet('offline');
  const t = server.tickHealth;
  const recent = (at: number | null, ms: number) => at !== null && at <= now && now - at <= ms;
  if (t && recent(t.sampledAt, 120_000) && (t.tps1m !== null || t.mspt !== null)) {
    const { status, tps1m, tps5m, tps15m, mspt, overloadCount5m, lastOverloadMs } = t;
    return { status, tps1m, tps5m, tps15m, mspt, overloadCount5m, lastOverloadMs, ageSeconds: Math.floor((now - t.sampledAt!) / 1000) };
  }
  if (t && recent(t.lastOverloadAt, 60_000)) {
    // Do not attribute a stale TPS value to a new overload warning.
    const severe = t.overloadCount5m >= 4 || (t.lastOverloadMs ?? 0) >= 5000;
    return { ...quiet(severe ? 'overloaded' : 'lagging'), overloadCount5m: t.overloadCount5m, lastOverloadMs: t.lastOverloadMs };
  }
  return quiet(t?.sampledAt == null ? 'unknown' : 'stale');
}

async function inventory(dir: string) {
  if (!await isOrdinaryFolder(dir)) throw new Error('Cannot verify mod folder');
  const names = (await readdir(dir)).filter(n => /\.jar$/i.test(n)).sort();
  if (names.length > 1024) throw new Error('Mod folder too large');
  const versions: string[] = [];
  for (const name of names) {
    const st = await lstat(path.join(dir, name), { bigint: true });
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n) throw new Error('Cannot verify mod');
    versions.push(`${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`);
  }
  return { count: names.length, version: JSON.stringify([names, versions]) };
}

function isModLoader(name: string | null): name is ModPlatform {
  return name === 'fabric' || name === 'quilt' || name === 'forge' || name === 'neoforge';
}

async function preflight(server: World, loader: string | null, gameVersion: string | null) {
  if (server.modsError || server.modInstallError || !loader) return { status: 'unavailable' };
  if (!isModLoader(loader)) return { status: 'not-applicable' };
  const dir = path.join(server.serverDir, 'mods');
  try {
    const before = await inventory(dir);
    const metadata = await readServerMods(dir);
    if ((await inventory(dir)).version !== before.version) return { status: 'changed' };
    const unread = before.count - metadata.length;
    // Unknown Java/loader versions are not conflicts. No network lookup or installer run here.
    const found = checkMods({ platform: loader, gameVersion, javaMajor: null, loaderVersion: null }, metadata);
    const issues = [];
    for (const { kind, message } of found.slice(0, 6)) {
      const row = { kind, message: redactEngineerText(message).slice(0, 240) };
      if (Buffer.byteLength(JSON.stringify([...issues, row])) > 2500) break;
      issues.push(row);
    }
    return { status: unread ? 'partial' : 'checked', scanned: metadata.length, unread, totalIssues: found.length, issues };
  } catch { return { status: 'unavailable' }; }
}

export function rustEvidence(server: World) {
  const r = server.rust;
  const cfg = r?.config;
  return {
    runtimeInstalled: r?.runtimeInstalled ?? null, oxideInstalled: r ? Boolean(r.oxide) : null,
    pluginCount: r?.pluginCount ?? null, rconConnected: r?.rconConnected ?? null,
    modFramework: cfg?.modFramework, worldSize: cfg?.worldSize, maxPlayers: cfg?.maxPlayers,
    tickrate: cfg?.tickrate, saveInterval: cfg?.saveInterval, pve: cfg?.pve,
  };
}

export function crashEvidence(diagnosis: CrashDiagnosis) {
  return { category: diagnosis.category,
    headline: diagnosis.category === 'unknown' ? 'Unclassified error' : redactEngineerText(diagnosis.headline).slice(0, 180) };
}

async function recentCrash(server: World, lines: readonly string[]) {
  if (server.lastCrash) return { source: 'last crash', at: server.lastCrash.at, ...crashEvidence(server.lastCrash) };
  const fromConsole = diagnoseConsoleLines(lines);
  if (fromConsole) return { source: 'console', ...crashEvidence(fromConsole) };
  const tail = await latestEngineerLog(server.serverDir, 120).catch(() => '');
  const fromLog = diagnoseConsoleLines(tail.split('\n'));
  if (fromLog) return { source: 'latest.log', ...crashEvidence(fromLog) };
  const now = Date.now();
  const [report] = await listCrashReports(server.serverDir, { since: now - 7 * 86_400_000, until: now }).catch(() => []);
  return report ? { source: 'saved report', at: report.timestampMs, ...crashEvidence(report) } : null;
}

export function verifiedLocal({ deviceId, server }: State): boolean {
  return !!deviceId && server?.ownership?.state === 'owned' && server.ownership.owner === deviceId && !server.ownershipError
    && (!server.ownership.snapshotId || server.ownership.snapshotId === server.snapshotId);
}

/** Local evidence, not authorization to change anything. Never claim a parked group copy is live. */
export async function serverHealth(state: State, properties: ServerPropertyPatch | null, currentHeapMiB: number | null) {
  const s = state.server;
  if (!s || !verifiedLocal(state)) {
    return { status: 'not-local', note: 'Verify ownership on the hosting PC before diagnosing this copy.' };
  }
  if (s.game === 'rust') return { game: 'rust' as const, state: s.state, rust: rustEvidence(s) };
  const loader = s.kind?.loader ?? s.modTarget?.loader ?? null;
  const gameVersion = s.kind?.gameVersion ?? s.modTarget?.gameVersion ?? null;
  const ticks = tickEvidence(s, Date.now());
  const hw: OptimizeHardware = { totalMiB: state.system?.totalMemoryMiB ?? null, freeMiB: Math.floor(freemem() / 1048576),
    logicalCores: availableParallelism(), disk: 'unknown', javaMajor: null };
  const jars = s.mods?.server ?? [];
  const heap = s.modsError || s.modInstallError ? null : planMemory(hw, {
    loader, modCount: jars.length, modBytes: jars.reduce((sum, m) => sum + m.size, 0), currentHeapMiB,
    maxPlayers: Number(properties?.['max-players']) || null, viewDistance: Number(properties?.['view-distance']) || null,
  });
  const loaded = ticks.status === 'overloaded' || ticks.status === 'lagging';
  const distanceOptions = loaded && properties ? planProperties(hw, properties, loader)
    .filter(c => (c.key === 'view-distance' || c.key === 'simulation-distance') && properties[c.key] !== undefined)
    .map(({ key, from, to, notice }) => ({ key, from, to, notice })) : [];
  const crash = await recentCrash(s, state.logs ?? []);
  const mods = await preflight(s, loader, gameVersion);
  return { game: 'minecraft' as const, state: s.state, loader, gameVersion, ticks, crash, mods, heap, distanceOptions };
}
