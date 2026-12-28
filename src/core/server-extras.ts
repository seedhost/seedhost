import { sharingOn, seedBuild } from './voxy-sharing.js';
import { FABRIC_API_PROJECT } from './bedrock.js';
import { installMod } from './mod-install.js';
import { adoptInstalledMods, modTarget, readModIndex, writeModIndex, type ModIndex } from './mod-index.js';
import { assertModInstallComplete } from './mod-transaction.js';
import { SEEDGEN_FILE, listMods, removeMod, type ModKind } from './mods.js';
import { isGameVersion, isPluginLoader, type ModLoader, type ModrinthClient, type ModVersion } from './modrinth.js';
import { VOICE_CHAT_PROJECT, forgetVoiceSettings } from './voice-chat.js';

/*
 * Mods that are one switch in Server settings, because they only work when several pieces are in place:
 * - voice: Simple Voice Chat. Its audio address is handled at every start (voice-chat.ts).
 * - terrain: Distant Horizons plus its SeedGen add-on, which works far terrain out from the seed instead of generating
 *   chunks. Neither lists its needs on Modrinth, so Fabric API is added here.
 *   SeedGen reaches into Distant Horizons, and a Distant Horizons newer than it breaks both: far terrain never appears
 *   and the server can't confirm its save on Stop (0.9.1 with 3.4 and 3.5, measured). So the pair is always SeedGen and
 *   the newest Distant Horizons that was already out when that SeedGen was published, in updates too.
 * Everything is downloaded from Modrinth through the app's verified installer; SeedGen's licence forbids shipping it.
 * Players need the same mods, so they also go into the players' mods that "Export client pack" shares.
 * (A pack with a shader goes out without SeedGen: see playerMods in mods.ts.)
 */

export type ServerExtra = 'voice' | 'terrain';
export const isServerExtra = (value: unknown): value is ServerExtra => value === 'voice' || value === 'terrain';
export const DISTANT_HORIZONS_PROJECT = 'uCdwusMi';
export const SEEDGEN_PROJECT = 'iUGLCJTI';

interface ExtraMod { projectId: string; title: string; file: RegExp }
const EXTRAS: Record<ServerExtra, { title: string; loaders: readonly string[]; needs: string; mods: ExtraMod[]; fabricApi: boolean }> = {
  voice: { title: 'Voice chat', loaders: ['fabric', 'quilt', 'forge', 'neoforge', 'paper', 'purpur'], needs: 'Voice chat needs a Fabric, Quilt, Forge, NeoForge, Paper or Purpur server.', fabricApi: false,
    mods: [{ projectId: VOICE_CHAT_PROJECT, title: 'Simple Voice Chat', file: /^voicechat-/i }] },
  terrain: { title: 'Far terrain', loaders: ['fabric', 'forge', 'neoforge'], needs: 'Far terrain needs a Fabric, Forge or NeoForge server.', fabricApi: true,
    mods: [{ projectId: DISTANT_HORIZONS_PROJECT, title: 'Distant Horizons', file: /^DistantHorizons/i }, { projectId: SEEDGEN_PROJECT, title: 'Distant Horizons SeedGen', file: SEEDGEN_FILE }] },
};
export const extraTitle = (extra: ServerExtra): string => EXTRAS[extra].title;

export interface ExtraView { seedSharing?: boolean; supported: boolean; reason: string | null; enabled: boolean; mods: string[]; /** Players need these too, but the players' mods that "Export client pack" shares lack them. */ playersMissing: string[] }
export async function extraView(serverDir: string, extra: ServerExtra, loader: ModLoader | null): Promise<ExtraView> {
  const info = EXTRAS[extra], supported = Boolean(loader && info.loaders.includes(loader));
  const index = await readModIndex(serverDir).catch((): ModIndex | null => null);
  const absent = async (kind: ModKind) => { const files = await extraFiles(serverDir, extra, kind, loader, index); return info.mods.filter((_, i) => !files[i]).map((mod) => mod.title); };
  const enabled = !(await absent('server')).length;
  const sharing = extra === 'terrain' && loader === 'fabric' && seedBuild(index?.target?.gameVersion ?? (await modTarget(serverDir).catch(() => null))?.gameVersion ?? '') ? { seedSharing: await sharingOn(serverDir).catch(() => false) } : {};
  return { ...sharing, supported, reason: supported ? null : info.needs, enabled, mods: info.mods.map((mod) => mod.title), playersMissing: enabled && loader && !isPluginLoader(loader) ? await absent('client') : [] };
}
/** The installed file of each of its mods, in order; null where there is none. */
async function extraFiles(serverDir: string, extra: ServerExtra, kind: ModKind, loader: ModLoader | null, index: ModIndex | null): Promise<Array<string | null>> {
  const names = (await listMods(serverDir, kind, loader).catch(() => [])).map((mod) => mod.name);
  return EXTRAS[extra].mods.map((mod) => names.find((name) => mod.file.test(name) || index?.mods.some((entry) => entry.kind === kind && entry.name === name && entry.source.projectId === mod.projectId)) ?? null);
}

