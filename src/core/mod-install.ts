import { constants, createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, link, lstat, mkdir, mkdtemp, open, readdir, rm, unlink } from 'node:fs/promises';
import { NO_HARD_LINK_CODES } from './atomic-fs.js';
import path from 'node:path';
import { ModrinthClient, assertModTarget, isPluginLoader, isProjectKey, versionCompatible, type ModProject, type ModSide, type ModVersion } from './modrinth.js';
import { addModBatch, isModKind, isModName, modsDirectory, ordinaryDirectory } from './mods.js';
import { adoptInstalledMods, modTarget, readModIndex, sourceMatches, writeModIndex, type IndexedMod, type ModSource } from './mod-index.js';
import { readModJar, readServerMods, type ModPlatform, type PlatformModMeta } from './mod-preflight.js';
import { MOD_INSTALL_FENCE_FILE, assertModInstallComplete, finishModInstall, syncModDirectory, syncOpenFlags } from './mod-transaction.js';
export { assertModInstallComplete } from './mod-transaction.js';

export interface InstallModInput { projectId: string; targets?: ModSide[]; /** Install exactly this version of the project (an update the person was offered). */ versionId?: string;
  /** `targets` are the sides that already have this mod (an update), so Modrinth's side labels don't matter. */ keepSides?: boolean }
export interface InstalledMod { projectId: string; title: string; versionId: string; versionNumber: string; filename: string; targets: ModSide[] }

