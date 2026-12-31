import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import { detectServer, extractZip, findServerRoot, resolveImportTarget } from '../dist/src/core/server-zip.js';
import { buildZip, versionJar } from './zip-fixture.mjs';
import { tmpdir } from 'node:os';
import { importServer, materializeSnapshot } from '../dist/src/core/snapshots.js';

const save = 'Season/dimensions/realm/islands/group/outer/region/r.1.0.mca';
const nested = 'bin/Current Vanilla.jar';
const maven = 'libraries/net/minecraft/server/1.21.4/server-1.21.4.jar';
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(),'r6a2-selected-'));
  t.after(() => fs.rm(root,{recursive:true,force:true,maxRetries:5}));
  const server = path.join(root,'Harbor');
  const files = {
    'server.properties':'level-name=Season', 'Season/level.dat':'the real world',
    [save]:'island data', [nested]:versionJar('1.21.4'), [maven]:versionJar('1.21.4'),
    'fabric-server-launch.jar':'split launcher',
    'fabric-server-launcher.properties':'serverJar=bin/Current Vanilla.jar',
    'server.jar':versionJar('1.20.1'), 'other/server.jar':versionJar('1.19.2'),
    'other/server.properties':'level-name=old', 'independent/server.jar':versionJar('1.21.2'),
  };
  const zip = path.join(root,'picked.zip');
  await fs.writeFile(zip,buildZip(Object.entries(files).map(([name,data])=>({name:'Harbor/'+name,data}))));
  const extracted = path.join(root,'download');
  await fs.mkdir(extracted);
  await extractZip(zip,extracted);
  assert.equal(await findServerRoot(extracted),path.join(extracted,'Harbor'));
  await fs.rename(path.join(extracted,'Harbor'),server);
  return { root,server,files };
}

for (const file of [nested,maven,save,'Season/level.dat']) {
  test(`pick ${file} from an unpacked server: restore the actual world, not a standalone jar`, async t => {
    const { root,server,files } = await fixture(t);
    const selected = await resolveImportTarget(path.join(server,file));
    assert.equal(selected.kind,'folder');
    const source = await findServerRoot(selected.path);
    const result = await importServer(source,path.join(root,'managed'));
    const restored = path.join(root,'restored');
    await materializeSnapshot(result.storeDir,result.snapshot.id,restored);
    assert.equal(selected.path,server);
    for (const copy of [source,result.serverDir,restored]) {
      const detected = await detectServer(copy,'folder');
      assert.deepEqual([detected.loader,detected.gameVersion,detected.args[1]],['fabric','1.21.4','fabric-server-launch.jar']);
      for (const relative of [save,nested,maven,'Season/level.dat','server.properties']) {
        assert.deepEqual(await fs.readFile(path.join(copy,relative)), Buffer.from(files[relative]));
      }
    }
  });
}

for (const folder of ['other','independent','bin']) {
  test(`a nested independent ${folder} server is still its own selection`, async t => {
    const {server} = await fixture(t);
    const dir = path.join(server,folder);
    if (folder === 'bin') await fs.writeFile(path.join(dir,'server.properties'),'level-name=mine');
    const file = folder === 'bin' ? nested : folder+'/server.jar';
    const selected = await resolveImportTarget(path.join(server,file));
    assert.equal(selected.path,dir);
  });
}

for (const variant of ['nested player selection','two servers in wrapper','busy root with other server']) {
  test(`a temporary listing failure must not silently select a different server: ${variant}`,async t => {
    const { syncBuiltinESMExports } = await import('node:module');
    const root = await fs.mkdtemp(path.join(tmpdir(),'r6a2-list-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5}));
    const outer = path.join(root,'Maps'), a = path.join(outer,'A'), b = path.join(outer,'B');
    const selected = path.join(a,'world/playerdata/guest.dat');
    await fs.mkdir(path.dirname(selected),{recursive:true});
    await fs.writeFile(selected,'A player');
    await fs.writeFile(path.join(a,'server.jar'),versionJar('1.21.4'));
    await fs.writeFile(path.join(a,'server.properties'),'level-name=world');
    if (variant==='two servers in wrapper') {
      await fs.mkdir(b);
      await fs.writeFile(path.join(b,'server.jar'),versionJar('1.21.5'));
    } else {
      await fs.writeFile(path.join(outer,'server.properties'),'level-name=nearby');
      await fs.writeFile(path.join(outer,'server.jar'),versionJar('1.21.6'));
    }
    const choose = async () => variant==='nested player selection' ? (await resolveImportTarget(selected)).path : findServerRoot(outer);
    const list=fs.readdir;
    let interrupted=0;
    fs.readdir = async (dir,...options)=>{
      if ((variant==='busy root with other server' ? dir===outer && !interrupted : dir===a)) {
        interrupted++;
        throw Object.assign(Error('temporary drive issue'),{code:'EIO'});
      }
      return list(dir,...options);
    };
    syncBuiltinESMExports();
    let result;
    try { result=await choose().catch(e=>e); }
    finally { fs.readdir=list; syncBuiltinESMExports(); }
    assert.ok(interrupted>0);
    t.diagnostic(String(result));
    assert.match(result.message ?? '',/check|read|again|drive/i);
    if (variant==='two servers in wrapper') {
      assert.equal(await choose(),outer);
      await assert.rejects(detectServer(outer,'folder'),/more than one/i);
    } else assert.equal(await choose(),variant==='nested player selection'?a:outer);
    assert.equal(await fs.readFile(selected,'utf8'),'A player');
  });
}

test('an unreadable mod count cannot redirect a markerless server selection to its parent', async t => {
  const { syncBuiltinESMExports } = await import('node:module');
  const root = await fs.mkdtemp(path.join(tmpdir(),'r6a2-child-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5}));
  const server = path.join(root,'Child'), jar = path.join(server,'server.jar');
  const mods = path.join(server,'mods');
  await fs.mkdir(mods,{recursive:true});
  await fs.writeFile(path.join(root,'server.properties'),'level-name=parent');
  await fs.writeFile(jar,versionJar('1.21.4'));
  const list = fs.readdir;
  let lost = 0;
  fs.readdir = async (dir,...options) => {
    if (dir === mods) { lost++; throw Object.assign(Error('listing unavailable'),{code:'EIO'}); }
    return list(dir,...options);
  };
  syncBuiltinESMExports();
  try {
    const result = await resolveImportTarget(jar).catch(e=>e);
    assert.ok(lost);
    if (result instanceof Error) assert.match(result.message,/read|again/i);
    else assert.equal(result.path,server);
  } finally { fs.readdir = list; syncBuiltinESMExports(); }
  assert.equal((await resolveImportTarget(jar)).path,server);
});
