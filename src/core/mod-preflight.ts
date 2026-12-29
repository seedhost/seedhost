import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  bufferSource, centralDirectory, compareFabricVersions, entryData, fabricVersionSatisfies, joinNames, parseModJson, withFileSource,
  type ZipEntryRef, type ZipSource,
} from './fabric-loader.js';

/**
 * What the jars in a server's mods folder declare (fabric.mod.json, quilt.mod.json, META-INF/mods.toml,
 * META-INF/neoforge.mods.toml, nested jar-in-jar), and the problems that would stop that server from starting:
 * the wrong Minecraft / loader / Java version, missing or too-old required mods, mods that break each other,
 * players'-game-only mods, mods for another loader, and two copies of one mod. Read-only. Anything that can't be
 * read is left to the loader to judge: a guess here must never stop a working server.
 */

export type ModPlatform = 'fabric' | 'quilt' | 'forge' | 'neoforge';
export type RangeStyle = 'fabric' | 'maven';
export interface ModDependency { id: string; ranges: string[]; style: RangeStyle; /** Forge/NeoForge: only a server needs it. */ serverOnly?: true }
export interface PlatformModMeta {
  id: string;
  name: string;
  version: string;
  environment: 'client' | 'server' | '*';
  depends: ModDependency[];
  breaks: ModDependency[];
  /** Ids this jar makes available: itself, `provides`, and every nested module (with versions). */
  provides: Array<{ id: string; version: string }>;
  /** Nested players'-game-only modules: switched off on a server, yet they still satisfy a Fabric dependency. */
  clientModules?: string[];
}
export interface ModInfo extends PlatformModMeta {
  file: string;
  platforms: ModPlatform[];
  /** Per-platform metadata for universal jars that carry multiple descriptors (e.g. fabric.mod.json + mods.toml). */
  perPlatform?: Partial<Record<ModPlatform, PlatformModMeta>>;
}

export interface PreflightContext {
  client?: boolean;
  platform: ModPlatform;
  gameVersion: string | null;
  loaderVersion: string | null;
  javaMajor: number | null;
  /** Jars this change just added: one made for another Minecraft version is refused, never quietly dropped as a second copy. */
  added?: ReadonlySet<string>;
}

export type IssueKind = 'wrong-loader' | 'duplicate' | 'client-only' | 'loader' | 'minecraft' | 'java' | 'missing' | 'dependency-version' | 'breaks';
export interface PreflightIssue {
  /** Failed to fetch or write a dependency; trying another version would mask this. */
  installFailed?: boolean;
  kind: IssueKind;
  /** A second copy that goes because it is made for another Minecraft version, not because it is older. */
  misfit?: boolean;
  /** The jar the problem is about (the one to remove or replace). */
  file: string;
  modName: string;
  /** Plain sentence, e.g. "Clumps 26.4.1 needs Minecraft 26.5; this server runs 26.4". */
  message: string;
  /** SeedHost can repair it by itself (update the loader, move, remove the older copy, install from Modrinth). */
  fixable: boolean;
  /** missing / dependency-version / loader: the id and ranges needed. */
  dependency?: ModDependency;
  /** duplicate: the older copy that can go. */
  olderFile?: string;
  /** A fix that failed for a passing reason (no internet): it is tried again at Start, so a change isn't refused. */
  retryAtStart?: boolean;
}

const MAX_JARS = 1024;
const MAX_TEXT = 1024 * 1024;
const MAX_NESTED = 32 * 1024 * 1024;

const LOADER_IDS: Record<ModPlatform, string[]> = {
  fabric: ['fabricloader'],
  quilt: ['quilt_loader', 'fabricloader'],
  forge: ['forge'],
  neoforge: ['neoforge'],
};
/** Ids the platform itself provides (never "missing"). */
const BUILTIN: Record<ModPlatform, string[]> = {
  fabric: ['minecraft', 'java', 'fabricloader', 'mixinextras'],
  quilt: ['minecraft', 'java', 'quilt_loader', 'fabricloader', 'mixinextras', 'quilt_base'],
  forge: ['minecraft', 'forge', 'fml', 'javafml', 'lowcodefml', 'mcp', 'java'],
  neoforge: ['minecraft', 'neoforge', 'fml', 'javafml', 'lowcodefml', 'java', 'mcp'],
};
const PLATFORM_NAME: Record<ModPlatform, string> = { fabric: 'Fabric', quilt: 'Quilt', forge: 'Forge', neoforge: 'NeoForge' };
const LOADER_NAME: Record<ModPlatform, string> = { fabric: 'Fabric Loader', quilt: 'Quilt Loader', forge: 'Forge', neoforge: 'NeoForge' };

