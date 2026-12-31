// Mod jobs people do every day on servers that came from a modpack, were edited by hand, or lost their connection
// halfway. Loopback Modrinth and fixture jars only: never a real JVM, Minecraft or Modrinth.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir, writeFile } from 'node:fs/promises';
import { tmp, world, modJar } from './mod-world-fixture.mjs';

const V = (id, number, bytes, o = {}) => ({ id, number, bytes, game_versions: ['26.4'], date: o.date ?? '2026-12-01T00:00:00Z', ...o });
const offered = async w => (await w.app.describeInstalledMods()).mods.filter(m => m.update).map(m => m.title ?? m.name).sort();
const pair = async (root, need = '*') => [
  { id: 'APPLid01', slug: 'appleskin', title: 'AppleSkin', versions: [
    V('APPLv1', '1.0.0', await modJar(root, { id: 'appleskin', name: 'AppleSkin', version: '1.0.0', depends: { 'fabric-api': '*' } }), { dependencies: ['FAPIid01'] }),
    V('APPLv2', '2.0.0', await modJar(root, { id: 'appleskin', name: 'AppleSkin', version: '2.0.0', depends: { 'fabric-api': need } }), { date: '2026-12-10T00:00:00Z', dependencies: ['FAPIid01'] })] },
  { id: 'FAPIid01', slug: 'fabric-api', title: 'Fabric API', versions: [
    V('FAPIv1', '0.100.0', await modJar(root, { id: 'fabric-api', name: 'Fabric API', version: '0.100.0' })),
    V('FAPIv2', '0.110.0', await modJar(root, { id: 'fabric-api', name: 'Fabric API', version: '0.110.0' }), { date: '2026-12-09T00:00:00Z' })] }];
/** Three projects, each with a build for 26.3 and one for 26.4; Waystones needs Fabric API. */
const forSwitch = async root => {
  const project = async (id, slug, title, dep) => ({ id, slug, title, versions: await Promise.all([['1', '1.0.0', '26.3'], ['2', '2.0.0', '26.4']].map(async ([n, number, game], i) =>
    ({ id: id.slice(0, 5) + n, number, game_versions: [game], date: `2026-12-0${i + 1}T00:00:00Z`, dependencies: dep ? ['FAPIid01'] : [], bytes: await modJar(root, { id: slug, name: title, version: number, depends: { minecraft: game, ...(dep ? { 'fabric-api': '*' } : {}) } }) }))) });
  return [await project('MODAid01', 'waystones', 'Waystones', true), await project('FAPIid01', 'fabric-api', 'Fabric API'), await project('CARPid01', 'carpet', 'Carpet')];
};
const toNew = w => w.app.upgradeServer(w.id, { targetGameVersion: '26.4', updateMods: true });

test('a mod can be added when its library came with a modpack or was copied in by hand', async t => {
  const root = await tmp(t, 'adopt'), projects = await pair(root);
  const w = await world(t, root, { projects, gameVersion: '26.4', install: [{ project: 'FAPIid01', version: 1, indexed: false }] });
  await w.app.installMod({ projectId: 'APPLid01', targets: ['server'] });
  assert.deepEqual(await w.ls(), ['appleskin-2.0.0.jar', 'fabric-api-0.110.0.jar']);
  assert.deepEqual((await w.index()).mods.map(mod => mod.source.projectId).sort(), ['APPLid01', 'FAPIid01']);
});

test('Update all updates a mod whose new version needs another update from the same list', async t => {
  const root = await tmp(t, 'order'), projects = await pair(root, '>=0.110.0');
  const w = await world(t, root, { projects, gameVersion: '26.4', install: [{ project: 'APPLid01' }, { project: 'FAPIid01' }] });
  const result = await w.app.updateAllMods();
  assert.deepEqual(result.failed, []); assert.deepEqual(result.updated.map(mod => mod.title).sort(), ['AppleSkin', 'Fabric API']);
  assert.deepEqual(await w.ls(), ['appleskin-2.0.0.jar', 'fabric-api-0.110.0.jar']);
});

