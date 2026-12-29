import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { fakeModrinth, modJar } from './fabric-fixtures.mjs';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';

// The real case: Tectonic (both sides) needs Lithostitched, which Modrinth lists as server-only. Players' games did not
// start with the exported mods. Labels: [client_side, server_side]. Real ZIP jars, a loopback Modrinth, no Minecraft.
const names = async (app, kind) => (await app.getState()).server.mods[kind].map((mod) => mod.name).sort();
async function world(t, { library = {}, libraryDepends = {}, tectonicDepends = { lithostitched: '*' } } = {}) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'seedhost-sides-'));
  const jar = (spec) => modJar(root, spec);
  const projects = [
    { id: 'lWDHr9jE', slug: 'tectonic', title: 'Tectonic', versions: [{ id: 'tec1', number: '3.0.32', dependencies: ['XaDC71GB'], bytes: await jar({ id: 'tectonic', name: 'Tectonic', version: '3.0.32', depends: { minecraft: '*', ...tectonicDepends } }) }] },
    { id: 'XaDC71GB', slug: 'lithostitched', title: 'Lithostitched', client_side: 'unsupported', server_side: 'required', versions: [
      { id: 'lith1', number: '2.0.8', dependencies: Object.keys(libraryDepends).length ? ['ApoL1b00'] : [], bytes: await jar({ id: 'lithostitched', name: 'Lithostitched', version: '2.0.8', depends: libraryDepends, ...library }) }] },
    { id: 'ApoL1b00', slug: 'apollib', title: 'Apollib', client_side: 'unsupported', server_side: 'required', versions: [{ id: 'apo1', number: '1.2.4', bytes: await jar({ id: 'apollib', name: 'Apollib', version: '1.2.4' }) }] },
  ];
  const modrinth = await fakeModrinth(t, projects);
  const app = new SeedHostApplication(path.join(root, 'profile'), await createIdentity(), { modrinth: modrinth.client });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  await app.open();
  const source = path.join(root, 'source'); await mkdir(source);
  await writeFile(path.join(source, 'server.properties'), 'server-port=25578\n'); await writeFile(path.join(source, 'eula.txt'), 'eula=true\n'); await writeFile(path.join(source, 'world.bin'), 'w');
  await app.importExisting(source, true); await app.saveModTarget({ loader: 'fabric', gameVersion: '26.4' });
  return { app, projects, jar };
}
const TEC = 'tectonic-3.0.32.jar', LITH = 'lithostitched-2.0.8.jar', APO = 'apollib-1.2.4.jar';

test('a library labelled server-only also goes to players when the mod they get needs it, with its own libraries', async (t) => {
  const { app } = await world(t, { libraryDepends: { apollib: '>=1.1.6' } });
  const { installed } = await app.installMod({ projectId: 'lWDHr9jE', targets: ['server', 'client'] });
  assert.deepEqual([await names(app, 'server'), await names(app, 'client')], [[APO, LITH, TEC], [APO, LITH, TEC]]);
  assert.deepEqual(installed.find((mod) => mod.title === 'Lithostitched').targets, ['server', 'client'], 'the person is told where it went');
});

test('a list made before this fix is completed from the copy already on the server', async (t) => {
  const { app } = await world(t);
  await app.installMod({ projectId: 'XaDC71GB' });
  assert.deepEqual([await names(app, 'server'), await names(app, 'client')], [[LITH], []]);
  await app.installMod({ projectId: 'lWDHr9jE', targets: ['client'] });
  assert.deepEqual([await names(app, 'server'), await names(app, 'client')], [[LITH], [LITH, TEC]]);
});

test('Modrinth’s label stands when players do not need the library', async (t) => {
  for (const options of [{ tectonicDepends: {} }]) {
    const { app } = await world(t, options);
    await app.installMod({ projectId: 'lWDHr9jE', targets: ['server', 'client'] });
    assert.deepEqual([await names(app, 'server'), await names(app, 'client')], [[LITH, TEC], [TEC]], JSON.stringify(options));
  }
});

test('a server-only library cannot satisfy a required player dependency', async t => {
  const {app} = await world(t, {library:{environment:'server'}});
  await assert.rejects(app.installMod({projectId:'lWDHr9jE',targets:['server','client']}), /Client pack unchanged.*Tectonic.*lithostitched/);
  assert.deepEqual([await names(app,'server'),await names(app,'client')],[[],[]]);
});

test('updating a library that is on both sides keeps it on both, whatever its label says', async (t) => {
  const { app, projects, jar } = await world(t);
  await app.installMod({ projectId: 'lWDHr9jE', targets: ['server', 'client'] });
  projects[1].versions.push({ id: 'lith2', number: '2.0.9', date: '2026-12-20T00:00:00Z', bytes: await jar({ id: 'lithostitched', name: 'Lithostitched', version: '2.0.9' }) });
  const result = await app.updateMod({ kind: 'server', name: LITH });
  assert.equal(result.to, '2.0.9');
  assert.deepEqual([await names(app, 'server'), await names(app, 'client')], [['lithostitched-2.0.9.jar', TEC], ['lithostitched-2.0.9.jar', TEC]]);
});
