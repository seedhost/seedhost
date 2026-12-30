// Guards the in-app updater against mirroring a new build over a folder that holds other things.
//
// The apply scripts replace the install folder with an exact copy of the new build (robocopy /MIR on Windows,
// rsync --delete on Linux), which deletes anything else in that folder. That is right for a dedicated SeedHost
// folder, where it clears files an older build left behind, but it would destroy a user's files if SeedHost was
// unpacked straight into a shared folder such as Downloads or the Desktop. Before an install, this check looks
// at the folder and refuses unless every entry is part of the new build or looks like a leftover of an older
// SeedHost or Electron build.

import { lstat, readdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isOrdinaryFolder } from './atomic-fs.js';

/** Names an older SeedHost/Electron build can leave at the top of its folder, plus harmless OS metadata files. */
const APP_ARTIFACT = new RegExp(
  '^(?:' + [
    'seedhost(?:\\.exe|-launch\\.sh)?',
    'license(?:\\.electron\\.txt|\\.txt|\\.md)?',
    'licenses\\.chromium\\.html',
    'version',
    'chrome(?:-sandbox|_crashpad_handler)',
    'lib.*\\.so(?:\\.\\d+)*',
    '.*\\.(?:pak|dll|so)',
    'icudtl\\.dat',
    'v8_context_snapshot\\.bin',
    'snapshot_blob\\.bin',
    'natives_blob\\.bin',
    'vk_swiftshader_icd\\.json',
    'install-launcher\\.sh',
    'desktop\\.ini',
    'thumbs\\.db',
    '\\.ds_store',
  ].join('|') + ')$',
  'i',
);

/** Folders shared with other things that an update must never mirror into, even if they look clean. */
function sharedFolders(home: string, platform: NodeJS.Platform): string[] {
  const userFolders = [
    '',
    'Desktop',
    'Downloads',
    'Documents',
    'Pictures',
    'Videos',
    'Music',
    'OneDrive',
    path.join('OneDrive', 'Desktop'),
    path.join('OneDrive', 'Documents'),
  ].map((name) => path.resolve(home, name));
  if (platform !== 'win32') {
    userFolders.push(path.resolve('/opt'), path.resolve('/usr/local/bin'));
  }
  return userFolders;
}

const sameFolder = (a: string, b: string, platform: NodeJS.Platform) =>
  platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

export type InstallFolderCheck =
  | { ok: true }
  | { ok: false; reason: 'shared-folder' | 'unexpected-entries'; unexpected: string[]; message: string };

/**
 * Decide whether `targetDirectory` is a dedicated SeedHost folder that the updater may replace with the build in
 * `payloadRoot`. Never throws for a readable folder; an unreadable folder is reported by the caller's own error.
 */
export async function checkInstallFolder(
  targetDirectory: string,
  payloadRoot: string,
  options: { platform?: NodeJS.Platform; homeDirectory?: string } = {},
): Promise<InstallFolderCheck> {
  const platform = options.platform ?? process.platform;
  const target = path.resolve(targetDirectory);
  const home = options.homeDirectory ?? os.homedir();
  const move = 'Move the SeedHost files into a folder of their own, start SeedHost from there, then update again.';

  if (path.parse(target).root === target || sharedFolders(home, platform).some((folder) => sameFolder(folder, target, platform))) {
    return { ok: false, reason: 'shared-folder', unexpected: [], message: `SeedHost is running from a shared folder (${target}), so updating could delete other files there. ${move}` };
  }

  const key = (name: string) => platform === 'win32' ? name.toLowerCase() : name;
  const [targetInfo, sourceInfo] = await Promise.all([lstat(target), lstat(payloadRoot)]);
  const [realTarget, realSource] = await Promise.all([realpath(target), realpath(payloadRoot)]);
  const inside = (dir: string, parent: string) => key(dir + path.sep).startsWith(key(parent + path.sep));
  if (!targetInfo.isDirectory() || !sourceInfo.isDirectory() || inside(realTarget, realSource) || inside(realSource, realTarget)
    || !await isOrdinaryFolder(target) || sharedFolders(home, platform).some(folder => sameFolder(folder, realTarget, platform))) {
    return { ok: false, reason: 'shared-folder', unexpected: [], message: `The installation and update need separate, unlinked folders. ${move}` };
  }

  // A legitimate top-level name is not permission to mirror a player's backup or a redirected subfolder.
  // Bundled code and dependency trees change between releases: check them for links, not identical filenames.
  const leftovers = (parent: string, name: string, dir: boolean) => {
    if (!parent) return dir ? /^(?:locales|resources|swiftshader)$/.test(name) : APP_ARTIFACT.test(name);
    if (parent === 'locales') return !dir && /\.pak$/i.test(name);
    if (parent === 'swiftshader') return !dir && APP_ARTIFACT.test(name);
    if (parent === 'resources') return dir ? /^(?:app|app\.asar\.unpacked)$/.test(name) : /^(?:default_app|app)\.asar$/.test(name);
    if (parent === 'resources/app') return dir ? /^(?:apps|dist|node_modules|src|tools|docs)$/.test(name)
      : /^(?:package(?:-lock)?\.json|README\.md|LICENSE(?:\.md)?|CHANGELOG\.md)$/i.test(name);
    // A nested world or exported pack is not an older Electron dependency.
    return dir || !/^(?:level\.dat(?:_old)?|r\.-?\d+\.-?\d+\.mca|.+\.mrpack)$/i.test(name);
  };
  const unexpected: string[] = [];
  const scan = async (relative: string, source: string | null) => {
    const parent = key(relative);
    const compare = ['', 'resources', 'resources/app', 'locales', 'swiftshader'].includes(parent);
    const payload = new Map((source && compare ? await readdir(source, { withFileTypes: true }) : []).map(entry => [key(entry.name), entry]));
    const directory = path.join(target, relative);
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      const name = key(entry.name), expected = payload.get(name);
      if (!entry.isDirectory() && !entry.isFile()) { unexpected.push(child); continue; }
      if (expected ? (entry.isDirectory() ? !expected.isDirectory() : !expected.isFile()) : !leftovers(parent, name, entry.isDirectory())) {
        unexpected.push(child);
      } else if (entry.isDirectory()) await scan(child, source && expected ? path.join(source, expected.name) : null);
    }
    // Scanning dependencies may take a while. Revisit the few directories where
    // entries must match the build, in case a new file arrived during the scan.
    if (compare) {
      const previous = new Map(entries.map(entry => [entry.name, entry]));
      const current = await readdir(directory, { withFileTypes: true }).catch(() => null);
      if (!current || current.length !== previous.size || current.some(entry => {
        const old = previous.get(entry.name);
        return !old || old.isFile() !== entry.isFile() || old.isDirectory() !== entry.isDirectory();
      })) unexpected.push(relative || '.');
    }
  };
  await scan('', payloadRoot);
  const current = await lstat(target);
  if (!current.isDirectory() || current.dev !== targetInfo.dev || current.ino !== targetInfo.ino) unexpected.push('.');
  unexpected.sort();
  if (unexpected.length > 0) {
    const shown = unexpected.slice(0, 5).join(', ') + (unexpected.length > 5 ? `, and ${unexpected.length - 5} more` : '');
    return { ok: false, reason: 'unexpected-entries', unexpected, message: `The SeedHost folder also holds files that are not part of SeedHost (${shown}), and updating would delete them. ${move}` };
  }
  return { ok: true };
}