// ---------------------------------------------------------------- metadata readers

async function text(source: ZipSource, entries: Map<string, ZipEntryRef>, name: string): Promise<string | null> {
  const entry = entries.get(name);
  if (!entry) return null;
  try { return (await entryData(source, entry, MAX_TEXT)).toString('utf8').replace(/^\uFEFF/, ''); } catch { return null; }
}
const json = (value: string | null): Record<string, unknown> | null => {
  if (value === null) return null;
  try { const parsed = parseModJson(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null; } catch { return null; }
};
const obj = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const str = (value: unknown, max = 128) => typeof value === 'string' ? value.slice(0, max) : '';
const fabricRanges = (value: unknown): string[] => typeof value === 'string' ? [value] : Array.isArray(value) && value.every((item) => typeof item === 'string') ? [(value as string[]).join(' || ')] : [];

function fabricDeps(record: unknown): ModDependency[] {
  return Object.entries(obj(record)).flatMap(([id, value]) => {
    const ranges = fabricRanges(value);
    return ranges.length && /^[a-z0-9_.-]{1,64}$/i.test(id) ? [{ id, ranges, style: 'fabric' as const }] : [];
  });
}

/**
 * quilt.mod.json dependencies (https://github.com/QuiltMC/rfcs, 0002). Left to Quilt itself, because they may not
 * count here: optional ones, those only players' games have, "any of these" lists, and those with an `unless`.
 */
function quiltDeps(list: unknown, client = false): ModDependency[] {
  if (!Array.isArray(list)) return [];
  const out: ModDependency[] = [];
  for (const item of list) {
    if (typeof item === 'string') { out.push({ id: item.replace(/^[^:]+:/, ''), ranges: ['*'], style: 'fabric' }); continue; }
    const entry = obj(item);
    if (entry.optional === true || entry.unless !== undefined || (client ? ['server','dedicated_server'].includes(String(entry.environment)) : entry.environment === 'client') || typeof entry.id !== 'string') continue;
    const versions = entry.versions;
    // A bare "1.2.0" means any 1.x from there on, unlike in Fabric.
    const range = (value: string) => /^\d/.test(value.trim()) && !/[x*]/i.test(value.split(/[-+]/)[0]!) ? '^' + value.trim() : value;
    const ranges = typeof versions === 'string' ? [range(versions)] : Array.isArray(versions) && versions.every((v) => typeof v === 'string') ? [(versions as string[]).map(range).join(' || ')] : ['*'];
    out.push({ id: entry.id.replace(/^[^:]+:/, ''), ranges, style: 'fabric' });
  }
  return out;
}

/** A small TOML reader for mods.toml: top-level keys, [[mods]] and [[dependencies.<id>]] tables. */
export function parseModsToml(source: string): { mods: Array<Record<string, string | boolean>>; dependencies: Record<string, Array<Record<string, string | boolean>>> } {
  const mods: Array<Record<string, string | boolean>> = [];
  const dependencies: Record<string, Array<Record<string, string | boolean>>> = {};
  let current: Record<string, string | boolean> | null = null;
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/^\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const table = /^\[\[\s*([A-Za-z0-9_."-]+)\s*\]\]/.exec(line);
    if (table) {
      const name = table[1]!.replaceAll('"', '');
      current = {};
      if (name === 'mods') mods.push(current);
      else if (name.startsWith('dependencies.')) (dependencies[name.slice('dependencies.'.length)] ??= []).push(current);
      else current = null;
      continue;
    }
    if (/^\[/.test(line)) { current = null; continue; }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!kv || !current) continue;
    let value = kv[2]!.trim();
    if (value.startsWith("'''") || value.startsWith('"""')) { // multi-line strings (descriptions): skip to the end
      const quote = value.slice(0, 3);
      if (!value.slice(3).includes(quote)) while (i + 1 < lines.length && !lines[++i]!.includes(quote)) { /* skip */ }
      continue;
    }
    const quoted = /^"((?:[^"\\]|\\.)*)"|^'([^']*)'/.exec(value);
    if (quoted) current[kv[1]!] = quoted[1] ?? quoted[2] ?? '';
    else if (/^(true|false)\b/.test(value)) current[kv[1]!] = value.startsWith('true');
  }
  return { mods, dependencies };
}

interface PartialJar {
  platforms: ModPlatform[];
  perPlatform: Partial<Record<ModPlatform, PlatformModMeta>>;
  id: string; name: string; version: string; environment: ModInfo['environment'];
  depends: ModDependency[]; breaks: ModDependency[]; provides: Array<{ id: string; version: string }>; clientModules?: string[];
}

async function readJar(source: ZipSource, depth: number, budget: { nested: number; client?: boolean }): Promise<PartialJar | null> {
  const entries = await centralDirectory(source);
  const platforms: ModPlatform[] = [];
  const perPlatform: Partial<Record<ModPlatform, PlatformModMeta>> = {};
  const nestedByPlatform: Partial<Record<ModPlatform, string[]>> = {};

  const fabric = json(await text(source, entries, 'fabric.mod.json'));
  if (fabric && fabric.schemaVersion === 1 && typeof fabric.id === 'string') {
    platforms.push('fabric');
    const version = str(fabric.version, 64);
    const environment = fabric.environment === 'client' ? 'client' : fabric.environment === 'server' ? 'server' : '*';
    const provides: Array<{ id: string; version: string }> = [{ id: fabric.id, version }];
    if (Array.isArray(fabric.provides)) for (const id of fabric.provides) if (typeof id === 'string') provides.push({ id, version });
    perPlatform.fabric = { id: fabric.id, name: str(fabric.name, 64) || fabric.id, version, environment, depends: fabricDeps(fabric.depends), breaks: [...fabricDeps(fabric.breaks), ...(budget.client ? fabricDeps(fabric.conflicts) : [])], provides };
    const nested: string[] = [];
    if (Array.isArray(fabric.jars)) for (const jar of fabric.jars) { const file = obj(jar).file; if (typeof file === 'string') nested.push(file); }
    if (nested.length) nestedByPlatform.fabric = nested;
  }
  const quilt = json(await text(source, entries, 'quilt.mod.json'));
  const quiltLoader = quilt ? obj(quilt.quilt_loader) : null;
  if (quiltLoader && typeof quiltLoader.id === 'string') {
    platforms.push('quilt');
    const version = str(quiltLoader.version, 64);
    const environment = obj(quilt!.minecraft).environment === 'client' ? 'client' : obj(quilt!.minecraft).environment === 'dedicated_server' ? 'server' : '*';
    const provides = [{ id: quiltLoader.id, version }];
    if (Array.isArray(quiltLoader.provides)) for (const item of quiltLoader.provides) {
      const id = typeof item === 'string' ? item : obj(item).id;
      if (typeof id === 'string') provides.push({ id: id.replace(/^[^:]+:/, ''), version: str(obj(item).version, 64) || version });
    }
    perPlatform.quilt = {
      id: quiltLoader.id, name: str(obj(quiltLoader.metadata).name, 64) || quiltLoader.id, version, environment,
      depends: quiltDeps(quiltLoader.depends, budget.client), breaks: quiltDeps(quiltLoader.breaks, budget.client), provides,
    };
    const nested: string[] = [];
    if (Array.isArray(quiltLoader.jars)) for (const file of quiltLoader.jars) if (typeof file === 'string') nested.push(file);
    if (nested.length) nestedByPlatform.quilt = nested;
  }
  const jarjarMeta = json(await text(source, entries, 'META-INF/jarjar/metadata.json'));
  const jarjarFiles: string[] = [];
  if (jarjarMeta && Array.isArray(jarjarMeta.jars)) for (const jar of jarjarMeta.jars) { const file = obj(jar).path; if (typeof file === 'string') jarjarFiles.push(file); }
  for (const [file, platform] of [['META-INF/neoforge.mods.toml', 'neoforge'], ['META-INF/mods.toml', 'forge']] as const) {
    const toml = await text(source, entries, file);
    if (toml === null) continue;
    const parsed = parseModsToml(toml);
    const validMods = parsed.mods.filter((mod): mod is Record<string, string | boolean> & { modId: string } => typeof mod.modId === 'string' && Boolean(mod.modId));
    const first = validMods[0];
    if (!first) continue;
    platforms.push(platform);
    let manifestVersion: string | undefined;
    const resolveVersion = async (rawVersion: unknown): Promise<string> => {
      let version = typeof rawVersion === 'string' ? rawVersion : '';
      if (version.includes('${')) {
        if (manifestVersion === undefined) {
          const manifest = await text(source, entries, 'META-INF/MANIFEST.MF');
          manifestVersion = /^Implementation-Version:\s*(\S+)/m.exec(manifest ?? '')?.[1] ?? '';
        }
        version = manifestVersion;
      }
      return version.slice(0, 64);
    };
    const provides: Array<{ id: string; version: string }> = [];
    const depends: ModDependency[] = [];
    const breaks: ModDependency[] = [];
    let primaryVersion = '';
    for (const mod of validMods) {
      const modVersion = await resolveVersion(mod.version);
      if (mod === first) primaryVersion = modVersion;
      provides.push({ id: mod.modId, version: modVersion });
      for (const dep of parsed.dependencies[mod.modId] ?? []) {
        if (typeof dep.modId !== 'string') continue;
        const required = dep.mandatory === true || dep.type === 'required' || (dep.mandatory === undefined && dep.type === undefined);
        const side = typeof dep.side === 'string' ? dep.side.toUpperCase() : 'BOTH';
        if (side === (budget.client ? 'SERVER' : 'CLIENT')) continue;
        const entry = { id: dep.modId, ranges: [typeof dep.versionRange === 'string' && dep.versionRange ? dep.versionRange : '*'], style: 'maven' as const, ...(side === 'SERVER' ? { serverOnly: true as const } : {}) };
        if (dep.type === 'incompatible') breaks.push(entry);
        else if (required) depends.push(entry);
      }
    }
    perPlatform[platform] = {
      id: first.modId, name: (typeof first.displayName === 'string' ? first.displayName : first.modId).slice(0, 64),
      version: primaryVersion, environment: '*', depends, breaks, provides,
    };
    if (jarjarFiles.length) nestedByPlatform[platform] = [...jarjarFiles];
  }
  if (!platforms.length) {
    // Some jars only carry their real mod inside: Sinytra Connector (a launcher service whose manifest names it) and
    // library jars such as Kotlin for Forge (jar-in-jar).
    const manifest = (await text(source, entries, 'META-INF/MANIFEST.MF'))?.replace(/\r?\n /g, '') ?? '';
    const named = /^Embedded-Dependencies-Mod:[ \t]*(\S+)/m.exec(manifest)?.[1];
    let merged: PartialJar | null = null;
    for (const file of named ? [named] : /^FMLModType:/m.test(manifest) ? jarjarFiles : []) {
      const entry = entries.get(file);
      if (!entry || depth >= 3 || budget.nested-- <= 0) continue;
      const inner = await entryData(source, entry, MAX_NESTED).then((data) => readJar(bufferSource(data), depth + 1, budget)).catch(() => null);
      if (!inner) continue;
      if (!merged) { merged = inner; continue; }
      for (const platform of inner.platforms) {
        const into = merged.perPlatform[platform], from = inner.perPlatform[platform]!;
        if (!into) { merged.platforms.push(platform); merged.perPlatform[platform] = from; continue; }
        into.provides.push(...from.provides); into.depends.push(...from.depends); into.breaks.push(...from.breaks);
      }
    }
    return merged;
  }
  if (depth < 3) {
    const cache = new Map<string, PartialJar | null>();
    for (const platform of platforms) {
      const outer = perPlatform[platform]!;
      for (const file of nestedByPlatform[platform] ?? []) {
        if (!cache.has(file)) {
          if (budget.nested-- <= 0) break;
          const entry = entries.get(file);
          if (!entry) { cache.set(file, null); continue; }
          try { cache.set(file, await readJar(bufferSource(await entryData(source, entry, MAX_NESTED)), depth + 1, budget)); }
          catch { cache.set(file, null); }
        }
        const inner = cache.get(file);
        if (!inner) continue;
        const innerMeta = inner.perPlatform[platform] ?? (platform === 'quilt' ? inner.perPlatform.fabric : undefined) ?? inner.perPlatform[inner.platforms[0]!];
        if (!innerMeta) continue;
        // Dedicated servers disable nested client-only modules before dependency resolution (Fabric: SERVER environment disabled).
        if (budget.client && innerMeta.environment === 'server') continue;
        if (!budget.client && innerMeta.environment === 'client' && outer.environment !== 'client') { (outer.clientModules ??= []).push(...innerMeta.provides.map((entry) => entry.id)); continue; }
        if (innerMeta.clientModules) (outer.clientModules ??= []).push(...innerMeta.clientModules);
        outer.provides.push(...innerMeta.provides);
        outer.depends.push(...innerMeta.depends);
        outer.breaks.push(...innerMeta.breaks);
      }
    }
  }
  const primary = perPlatform[platforms[0]!]!;
  return { platforms, perPlatform, ...primary };
}

/** What one jar declares for a loader, or null when it can't be read or isn't made for that loader. */
export async function readModJar(file: string, platform: ModPlatform): Promise<PlatformModMeta | null> {
  const info = await withFileSource(file, (source) => readJar(source, 0, { nested: 512 })).catch(() => null);
  return info?.perPlatform[platform] ?? (platform === 'quilt' ? info?.perPlatform.fabric : undefined) ?? null;
}

/** Every jar in the server's mods folder that carries mod metadata. */
export async function readServerMods(modsDir: string): Promise<ModInfo[]> {
  const dir = await lstat(modsDir).catch(() => null);
  if (!dir?.isDirectory() || dir.isSymbolicLink()) return [];
  const names = (await readdir(modsDir)).filter((name) => /\.jar$/i.test(name)).sort().slice(0, MAX_JARS);
  const out: ModInfo[] = [];
  for (const file of names) {
    try {
      const st = await lstat(path.join(modsDir, file));
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const info = await withFileSource(path.join(modsDir, file), (source) => readJar(source, 0, { nested: 512 }));
      if (info) out.push({ file, ...info });
    } catch { /* not a readable jar */ }
  }
  return out;
}

// ---------------------------------------------------------------- version ranges

/** Maven ranges as used by mods.toml: "[1.21,1.22)", "[47,)", "(,2.0]", "1.20.1" (soft = any), "*". */
export function mavenRangeSatisfies(version: string | null, range: string): boolean | null {
  if (version === null || !version) return null;
  const spec = range.trim();
  if (!spec || spec === '*') return true;
  if (!/[[(]/.test(spec)) return true; // a bare version is only a recommendation in Maven
  const intervals = spec.match(/[[(][^\])]*[\])]/g);
  if (!intervals) return null;
  let anyKnown = false;
  for (const interval of intervals) {
    const lowerInclusive = interval.startsWith('['), upperInclusive = interval.endsWith(']');
    const body = interval.slice(1, -1);
    const parts = body.split(',');
    if (parts.length > 2) return null;
    const lower = parts[0]!.trim(), upper = (parts.length === 2 ? parts[1]! : parts[0]!).trim();
    let ok = true;
    if (lower) { const c = compareMaven(version, lower); if (c === null) return null; ok &&= lowerInclusive ? c >= 0 : c > 0; }
    if (upper) { const c = compareMaven(version, upper); if (c === null) return null; ok &&= upperInclusive ? c <= 0 : c < 0; }
    anyKnown = true;
    if (ok) return true;
  }
  return anyKnown ? false : null;
}
/** Maven's ComparableVersion, which Forge and NeoForge use: "-" and a digit/letter change open a nested list. */
type MavenItem = number | string | MavenItem[];
const MAVEN_QUALIFIERS = ['alpha', 'beta', 'milestone', 'rc', 'snapshot', '', 'sp'];
const MAVEN_ALIASES: Record<string, string> = { ga: '', final: '', release: '', cr: 'rc' };
function parseMaven(version: string): MavenItem[] {
  const root: MavenItem[] = [], lists = [root];
  let list = root;
  const nest = () => { const inner: MavenItem[] = []; list.push(inner); list = inner; lists.push(inner); };
  for (const [index, group] of version.split('+')[0]!.toLowerCase().split('-').entries()) {
    if (index) nest();
    for (const part of group.split('.')) {
      const runs = part.match(/\d+|\D+/g) ?? ['0'];
      runs.forEach((run, at) => {
        if (at) nest();
        if (/^\d/.test(run)) { list.push(Number(run)); return; }
        const short = at + 1 < runs.length ? ({ a: 'alpha', b: 'beta', m: 'milestone' } as Record<string, string>)[run] : undefined;
        list.push(short ?? MAVEN_ALIASES[run] ?? run);
      });
    }
  }
  // Trailing zeros and empty parts mean nothing: 1.0 = 1.0.0 = 1.
  for (const items of lists.reverse()) {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]!;
      if (item === 0 || item === '' || (Array.isArray(item) && !item.length)) items.splice(i, 1);
      else if (!Array.isArray(item)) break;
    }
  }
  return root;
}
function compareMavenItems(a: MavenItem | undefined, b: MavenItem | undefined): number {
  if (a === undefined) return b === undefined ? 0 : -compareMavenItems(b, undefined);
  if (typeof a === 'number') return typeof b === 'number' ? Math.sign(a - b) : b === undefined ? Math.sign(a) : 1;
  if (typeof a === 'string') {
    if (b !== undefined && typeof b !== 'string') return -1;
    const rank = (qualifier: string) => { const known = MAVEN_QUALIFIERS.indexOf(qualifier); return known < 0 ? MAVEN_QUALIFIERS.length : known; };
    const other = b ?? '';
    return Math.sign(rank(a) - rank(other)) || (a < other ? -1 : a > other ? 1 : 0);
  }
  if (typeof b === 'number') return -1;
  if (typeof b === 'string') return 1;
  for (let i = 0; i < Math.max(a.length, b?.length ?? 0); i++) { const order = compareMavenItems(a[i], b?.[i]); if (order) return order; }
  return 0;
}
function compareMaven(a: string, b: string): number | null {
  return /[a-z0-9]/i.test(a) && /[a-z0-9]/i.test(b) ? compareMavenItems(parseMaven(a), parseMaven(b)) : null;
}