test('an update that failed because the internet dropped is offered again', async t => {
  const root = await tmp(t, 'offline'), projects = await pair(root);
  const w = await world(t, root, { projects, gameVersion: '26.4', install: [{ project: 'APPLid01' }, { project: 'FAPIid01' }] });
  const real = w.mr.client.download; w.mr.client.download = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(w.app.updateMod({ kind: 'server', name: 'appleskin-1.0.0.jar' }), /fetch failed/);
  w.mr.client.download = real;
  assert.deepEqual(await offered(w), ['AppleSkin', 'Fabric API']);
  assert.equal((await w.app.updateMod({ kind: 'server', name: 'appleskin-1.0.0.jar' })).updated, true);
});

test('jars deleted or renamed by hand do not break updating', async t => {
  const root = await tmp(t, 'renamed'), projects = await pair(root);
  const w = await world(t, root, { projects, gameVersion: '26.4', install: [{ project: 'APPLid01', name: 'appleskin-0.9.jar', gone: true }, { project: 'APPLid01', name: 'AppleSkin (my copy).jar', indexed: false }, { project: 'FAPIid01' }] });
  assert.equal((await w.app.updateMod({ kind: 'server', name: 'AppleSkin (my copy).jar' })).updated, true);
  assert.deepEqual(await w.ls(), ['appleskin-2.0.0.jar', 'fabric-api-0.100.0.jar']);
});

test('of two copies, the one made for this Minecraft version stays, not the higher number', async t => {
  const root = await tmp(t, 'copies');
  const projects = [{ id: 'CARPid01', slug: 'carpet', title: 'Carpet', versions: [V('CARPv1', '1.5.0', await modJar(root, { id: 'carpet', name: 'Carpet', version: '1.5.0', depends: { minecraft: '26.4' } })), V('CARPv2', '2.0.0', await modJar(root, { id: 'carpet', name: 'Carpet', version: '2.0.0', depends: { minecraft: '26.5' } }), { game_versions: ['26.5'] })] }];
  const w = await world(t, root, { projects, gameVersion: '26.4', install: [{ project: 'CARPid01' }, { project: 'CARPid01', version: 1, indexed: false }] });
  await w.app.startServer(true); await w.app.stopServer();
  assert.deepEqual(await w.ls(), ['carpet-1.5.0.jar']);
});

test('a version switch updates a mod before or after the library it needs, and mods from a modpack too', async t => {
  const root = await tmp(t, 'switch'), projects = await forSwitch(root);
  const w = await world(t, root, { projects, install: [{ project: 'MODAid01' }, { project: 'FAPIid01' }, { project: 'CARPid01', indexed: false }] });
  const result = await toNew(w);
  assert.deepEqual([result.modsFailed, result.modsTurnedOff], [[], []]);
  assert.deepEqual(await w.ls(), ['carpet-2.0.0.jar', 'fabric-api-2.0.0.jar', 'waystones-2.0.0.jar']);
});

test('a version switch ignores a mod turned off by hand, and turns off one that left Modrinth', async t => {
  const root = await tmp(t, 'gone'), projects = await forSwitch(root), carpet = projects[2];
  const w = await world(t, root, { projects, install: [{ project: 'FAPIid01' }, { project: 'CARPid01' }, { project: 'MODAid01', gone: true }], extra: source => writeFile(path.join(source, 'mods', 'waystones-1.0.0.jar.disabled'), projects[0].versions[0].bytes) });
  projects.splice(projects.indexOf(carpet), 1);
  const result = await toNew(w);
  assert.deepEqual(result.modsTurnedOff, ['Carpet']);
  assert.deepEqual(await w.ls(), ['fabric-api-2.0.0.jar', 'waystones-1.0.0.jar.disabled']);
  assert.deepEqual(await w.ls('mods-turned-off'), ['carpet-1.0.0.jar']);
});