type Target = { loader: ModLoader; gameVersion: string };
type Versions = Pick<ModrinthClient, 'compatibleVersion' | 'version'>;
/** The version of a project to use on this target; Distant Horizons is held back to what the newest SeedGen can use. */
export async function pairedVersion(client: Pick<ModrinthClient, 'compatibleVersion'>, projectId: string, target: Target, title: string, projects: Iterable<string>): Promise<ModVersion> {
  if (projectId !== DISTANT_HORIZONS_PROJECT || ![...projects].includes(SEEDGEN_PROJECT)) return client.compatibleVersion(projectId, target, title);
  const seedgen = await client.compatibleVersion(SEEDGEN_PROJECT, target, 'Distant Horizons SeedGen').catch((error) => { if (/ has no version for /.test(String((error as Error)?.message))) return null; throw error; });
  return client.compatibleVersion(projectId, target, title, seedgen?.published);
}
/** The latest publish time an update of this project may have, given the mods installed next to it; undefined: any. */
export async function updateLimit(client: Pick<ModrinthClient, 'version'>, projectId: string, installed: Iterable<{ projectId: string; versionId: string }>): Promise<string | undefined> {
  if (projectId !== DISTANT_HORIZONS_PROJECT) return undefined;
  const seedgen = [...installed].find((mod) => mod.projectId === SEEDGEN_PROJECT);
  return seedgen && (await client.version(seedgen.versionId)).published;
}

/** Add whatever is missing on either side. A part already installed keeps its version, and players get that same one. */
export async function enableExtra(serverDir: string, stagingRoot: string, client: ModrinthClient, extra: ServerExtra): Promise<{ installed: string[] }> {
  await assertModInstallComplete(serverDir);
  const info = EXTRAS[extra], target = await modTarget(serverDir), loader = target.loader;
  if (!loader || !info.loaders.includes(loader)) throw new Error(info.needs);
  if (!isGameVersion(target.gameVersion)) throw new Error(`Set this server’s Minecraft version before turning on ${info.title.toLowerCase()}.`);
  // Jars copied in by hand get their version from Modrinth, and records of jars that are gone are dropped.
  await adoptInstalledMods(serverDir, client);
  const sides: ModKind[] = isPluginLoader(loader) ? ['server'] : ['server', 'client'];
  const added: Array<{ kind: ModKind; name: string; title: string }> = [];
  const install = async (mod: { projectId: string; title: string; file: RegExp }, pinned?: string) => {
    const index = await readModIndex(serverDir);
    const records = index.mods.filter((entry) => entry.source.projectId === mod.projectId);
    const missing: ModKind[] = [];
    // A copy put there by hand (no record) also counts: adding a second one would stop the server from starting.
    for (const side of sides) if (!records.some((entry) => entry.kind === side) && !(await listMods(serverDir, side, loader)).some((entry) => mod.file.test(entry.name))) missing.push(side);
    if (!missing.length) return;
    // Players must get the server's version. A copy nobody can name can't be matched, so nothing is guessed.
    if (!records.length && missing.length < sides.length && mod.projectId !== FABRIC_API_PROJECT) throw new Error(`SeedHost can’t tell which version of ${mod.title} this server has, so it can’t add the same one everywhere. Check your internet connection, or remove that file in the Mods tab and try again. Nothing was changed.`);
    let result;
    try { result = await installMod(serverDir, stagingRoot, client, { projectId: mod.projectId, targets: missing, ...(records[0] ? { versionId: records[0].source.versionId } : pinned ? { versionId: pinned } : {}) }); }
    catch (error) {
      if (/ has no version for /.test(String((error as Error)?.message))) throw new Error(`${mod.title} isn’t available for Minecraft ${target.gameVersion} on this server type yet. Nothing was changed.`, { cause: error });
      throw error;
    }
    for (const entry of result.installed) for (const kind of entry.targets) added.push({ kind, name: entry.filename, title: entry.title });
  };
  try {
    if (info.fabricApi && loader === 'fabric') await install({ projectId: FABRIC_API_PROJECT, title: 'Fabric API', file: /^fabric-api[-_.+\d]/i });
    const pins = extra === 'terrain' ? await terrainPins(serverDir, loader, client, { loader, gameVersion: target.gameVersion }) : {};
    for (const mod of info.mods) await install(mod, pins[mod.projectId]);
  } catch (error) {
    // Half a set is worse than none; an interrupted install keeps its fence for the explicit repair instead.
    if (await assertModInstallComplete(serverDir).then(() => true, () => false)) await removeFiles(serverDir, loader, added).catch(() => undefined);
    throw error;
  }
  return { installed: [...new Set(added.map((entry) => entry.title))] };
}