export function rangeSatisfies(version: string | null, dep: ModDependency): boolean | null {
  let unknown = false;
  for (const range of dep.ranges) {
    const result = dep.style === 'maven' ? mavenRangeSatisfies(version, range) : fabricVersionSatisfies(version, range);
    if (result === false) return false;
    if (result === null) unknown = true;
  }
  return unknown ? null : true;
}

/** "26.5", "0.20.1 or later", "1.21 up to 1.22" — the version a range asks for, in words. */
export function describeRange(dep: ModDependency): string {
  const range = dep.ranges[0]?.trim() ?? '';
  if (dep.style === 'maven') {
    const m = /^\[([^,\]]+),\s*\)$/.exec(range);
    if (m) return `${m[1]} or later`;
    const span = /^\[([^,\]]+),\s*([^)\]]+)\)$/.exec(range);
    if (span) return `${span[1]} up to ${span[2]}`;
    const exact = /^\[([^,\]]+)\]$/.exec(range);
    if (exact) return exact[1]!;
    return range;
  }
  const atLeast = /^>=\s*(\S+)$/.exec(range);
  if (atLeast) return `${atLeast[1]} or later`;
  const caret = /^\^\s*(\S+)$/.exec(range);
  if (caret) return `${caret[1]} or later`;
  const tilde = /^~\s*(\S+?)-?$/.exec(range);
  if (tilde) return tilde[1]!;
  const below = /^<\s*(\S+)$/.exec(range);
  if (below) return `older than ${below[1]}`;
  return range.replace(/^=\s*/, '').replace(/-$/, '');
}