test('after a version switch, Undo never puts back mods made for the old Minecraft version', async t => {
  const root = await tmp(t, 'undo'), projects = await forSwitch(root);
  const w = await world(t, root, { projects, install: [{ project: 'FAPIid01' }, { project: 'CARPid01' }] });
  await w.app.startServer(true); await w.app.stopServer();
  await w.app.removeMod('server', 'carpet-1.0.0.jar'); assert.equal((await w.app.undoModChange()).restored.length, 2, 'undo works before the switch');
  await toNew(w); const before = await w.ls();
  await assert.rejects(w.app.undoModChange(), /made for Minecraft 26\.3.*backup/i);
  assert.deepEqual(await w.ls(), before); assert.equal((await w.index()).target.gameVersion, '26.4');
  await w.app.startServer(true); await w.app.stopServer(); await w.app.removeMod('server', 'carpet-2.0.0.jar');
  await w.app.undoModChange(); assert.deepEqual(await w.ls(), before, 'and it works again once the new version has started');
});

test('a mod install cut off by a crash can be cleaned up from the Mods tab', async t => {
  const root = await tmp(t, 'fence'), projects = await pair(root);
  const w = await world(t, root, { projects, gameVersion: '26.4', install: [{ project: 'FAPIid01' }] });
  const dir = await w.dir(), fence = path.join(dir, 'seedhost-mod-install.json');
  // Killed between publishing the jar and writing the mod list: the jar is there, but nothing vouches for it.
  await writeFile(fence, JSON.stringify({ version: 1, transactionId: 'x', items: [{ kind: 'server', name: 'appleskin-1.0.0.jar' }, { kind: 'server', name: 'fabric-api-0.100.0.jar' }, { kind: 'server', name: '../../escape.jar' }] }));
  await writeFile(path.join(dir, 'mods', 'appleskin-1.0.0.jar'), 'half written'); await writeFile(path.join(dir, 'mods', '.seedhost-adding-1.tmp'), 'x');
  await assert.rejects(w.app.startServer(true), /Undo the last mod change/);
  assert.equal((await w.app.getState()).server.modSafety.undo.available, true);
  await w.app.undoModChange();
  assert.deepEqual(await w.ls(), ['fabric-api-0.100.0.jar'], 'a jar the list vouches for stays');
  assert.deepEqual(await w.ls('mods-turned-off'), ['appleskin-1.0.0.jar'], 'the unproven one is kept aside, not deleted');
  assert.equal((await readdir(dir)).includes('seedhost-mod-install.json'), false);
  await w.app.startServer(true); await w.app.stopServer();
});

for (const fault of ['integrity','network','healthy']) test('Version switch stops rather than disabling a mod or retrying after '+fault,async t=>{
  const root=await tmp(t,'switch-failure'), projects=await forSwitch(root);
  const w=await world(t,root,{projects,install:[{project:'CARPid01'},{project:'FAPIid01'}]});
  const download=w.mr.client.download.bind(w.mr.client);
  let tried=0;
  t.mock.method(w.mr.client,'download',async (file,...args)=>{
    if(file.filename==='carpet-2.0.0.jar' && ++tried===1 && fault!=='healthy'){
      throw new Error(fault==='network'?'connection reset':'File integrity check failed');
    }
    return download(file,...args);
  });
  const before=await w.ls();
  const out=await toNew(w).catch(e=>e);
  const now=await w.ls();
  t.diagnostic(JSON.stringify({fault,tried,before,now,ok:!(out instanceof Error),error:out.message,disabled:out.modsTurnedOff}));
  assert.equal(tried,1);
  if(fault==='healthy') {
    assert.deepEqual(now,['carpet-2.0.0.jar','fabric-api-2.0.0.jar']);
    return;
  }
  assert.ok(out instanceof Error);
  assert.deepEqual(now,before);
  assert.equal((await w.index()).target.gameVersion,'26.3');
  assert.deepEqual((await toNew(w)).modsTurnedOff,[]);
  assert.deepEqual(await w.ls(),['carpet-2.0.0.jar','fabric-api-2.0.0.jar']);
});
