import { createHash } from 'node:crypto';
import path from 'node:path';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { durableWriteFile } from './atomic-fs.js';
import { addMods, listMods, ordinaryDirectory } from './mods.js';
import { modTarget } from './mod-index.js';
import type { ModrinthClient, ModVersionFile } from './modrinth.js';

// Both ends run the same release. The seed itself never enters an export.
const releases: Record<string, ModVersionFile & {versionId:string}> = {
  "26.3": {
    "filename": "Voxy SeedGen 0.3.1 26.3 Fabric.jar",
    "size": 1487879,
    "url": "https://cdn.modrinth.com/data/Ey3OuBuM/versions/rTy1nXtO/Voxy%20SeedGen%200.3.1%2026.3%20Fabric.jar",
    "sha512": "d9439da19880e0244eb89406cf0d0688a7496ede660103b1073993f6da7bd7f2fd0ea36b31dbe92e0fbb69799e10a12a7ee83ff158ce3468cc31fd39e849ef58",
    "versionId": "rTy1nXtO"
  },
  "26.2": {
    "filename": "Voxy SeedGen 0.3.1 26.2 Fabric.jar",
    "size": 1359660,
    "url": "https://cdn.modrinth.com/data/Ey3OuBuM/versions/uCViFMIi/Voxy%20SeedGen%200.3.1%2026.2%20Fabric.jar",
    "sha512": "b7a76d51aa5559d824a1c5c76be1afdea625c55d399081049c8a3e5f2def77927e621ff8fb15bb55dc0b48bd5f2262536ab5583214bb145cc5f4a4b085dd0a60",
    "versionId": "uCViFMIi"
  },
  "26.1.2": {
    "filename": "Voxy SeedGen 0.3.1 26.1.2 Fabric.jar",
    "size": 1361210,
    "url": "https://cdn.modrinth.com/data/Ey3OuBuM/versions/InhlRUuR/Voxy%20SeedGen%200.3.1%2026.1.2%20Fabric.jar",
    "sha512": "0f19f2e46edd3eb872613b3edbdc03e8315bf7d1c0f981309afb0eb49231332c084681f266fc0d4fb6e1331f13f62159e7adc8326beb354aceb074262b62c27a",
    "versionId": "InhlRUuR"
  },
  "1.21.11": {
    "filename": "Voxy SeedGen 0.3.1 1.21.11 Fabric.jar",
    "size": 1360484,
    "url": "https://cdn.modrinth.com/data/Ey3OuBuM/versions/EMpmtpsM/Voxy%20SeedGen%200.3.1%201.21.11%20Fabric.jar",
    "sha512": "c39e8b3b8eed283f4d2cd0e928db187f6fde4acb403c4ab39b5c10be115f1d70bcf67acf607cf24c0d734c7525a32d861bf0b203198bb93f14fcffcafa4309da",
    "versionId": "EMpmtpsM"
  }
};
export function seedBuild(version:string) { return Object.hasOwn(releases, version) ? releases[version] : undefined; }
export const sharingFile = 'voxyseedgen-server.json';
async function config(dir:string): Promise<Record<string, unknown>> {
  const folder = path.join(dir,'config');
  if (!await ordinaryDirectory(folder,false)) return {};
  const file = path.join(folder,sharingFile);
  const st = await lstat(file).catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT') return null; throw e;});
  if (!st) return {};
  if (!st.isFile() || st.isSymbolicLink() || st.size > 65536) throw new Error('Check the Voxy SeedGen server configuration before changing sharing.');
  const value = JSON.parse(await readFile(file,'utf8'));
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Invalid Voxy SeedGen server settings.');
  return value;
}
export async function sharingOn(dir:string) {
  if ((await config(dir)).shareSeedWithClients !== true) return false;
  const target = await modTarget(dir), build = seedBuild(target.gameVersion ?? '');
  return target.loader === 'fabric' && !!build && (await listMods(dir,'server')).some(mod => mod.name === build.filename);
}
export async function setSharing(dir:string, root:string, client:ModrinthClient, enabled:boolean) {
  const settings = await config(dir);
  if (!enabled && settings.shareSeedWithClients !== true) return;
  if (enabled) {
    const target = await modTarget(dir), build = seedBuild(target.gameVersion ?? '');
    if (!build || target.loader !== 'fabric') throw new Error('Multiplayer SeedGen needs a supported Fabric world.');
    const existing = (await listMods(dir,'server')).find(m=>/^voxy[ _-]*seedgen/i.test(m.name));
    if (existing && existing.name !== build.filename) throw new Error(`Remove ${existing.name} before installing ${build.filename}.`);
    if (existing) {
      const jar = path.join(dir,'mods',existing.name);
      if (existing.size !== build.size || createHash('sha512').update(await readFile(jar)).digest('hex') !== build.sha512) throw new Error(`Replace ${existing.name} with the original Modrinth release before sharing.`);
    }
    if (!existing) {
      const temp = await mkdtemp(path.join(root,'voxy-install-'));
      try { await addMods(dir,'server',[await client.download(build,temp)],'fabric'); }
      finally { await rm(temp,{recursive:true,force:true}); }
    }
  }
  await ordinaryDirectory(path.join(dir,'config'),true);
  await durableWriteFile(path.join(dir,'config',sharingFile),JSON.stringify({...settings,shareSeedWithClients:enabled},null,2));
}