const label = (mod: { name: string; version: string }) => mod.version ? `${mod.name} ${mod.version}` : mod.name;
const javaVersion = (major: number) => String(major);

// ---------------------------------------------------------------- checks

/**
 * Problems that would stop the server from starting, most basic first. Only certain problems are reported: an
 * unreadable range or version never produces an issue.
 */
export function checkMods(context: PreflightContext, mods: readonly ModInfo[]): PreflightIssue[] {
  const issues: PreflightIssue[] = [];
  const hasConnector = mods.some((other) => other.provides.some((p) => p.id === 'connectormod' || p.id === 'connector'));
  // Connector supplies Fabric Loader and its API under other names and checks these mods' needs itself.
  const viaConnector = (mod: ModInfo | null): ModInfo | null => mod && (context.platform === 'forge' || context.platform === 'neoforge') ? { ...mod, depends: [], breaks: [] } : null;
  const viewForPlatform = (mod: ModInfo): ModInfo | null => {
    const pick = (platform: ModPlatform): ModInfo | null => {
      if (!mod.platforms.includes(platform)) return null;
      const slice = mod.perPlatform?.[platform];
      return slice ? { ...mod, ...slice } : mod;
    };
    return pick(context.platform)
      ?? (context.platform === 'quilt' ? pick('fabric') : null)
      ?? (context.platform === 'neoforge' && Boolean(context.gameVersion && compareFabricVersions(context.gameVersion, '1.20.5') < 0) ? pick('forge') : null)
      ?? (hasConnector ? viaConnector(pick('fabric')) : null);
  };
  const loadable: ModInfo[] = [];
  for (const mod of mods) {
    const view = viewForPlatform(mod);
    if (view) { loadable.push(view); continue; }
    const kind = PLATFORM_NAME[mod.platforms[0]!];
    issues.push({ kind: 'wrong-loader', file: mod.file, modName: mod.name, fixable: false,
      message: `${label(mod)} is a ${kind} mod; this server runs ${PLATFORM_NAME[context.platform]}` });
  }
  // Two copies of one mod: the older one can go, but one made for another Minecraft version goes first.
  const byId = new Map<string, ModInfo[]>();
  for (const mod of loadable) byId.set(mod.id, [...(byId.get(mod.id) ?? []), mod]);
  const dropped = new Set<string>();
  for (const copies of byId.values()) {
    if (copies.length < 2) continue;
    const fits = (mod: ModInfo) => Number(Boolean(context.added?.has(mod.file)) || !mod.depends.some((dep) => dep.id === 'minecraft' && rangeSatisfies(context.gameVersion, dep) === false));
    const sorted = [...copies].sort((a, b) => fits(b) - fits(a) || compareFabricVersions(b.version || '0', a.version || '0'));
    for (const older of sorted.slice(1)) {
      dropped.add(older.file);
      issues.push({ kind: 'duplicate', file: older.file, olderFile: older.file, modName: older.name, fixable: true, ...(fits(older) ? {} : { misfit: true }),
        message: `There are two copies of ${older.name} (${older.version || older.file} and ${sorted[0]!.version || sorted[0]!.file})` });
    }
  }
  const active = loadable.filter((mod) => !dropped.has(mod.file));
  // Players'-game-only mods can't run on a server: they belong in the players' mods.
  // Fabric switches them off by itself, and accepts them as another mod's dependency: such a mod has to stay.
  const clientOnly = new Set<string>();
  const switchedOff = new Set<string>();
  const switchesOff = context.platform === 'fabric' || context.platform === 'quilt';
  const needed = new Set(active.flatMap((mod) => mod.environment === 'client' ? [] : mod.depends.map((dep) => dep.id)));
  for (const mod of active) {
    if (switchesOff) for (const id of mod.clientModules ?? []) switchedOff.add(id);
    if (context.client || mod.environment !== 'client') continue;
    clientOnly.add(mod.file);
    if (switchesOff && mod.provides.some((entry) => needed.has(entry.id))) { for (const entry of mod.provides) switchedOff.add(entry.id); continue; }
    issues.push({ kind: 'client-only', file: mod.file, modName: mod.name, fixable: true, message: `${mod.name} only runs in the players' game, not on a server` });
  }
  const running = active.filter((mod) => !clientOnly.has(mod.file));
  // Every copy counts, newest first: mods bundle different versions of one library and the loader picks one that fits.
  const provided = new Map<string, string[]>();
  for (const mod of running) {
    for (const entry of mod.provides) {
      provided.set(entry.id, [...(provided.get(entry.id) ?? []), entry.version]);
    }
  }
  for (const versions of provided.values()) versions.sort((a, b) => compareFabricVersions(b || '0', a || '0'));
  const builtins = new Set(BUILTIN[context.platform]);
  const loaderIds = new Set(LOADER_IDS[context.platform]);
  for (const mod of running) {
    const seen = new Set<string>();
    for (const dep of mod.depends) {
      const key = `${dep.id}|${dep.ranges.join('|')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (dep.id === 'minecraft') {
        if (rangeSatisfies(context.gameVersion, dep) === false) issues.push({ kind: 'minecraft', file: mod.file, modName: mod.name, fixable: false, dependency: dep,
          message: `${label(mod)} needs Minecraft ${describeRange(dep)}; this server runs ${context.gameVersion}` });
        continue;
      }
      if (dep.id === 'java') {
        if (context.javaMajor !== null && rangeSatisfies(javaVersion(context.javaMajor), dep) === false) issues.push({ kind: 'java', file: mod.file, modName: mod.name, fixable: false, dependency: dep,
          message: `${label(mod)} needs Java ${describeRange(dep)}; this server uses Java ${context.javaMajor}` });
        continue;
      }
      if (loaderIds.has(dep.id)) {
        if (rangeSatisfies(context.loaderVersion, dep) === false) issues.push({ kind: 'loader', file: mod.file, modName: mod.name, dependency: dep,
          fixable: context.platform === 'fabric' && dep.id === 'fabricloader',
          message: `${label(mod)} needs ${LOADER_NAME[context.platform]} ${describeRange(dep)}; this server has ${context.loaderVersion}` });
        continue;
      }
      if (builtins.has(dep.id)) continue;
      if (dep.id === 'fabric' && provided.has('fabric-api')) continue; // the old name of Fabric API
      if (!provided.has(dep.id)) {
        if (switchedOff.has(dep.id)) continue;
        issues.push({ kind: 'missing', file: mod.file, modName: mod.name, dependency: dep, fixable: true,
          message: `${label(mod)} needs ${dep.id}${dep.ranges[0] && dep.ranges[0] !== '*' ? ` ${describeRange(dep)}` : ''}, which isn’t installed` });
        continue;
      }
      if (provided.get(dep.id)!.every((version) => rangeSatisfies(version || null, dep) === false)) {
        const holder = running.find((other) => other.provides.some((p) => p.id === dep.id));
        issues.push({ kind: 'dependency-version', file: mod.file, modName: mod.name, dependency: dep, fixable: false,
          message: `${label(mod)} needs ${holder?.id === dep.id ? holder.name : dep.id} ${describeRange(dep)}; this server has ${provided.get(dep.id)![0]}` });
      }
    }
    for (const dep of mod.breaks) {
      if (builtins.has(dep.id) || !provided.has(dep.id)) continue;
      if (!provided.get(dep.id)!.every((version) => rangeSatisfies(version || null, dep) === true)) continue;
      const other = running.find((candidate) => candidate !== mod && candidate.provides.some((p) => p.id === dep.id));
      if (!other) continue;
      issues.push({ kind: 'breaks', file: mod.file, modName: mod.name, dependency: dep, fixable: false,
        message: `${mod.name} doesn’t work together with ${other.name}` });
    }
  }
  return issues;
}

/** The plain sentence for problems that are left: the first one, plus what to do about it. */
export function describeBlockingIssues(issues: readonly PreflightIssue[]): string {
  const first = issues[0];
  if (!first) return '';
  const more = issues.length > 1 ? ` (and ${issues.length - 1} more problem${issues.length > 2 ? 's' : ''})` : '';
  const action = /Mods tab/.test(first.message)
    ? ''
    : first.kind === 'breaks'
    ? `Remove one of them in the Mods tab`
    : first.kind === 'java'
      ? `Choose a newer Java in Setup guide → Memory → Advanced Java settings, or remove ${first.modName} in the Mods tab`
      : first.kind === 'loader' && !/Fabric Loader/.test(first.message)
        ? `Update the server (Settings → Upgrade) or pick another version of ${first.modName} in the Mods tab`
        : `Pick another version of ${first.modName} in the Mods tab, or remove it`;
  return action ? `${first.message}${more}. ${action}.` : `${first.message}${more}.`;
}

export { joinNames };

/** Inspect the actual client classpath, never execute a downloaded jar. */
export async function clientMetadata(files: readonly { name: string; filePath: string }[], strict = false): Promise<ModInfo[]> {
  const mods: ModInfo[] = [];
  for (const { name, filePath } of files) {
    const st = await lstat(filePath);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error(`Cannot check ${name}. Replace it with a regular mod file.`);
    const info = await withFileSource(filePath, source => readJar(source, 0, { nested: 512, client: true })).catch(() => {
      if (strict) throw new Error(`Could not read ${name}. Replace the damaged mod and try again.`);
      return null;
    });
    if (info) mods.push({ ...info, file: name });
  }
  return mods;
}

export async function clientIssues(files: readonly {name: string; filePath: string}[], platform: ModPlatform, gameVersion: string | null, loaderVersion: string | null, strict = false, deferredLoaders?: ReadonlySet<string>): Promise<string[]> {
  const mods = await clientMetadata(files, strict);
  const active = mods.filter(mod => (mod.perPlatform?.[platform] ?? mod).environment !== 'server');
  const issues = checkMods({ platform, gameVersion, loaderVersion, javaMajor: null, client: true }, active);
  return issues.filter(issue => issue.kind !== 'loader' || !deferredLoaders?.has(issue.file)).map(issue => issue.message.replaceAll('this server', 'your client pack') + '. ' +
    (issue.kind === 'missing' ? 'Add the required mod to the client pack first.' : issue.kind === 'duplicate' ? 'Keep only one copy.' : 'Choose a compatible version or remove the conflicting mod.'));
}