/** The SeedGen and Distant Horizons versions that work together. An installed Distant Horizons that is too new goes first. */
async function terrainPins(serverDir: string, loader: ModLoader, client: Versions, target: Target): Promise<Record<string, string>> {
  const { mods } = await readModIndex(serverDir), of = (projectId: string) => mods.filter((entry) => entry.source.projectId === projectId);
  const [distant, seed] = EXTRAS.terrain.mods as [ExtraMod, ExtraMod];
  const unavailable = (title: string) => (error: unknown): never => {
    if (/ has no version for /.test(String((error as Error)?.message))) throw new Error(`${title} isn’t available for Minecraft ${target.gameVersion} on this server type yet. Nothing was changed.`, { cause: error });
    throw error;
  };
  const kept = of(SEEDGEN_PROJECT)[0];
  const seedgen = await (kept ? client.version(kept.source.versionId) : client.compatibleVersion(SEEDGEN_PROJECT, target, seed.title)).catch(unavailable(seed.title));
  const horizons = await client.compatibleVersion(DISTANT_HORIZONS_PROJECT, target, distant.title, seedgen.published).catch(unavailable(`A Distant Horizons that works with SeedGen ${seedgen.versionNumber}`));
  const installed = of(DISTANT_HORIZONS_PROJECT);
  if (installed[0] && seedgen.published) {
    const current = await client.version(installed[0].source.versionId);
    if (current.published && Date.parse(current.published) > Date.parse(seedgen.published)) await removeFiles(serverDir, loader, installed.map(({ kind, name }) => ({ kind, name })));
  }
  return { [SEEDGEN_PROJECT]: seedgen.id, [DISTANT_HORIZONS_PROJECT]: horizons.id };
}

async function removeFiles(serverDir: string, loader: ModLoader | null, files: Array<{ kind: ModKind; name: string }>): Promise<void> {
  if (!files.length) return;
  for (const file of files) if ((await listMods(serverDir, file.kind, loader)).some((mod) => mod.name === file.name)) await removeMod(serverDir, file.kind, file.name, loader);
  const index = await readModIndex(serverDir), gone = new Set(files.map((file) => `${file.kind}:${file.name}`));
  await writeModIndex(serverDir, { ...index, mods: index.mods.filter((entry) => !gone.has(`${entry.kind}:${entry.name}`)) });
}

/** Remove the mods from both sides. Fabric API stays (other mods use it), and so do their settings and far-terrain data. */
export async function disableExtra(serverDir: string, extra: ServerExtra): Promise<{ removed: string[] }> {
  await assertModInstallComplete(serverDir);
  const { loader } = await modTarget(serverDir), index = await readModIndex(serverDir);
  const files: Array<{ kind: ModKind; name: string }> = [];
  for (const kind of ['server', 'client'] as const) {
    if (kind === 'client' && isPluginLoader(loader)) continue;
    for (const { name } of await listMods(serverDir, kind, loader)) {
      if (EXTRAS[extra].mods.some((mod) => mod.file.test(name) || index.mods.some((entry) => entry.kind === kind && entry.name === name && entry.source.projectId === mod.projectId))) files.push({ kind, name });
    }
  }
  await removeFiles(serverDir, loader, files);
  if (extra === 'voice') await forgetVoiceSettings(serverDir, loader);
  return { removed: [...new Set(files.map((file) => file.name))] };
}
