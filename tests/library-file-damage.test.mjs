// The library file (state.json) damaged by a full or failing drive: the app opens with its last good copy instead of
// refusing to start, never loses a world over it, and still refuses files it can read but doesn't understand.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';

async function library(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'sh-library-')), profile = path.join(root, 'profile'), identity = await createIdentity(); let app;
  const open = async () => { app = new SeedHostApplication(profile, identity, { groupHandbackCheckMs: 0 }); await app.open(); return app; };
  t.after(async () => { await app?.close().catch(() => undefined); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  await open();
  for (const name of ['Alpha', 'Bravo']) {
    const source = path.join(root, name); await mkdir(source); await writeFile(path.join(source, 'server.properties'), 'server-port=0\n'); await writeFile(path.join(source, 'eula.txt'), 'eula=true\n'); await writeFile(path.join(source, 'world.bin'), name);
    await app.importExisting(source, true);
  }
  const names = (await app.getState()).servers.map(s => s.name).sort(); await app.close();
  return { profile, file: path.join(profile, 'state.json'), open, names };
}

for (const [what, damage] of [['cut short', async f => writeFile(f.file, (await readFile(f.file, 'utf8')).slice(0, 200))], ['full of zeros', f => writeFile(f.file, Buffer.alloc(900))], ['empty', f => writeFile(f.file, '')], ['gone', f => rm(f.file)]]) {
  test(`a library file that is ${what} is replaced by its last good copy`, async t => {
    const f = await library(t); await damage(f);
    const app = await f.open(), state = await app.getState();
    assert.deepEqual(state.servers.map(s => s.name).sort(), f.names); assert.equal(app.openedFromCopy, true);
    const { server } = state; assert.equal(await readFile(path.join(server.serverDir, 'world.bin'), 'utf8'), server.name);
    await app.createSnapshot(); await app.close();
    assert.equal(JSON.parse(await readFile(f.file, 'utf8')).servers.length, 2, 'the file is whole again');
    const kept = (await readdir(f.profile)).filter(name => name.startsWith('state.json.damaged-'));
    assert.equal(kept.length, what === 'gone' ? 0 : 1, 'the damaged file is kept for a look');
    const again = await f.open(); assert.equal(again.openedFromCopy, false);
  });
}

test('the copy is never older than the last change', async t => {
  const f = await library(t); let app = await f.open();
  const first = (await app.getState()).server; await app.renameServer(first.id, 'Renamed'); await app.close();
  await writeFile(f.file, 'x'); app = await f.open();
  assert.ok((await app.getState()).servers.some(s => s.name === 'Renamed'));
});

test('with both files damaged, or a file from a newer version, the app still refuses and changes nothing', async t => {
  const f = await library(t), good = await readFile(f.file, 'utf8'), copy = path.join(f.profile, 'state.last-good.json');
  await writeFile(f.file, JSON.stringify({ ...JSON.parse(good), version: 3 }));
  await assert.rejects(f.open(), /unsupported version/); assert.equal(JSON.parse(await readFile(f.file, 'utf8')).version, 3);
  await writeFile(f.file, '{'); await writeFile(copy, '{');
  await assert.rejects(f.open(), /not valid JSON/); assert.equal(await readFile(f.file, 'utf8'), '{');
  await writeFile(f.file, good); await f.open();
});