/** Move a jar out of play without replacing an older disabled build with the same name. */
export async function parkModFile(serverDir: string, kind: ModSide, file: string): Promise<string> {
  const parent = path.join(serverDir, 'mods-turned-off');
  const aside = kind === 'client' ? path.join(parent, 'client') : parent;
  await ordinaryDirectory(parent, true);
  if (aside !== parent) await ordinaryDirectory(aside, true);
  const name = path.basename(file);
  const original = await lstat(file, { bigint: true });
  if (!original.isFile()) throw new Error(`${name} is not an ordinary file`);
  let copied = false;
  const park = async (target: string) => {
    try { await link(file, target); }
    catch (error) {
      if (!NO_HARD_LINK_CODES.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await copyFile(file, target, constants.COPYFILE_EXCL);
      copied = true;
      const handle = await open(target, syncOpenFlags('file'));
      try { await handle.sync(); } finally { await handle.close(); }
    }
  };
  let saved = name;
  try { await park(path.join(aside, saved)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    saved = `${Buffer.byteLength(name) < 220 ? path.parse(name).name : 'mod'}-${randomUUID().slice(0, 8)}.jar`;
    await park(path.join(aside, saved));
  }
  await syncModDirectory(aside);
  // Never unlink a replacement or the only good copy. A non-linking drive needs a byte check.
  const parked = path.join(aside, saved);
  const destination = await lstat(parked, { bigint: true });
  const changed = new Error(`${name} changed while being turned off. Check the files and try again.`);
  if (!destination.isFile() || destination.size !== original.size) throw changed;
  if (copied) {
    const digest = async (name: string) => {
      const hash = createHash('sha512');
      for await (const part of createReadStream(name)) hash.update(part);
      return hash.digest('hex');
    };
    if (await digest(file) !== await digest(parked)) throw changed;
  } else if (destination.dev !== original.dev || destination.ino !== original.ino) throw changed;
  const active = await lstat(file, { bigint: true });
  if (active.dev !== original.dev || active.ino !== original.ino || active.mtimeNs !== original.mtimeNs || active.size !== original.size) throw changed;
  await unlink(file);
  return saved;
}

/**
 * The explicit repair for an install that a crash or power cut interrupted (only on the person's own request). Jars the
 * interrupted install was adding stay if the mod list vouches for them; any other is moved to `mods-turned-off`, so
 * nothing is lost. Returns the names moved, or null when there was nothing to repair.
 */
export async function repairModInstall(serverDir: string): Promise<string[] | null> {
  const fence = path.join(serverDir, MOD_INSTALL_FENCE_FILE);
  const stat = await lstat(fence).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error(`${MOD_INSTALL_FENCE_FILE} in this server’s folder isn’t an ordinary file, so it was left alone.`);
  const handle = await open(fence, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let text: Buffer;
  try {
    const opened = await handle.stat();
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) throw new Error('The interrupted install changed. Open Mods and try again.');
    text = await handle.readFile();
  } finally { await handle.close(); }
  let items: unknown[] = [];
  // A torn note predates publication. Keep even a partial UTF-8 character intact for the final check.
  try { const saved = JSON.parse(text.toString('utf8')) as { items?: unknown }; if (Array.isArray(saved?.items)) items = saved.items; }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  const index = await readModIndex(serverDir), target = await modTarget(serverDir, index), moved: string[] = [];
  for (const item of items as Array<{ kind?: unknown; name?: unknown } | null>) {
    if (!item || !isModKind(item.kind) || !isModName(item.name)) continue;
    const record = index.mods.find((mod) => mod.kind === item.kind && mod.name === item.name);
    if (record && await sourceMatches(serverDir, record, undefined, target.loader)) continue;
    const directory = modsDirectory(serverDir, item.kind, target.loader);
    if (!await ordinaryDirectory(directory, false)) continue;
    const file = path.join(directory, item.name);
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info?.isFile()) continue;
    moved.push(await parkModFile(serverDir, item.kind, file));
  }
  for (const kind of ['server', 'client'] as const) {
    const directory = modsDirectory(serverDir, kind, target.loader);
    if (!await ordinaryDirectory(directory, false)) continue;
    for (const name of await readdir(directory)) if (/^\.seedhost-adding-[\w-]+\.tmp$/.test(name)) await rm(path.join(directory, name), { force: true });
  }
  await finishModInstall(serverDir, { file: fence, text, dev: stat.dev, ino: stat.ino });
  return moved;
}

// Branch only on unpinned choices. Never retry transport, integrity or filesystem errors.
export class ModConflict extends Error {}
export function isModConflict(error: unknown): boolean {
  return error instanceof ModConflict || (error as { retryModChoice?: boolean })?.retryModChoice === true;
}
export class ModChoices {
  readonly chosen = new Map<string,string>();
  constructor(readonly excluded: ReadonlySet<string>) {}
  select(project: string, id: string) {
    if (this.excluded.has(id)) throw new ModConflict('No more compatible versions');
    this.chosen.set(project,id);
  }
}
export async function withModAlternatives<T>(apply: (choices: ModChoices) => Promise<T>): Promise<T> {
  const queue = [new Set<string>()], seen = new Set<string>();
  let first: unknown;
  for (let attempt = 0; queue.length && attempt < 8; attempt++) {
    const choices = new ModChoices(queue.shift()!);
    try { return await apply(choices); }
    catch (error) {
      if (!isModConflict(error)) throw error;
      first ??= error;
      for (const id of choices.chosen.values()) {
        const next = new Set([...choices.excluded,id]);
        const key = [...next].sort().join(':');
        if (!seen.has(key)) { seen.add(key); queue.push(next); }
      }
    }
  }
  throw first;
}

/** Resolve first, verify all downloads second, publish both folders and metadata last; never silently upgrade. */
export async function installMod(serverDir: string, stagingRoot: string, client: ModrinthClient, input: InstallModInput, choices?: ModChoices, beforePublish?: () => void, approvedHash?: string): Promise<{ installed: InstalledMod[] }> {
  await assertModInstallComplete(serverDir);
  if (!input || !isProjectKey(input.projectId)) throw new Error('Invalid Modrinth project id');
  if (input.targets !== undefined && (!Array.isArray(input.targets) || !input.targets.length || input.targets.length > 2 || input.targets.some((side) => !isModKind(side)) || new Set(input.targets).size !== input.targets.length)) throw new Error('Invalid mod targets');
  if (input.versionId !== undefined && !isProjectKey(input.versionId)) throw new Error('Invalid Modrinth version id');
  await adoptInstalledMods(serverDir, client).catch(() => undefined); // Offline or unreadable: the list stays as it is.
  const index = await readModIndex(serverDir);
  const target = await modTarget(serverDir, index);
  assertModTarget(target);
  let selected = new Map<string, { project: ModProject; version: ModVersion; targets: ModSide[] }>();
  const projectCache = new Map<string, ModProject>();
  const versionCache = new Map<string, ModVersion>();
  const compatibleCache = new Map<string, ModVersion>();
  const pins = new Map<string, string>();
  const expectedProjectType = isPluginLoader(target.loader) ? 'plugin' : 'mod';
  const getProject = async (key: string) => {
    const cached = projectCache.get(key);
    if (cached) return cached;
    const project = await client.project(key, expectedProjectType);
    if (project.id !== key && project.slug !== key) throw new Error('Modrinth project identity mismatch');
    projectCache.set(key, project); projectCache.set(project.id, project);
    return project;
  };
  const getVersion = async (id: string) => {
    let version = versionCache.get(id);
    if (!version) {
      version = await client.version(id);
      if (version.id !== id) throw new Error('Modrinth version identity mismatch');
      versionCache.set(id, version);
    }
    return version;
  };
  const getCompatibleVersion = async (project: ModProject) => {
    let version = compatibleCache.get(project.id);
    if (!version) {
      try { version = await client.compatibleVersion(project.id, target, project.title, undefined, choices?.excluded); }
      catch (error) {
        if ((error as {code?: string})?.code === 'NO_MOD_VERSION') throw new ModConflict((error as Error).message);
        throw error;
      }
      choices?.select(project.id, version.id);
      compatibleCache.set(project.id, version);
    }
    return version;
  };
  // An unpinned dependency ("needs Fabric API", any version) that is already installed for this exact target and
  // still fits is kept. Otherwise a routine upstream update of the dependency would block every install and update.
  const installedVersion = async (projectId: string): Promise<ModVersion | undefined> => {
    for (const record of index.mods.filter((entry) => entry.source.projectId === projectId)) {
      if (record.source.loader !== target.loader || record.source.gameVersion !== target.gameVersion || !await sourceMatches(serverDir, record)) continue;
      const version = await getVersion(record.source.versionId).catch(() => undefined);
      if (version && version.projectId === projectId && version.file.sha512 === record.source.sha512 && versionCompatible(version, target)) return version;
    }
    return undefined;
  };
  let dependents = new Map<string, string>();
  for (let pass = 0; ; pass++) {
    if (pass > 100) throw new Error('Mod dependency graph exceeds the safety limit');
    selected = new Map();
    dependents = new Map();
    let visits = 0;
    let repinNeeded = false;
    const visit = async (key: string | null, pinned: string | null, inherited: ModSide[] | undefined, depth: number, parentTitle?: string): Promise<void> => {
      if (repinNeeded) return;
      if (++visits > 1000 || depth > 32 || selected.size > 100) throw new Error('Mod dependency graph exceeds the safety limit');
      const pinnedVersion = pinned ? await getVersion(pinned) : undefined;
      if (depth === 0 && approvedHash && pinnedVersion?.file.sha512 !== approvedHash) {
        throw new Error('The update file changed. Review Mods and try again.');
      }
      if (pinnedVersion && key && pinnedVersion.projectId !== key) throw new Error('Required dependency version belongs to another project');
      const project = await getProject(key ?? pinnedVersion!.projectId);
      const previous = selected.get(project.id);
      if (pinned) {
        if (pinnedVersion!.projectId !== project.id) throw new Error('Required dependency version belongs to another project');
        if (!versionCompatible(pinnedVersion!, target)) {
          throw new ModConflict(`${project.title} has no version for ${target.loader} ${target.gameVersion}`);
        }
        const existingPin = pins.get(project.id);
        if (existingPin && existingPin !== pinned) throw new ModConflict(`Conflicting required versions of ${project.title}; nothing installed`);
        if (!existingPin) pins.set(project.id, pinned);
        if (previous && previous.version.id !== pinned) {
          // A previous branch picked an unpinned default version; restart resolution with this pin locked in
          // so orphaned transitive dependencies from the old unpinned version are discarded cleanly.
          repinNeeded = true;
          return;
        }
      }
      if (parentTitle && !dependents.has(project.id)) dependents.set(project.id, parentTitle);
      const effectivePin = pinned ?? pins.get(project.id) ?? null;
      const effectivePinnedVersion = effectivePin ? await getVersion(effectivePin) : undefined;
      const version = previous?.version ?? effectivePinnedVersion ?? (depth > 0 ? await installedVersion(project.id) : undefined) ?? await getCompatibleVersion(project);
      if (version.projectId !== project.id) throw new Error('Modrinth version identity mismatch');
      if (!versionCompatible(version, target)) throw new ModConflict(`${project.title} has no version for ${target.loader} ${target.gameVersion}`);
      let wanted: ModSide[];
      if (depth === 0) {
        wanted = inherited ?? project.placement;
        if (!input.keepSides && wanted.some((side) => !project.supportedSides.includes(side))) throw Object.assign(new Error(`${project.title} does not support the required mod target`), {code:'MOD_PLACEMENT'});
      } else {
        // May leave no side at all: what the jars themselves need (below) then decides, or the install is refused.
        wanted = (inherited ?? project.placement).filter((side) => project.supportedSides.includes(side));
      }
      const merged = (['server', 'client'] as const).filter((side) => wanted.includes(side) || previous?.targets.includes(side));
      if (previous && merged.length === previous.targets.length) return; // Cycles are bounded and side propagation reaches a fixed point.
      selected.set(project.id, { project, version, targets: merged });
      if (selected.size > 100) throw new Error('Mod dependency graph exceeds the safety limit');
      // Visit pinned dependencies before unpinned ones to avoid unnecessary re-resolution passes.
      const ordered = [...version.requiredProjects].sort((a, b) => Number(Boolean(b.versionId)) - Number(Boolean(a.versionId)));
      for (const dependency of ordered) {
        await visit(dependency.projectId, dependency.versionId, merged.length ? merged : inherited, depth + 1, project.title);
        if (repinNeeded) return;
      }
    };
    await visit(input.projectId, input.versionId ?? null, input.targets, 0);
    if (!repinNeeded) break;
  }

  for (const mod of selected.values()) {
    for (const conflict of mod.version.incompatibleProjects) {
      const conflictingVersion = conflict.versionId ? await getVersion(conflict.versionId) : undefined;
      const projectId = conflict.projectId ?? conflictingVersion!.projectId;
      if (conflictingVersion && conflictingVersion.projectId !== projectId) throw new Error('Incompatible dependency identity mismatch');
      const candidate = selected.get(projectId);
      if (candidate && (!conflict.versionId || candidate.version.id === conflict.versionId)) throw new ModConflict(`${mod.project.title} conflicts with incompatible mod ${candidate.project.title}`);
      for (const record of index.mods) {
        if (record.source.projectId === projectId && (!conflict.versionId || record.source.versionId === conflict.versionId) && await sourceMatches(serverDir, record)) throw new ModConflict(`${mod.project.title} conflicts with an incompatible installed mod: ${record.source.title}`);
      }
    }
  }

  const existing = new Map<ModSide, Set<string>>();
  for (const side of ['server', 'client'] as const) {
    const directory = modsDirectory(serverDir, side, target.loader);
    existing.set(side, new Set(await ordinaryDirectory(directory, false) ? (await readdir(directory)).map((name) => name.toLowerCase()) : []));
  }
  const pending: Array<{ project: ModProject; version: ModVersion; targets: ModSide[] }> = [];
  /** A verified copy that is already installed, per project. */
  const present = new Map<string, string>();
  const reused: IndexedMod[] = [];
  for (const mod of selected.values()) {
    const records = index.mods.filter((record) => record.source.projectId === mod.project.id);
    for (const record of records) {
      if (await sourceMatches(serverDir, record) && (record.source.versionId !== mod.version.id || record.source.sha512 !== mod.version.file.sha512 || record.source.loader !== target.loader || record.source.gameVersion !== target.gameVersion)) {
        const dependent = dependents.get(mod.project.id);
        // A dependency other mods rely on can't be removed, so point at the step that works: updating it.
        if (dependent) throw new ModConflict(`${dependent} needs a newer ${mod.project.title} than the one installed. Update ${mod.project.title} in the Mods tab first, then try again. Nothing was changed.`);
        throw new ModConflict(`${mod.project.title} has a conflicting installed version; remove it first`);
      }
    }
    for (const record of records) if (!present.has(mod.project.id) && await sourceMatches(serverDir, record)) present.set(mod.project.id, path.join(modsDirectory(serverDir, record.kind, target.loader), record.name));
    const targets: ModSide[] = [];
    for (const side of mod.targets) {
      const installed = records.find((record) => record.kind === side && record.name === mod.version.file.filename && record.source.versionId === mod.version.id && record.source.sha512 === mod.version.file.sha512);
      if (installed && await sourceMatches(serverDir, installed)) { reused.push(installed); continue; }
      const key = mod.version.file.filename.toLowerCase();
      if (existing.get(side)!.has(key)) throw new Error(`${mod.version.file.filename} is already installed without matching provenance; remove it first`);
      existing.get(side)!.add(key);
      targets.push(side);
    }
    if (targets.length || (!mod.targets.length && !present.has(mod.project.id))) pending.push({ ...mod, targets });
  }
  const bytes = pending.reduce((sum, mod) => sum + mod.version.file.size, 0);
  if (bytes > 1024 * 1024 ** 2) throw new Error('Mod downloads exceed the 1 GiB batch limit');
  await mkdir(stagingRoot, { recursive: true });
  const stage = await mkdtemp(path.join(stagingRoot, 'mods-'));
  try {
    const items: Array<{ kind: ModSide; source: string }> = [];
    const records: IndexedMod[] = [];
    const files = new Map(present);
    for (const [i, mod] of pending.entries()) files.set(mod.project.id, await client.download(mod.version.file, path.join(stage, String(i))));
    if (!isPluginLoader(target.loader)) {
      for (const { projectId, side } of await sidesNeededByJars(serverDir, target.loader as ModPlatform, [...selected.values()], files)) {
        const mod = selected.get(projectId)!, waiting = pending.find((entry) => entry.project.id === projectId);
        mod.targets = [...mod.targets, side];
        if (waiting) waiting.targets = [...waiting.targets, side]; else pending.push({ ...mod, targets: [side] });
      }
    }
    for (const mod of selected.values()) if (!mod.targets.length) throw Object.assign(new Error(`${mod.project.title} does not support the required mod target`), {code:'MOD_PLACEMENT'});
    if (!pending.length) return { installed: [] };
    for (const [i, mod] of pending.entries()) {
      let sourceFile = files.get(mod.project.id)!;
      // A jar reused from the other side may have been renamed; the list and the folder must agree on the name.
      if (path.basename(sourceFile) !== mod.version.file.filename) {
        const renamed = path.join(stage, `reused-${i}`, mod.version.file.filename);
        await mkdir(path.dirname(renamed));
        await copyFile(sourceFile, renamed);
        sourceFile = renamed;
      }
      const source: ModSource = { provider: 'modrinth', projectId: mod.project.id, versionId: mod.version.id, slug: mod.project.slug, title: mod.project.title,
        versionNumber: mod.version.versionNumber, sha512: mod.version.file.sha512, loader: target.loader, gameVersion: target.gameVersion };
      for (const kind of mod.targets) {
        items.push({ kind, source: sourceFile });
        records.push({ kind, name: mod.version.file.filename, source });
      }
    }
    const replaced = new Set(records.map((record) => `${record.kind}:${record.name.toLowerCase()}`));
    // The account that approved a proposed change can sign out during a slow download.
    beforePublish?.();
    const next = { ...index, mods: [...index.mods.filter((record) => !replaced.has(`${record.kind}:${record.name.toLowerCase()}`)), ...records] };
    const verify = async () => {
      // Verify the final copies (including dependencies reused in place), not just the download.
      // Refuse inside the batch so its existing rollback can undo only the jars it published.
      for (const record of [...records, ...reused]) {
        if (!await sourceMatches(serverDir, record, undefined, target.loader)) throw new Error(`${record.name} changed or failed verification during installation.`);
      }
      const current = await readModIndex(serverDir);
      const now = await modTarget(serverDir, current);
      if (JSON.stringify(current) !== JSON.stringify(index) || now.loader !== target.loader || now.gameVersion !== target.gameVersion) {
        throw new Error('The mod list or server version changed. Check Mods and try again.');
      }
      beforePublish?.();
    };
    await addModBatch(serverDir, items, () => writeModIndex(serverDir, next, verify), target.loader);
    return { installed: pending.map((mod) => ({ projectId: mod.project.id, title: mod.project.title, versionId: mod.version.id, versionNumber: mod.version.versionNumber, filename: mod.version.file.filename, targets: mod.targets })) };
  } finally { await rm(stage, { recursive: true, force: true }); }
}

/**
 * Modrinth's "client" and "server" labels are typed in by authors, and libraries are often marked for one side only
 * (Lithostitched says server, yet Tectonic won't start a player's game without it). The jars say what the loader will
 * really insist on: a required mod that is missing on a side goes there too, unless its own jar rules that side out.
 */
async function sidesNeededByJars(serverDir: string, platform: ModPlatform, mods: ReadonlyArray<{ project: ModProject; targets: ModSide[] }>, files: ReadonlyMap<string, string>): Promise<Array<{ projectId: string; side: ModSide }>> {
  const jars = new Map<string, PlatformModMeta>();
  for (const mod of mods) {
    const meta = files.has(mod.project.id) ? await readModJar(files.get(mod.project.id)!, platform) : null;
    if (meta) jars.set(mod.project.id, meta);
  }
  const added: Array<{ projectId: string; side: ModSide }> = [];
  for (const side of ['server', 'client'] as const) {
    const here = new Set(mods.filter((mod) => mod.targets.includes(side)).map((mod) => mod.project.id));
    let folder: Set<string> | undefined;
    // A Set visits what is added while it is walked, so a library's own libraries follow it.
    for (const projectId of here) {
      for (const need of jars.get(projectId)?.depends ?? []) {
        if (side === 'client' && need.serverOnly) continue;
        const provides = (id: string) => jars.get(id)?.provides.some((entry) => entry.id === need.id) ?? false;
        if ([...here].some(provides)) continue;
        const library = mods.find((mod) => !here.has(mod.project.id) && provides(mod.project.id));
        if (!library || jars.get(library.project.id)!.environment === (side === 'client' ? 'server' : 'client')) continue;
        folder ??= new Set((await readServerMods(modsDirectory(serverDir, side, platform))).flatMap((jar) => [...(jar.perPlatform?.[platform] ?? jar).provides.map((entry) => entry.id), ...((jar.perPlatform?.[platform] ?? jar).clientModules ?? [])]));
        if (folder.has(need.id)) continue;
        here.add(library.project.id);
        added.push({ projectId: library.project.id, side });
      }
    }
  }
  return added;
}
