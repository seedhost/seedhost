import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs, { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { defaultRustConfig, readRustConfig, writeRustConfig } from '../dist/src/core/rust-config.js';
import { wipeRustServer } from '../dist/src/core/rust-wipe.js';

async function scratch(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'rust-synthetic-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6 }));
  return root;
}

for (const mode of ['map', 'full']) {
  test(`a ${mode} wipe is not a wildcard deletion of similarly named admin files`, async t => {
    const serverDir = await scratch(t);
    const cfg = await writeRustConfig(serverDir, defaultRustConfig({ seed: 12 }));
    const world = path.join(serverDir, 'server', cfg.identity);
    const custom = ['proceduralmap.notes.txt', 'barren.screenshot.png', 'hapisisland.new-layout.json', 'savasisland.rules'];
    const game = ['proceduralmap.3500.12.1.sav', 'proceduralmap.3500.12.1.sav.1', 'barren.3500.12.1.map', 'sv.files.192.db-wal'];
    for (const f of [...custom, ...game]) await writeFile(path.join(world, f), f);
    const result = await wipeRustServer({ serverDir, mode, seed: 13 });
    assert.deepEqual(result.removedFiles, game.sort());
    for (const f of custom) assert.equal(await readFile(path.join(world, f), 'utf8'), f);
    assert.equal((await readRustConfig(serverDir)).seed, 13);
  });
}

test('a wipe cannot move save files through a redirected server parent even during rollback', async t => {
  const root = await scratch(t), serverDir = path.join(root, 'A'), other = path.join(root, 'B');
  const config = await writeRustConfig(serverDir, defaultRustConfig({ seed: 11 }));
  await writeRustConfig(other, { ...config, seed: 12 });
  const world = path.join(other, 'server', config.identity);
  await writeFile(path.join(world, 'map.sav'), 'B');
  await rm(path.join(serverDir, 'server'), { recursive: true });
  await symlink(path.join(other, 'server'), path.join(serverDir, 'server'), process.platform === 'win32' ? 'junction' : 'dir');
  const old = await fs.stat(path.join(world, 'cfg/server.cfg'), { bigint: true });
  let moved = 0;
  const { rename } = fs;
  fs.rename = async (from, to, ...args) => {
    if (path.basename(from) === 'map.sav' || path.basename(to) === 'server.cfg') moved++;
    return rename(from, to, ...args);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(wipeRustServer({ serverDir, mode: 'map', seed: 14 }), /link|folder|directory/i); }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  assert.equal(moved, 0);
  assert.equal((await fs.stat(path.join(world, 'cfg/server.cfg'), { bigint: true })).ino, old.ino);
  assert.equal(await readFile(path.join(world, 'map.sav'), 'utf8'), 'B');
  assert.equal((await readRustConfig(serverDir)).seed, 11);
});

test('a wipe rolls back the moved saves without undoing a concurrent cfg edit', async t => {
  const serverDir = await scratch(t);
  const cfg = await writeRustConfig(serverDir, defaultRustConfig({ seed: 13 }));
  const world = path.join(serverDir, 'server', cfg.identity);
  const rules = path.join(world, 'cfg/server.cfg');
  const map = path.join(world, 'map.sav');
  await writeFile(map, 'old map');
  const { rename } = fs;
  let edited = false;
  fs.rename = async (from, to, ...args) => {
    await rename(from, to, ...args);
    if (to === path.join(serverDir, 'seedhost-rust.json') && !edited) {
      edited = true;
      await fs.appendFile(rules, 'server.radiation false\n');
    }
  };
  syncBuiltinESMExports();
  try { await assert.rejects(wipeRustServer({ serverDir, mode: 'full', seed: 14 }), /changed/); }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  assert.ok(edited);
  assert.equal((await readRustConfig(serverDir)).seed, 13);
  assert.equal(await readFile(map, 'utf8'), 'old map');
  assert.match(await readFile(rules, 'utf8'), /server\.radiation false/);
});

test('failed wipe cannot overwrite a newly created save while restoring the original', async t => {
  const serverDir = await scratch(t);
  const cfg = await writeRustConfig(serverDir, defaultRustConfig({ seed: 14 }));
  const world = path.join(serverDir, 'server', cfg.identity);
  const map = path.join(world, 'map.sav'), db = path.join(world, 'player.blueprints.5.db');
  await writeFile(map, 'old save');
  await writeFile(db, 'old blueprint');
  const failure = await wipeRustServer({ serverDir, mode: 'full', seed: 15 }, async () => {
    await writeFile(map, 'new save');
    throw Error('Interrupted final save');
  }).then(() => null, error => error);
  assert.ok(failure);
  assert.equal(await readFile(map, 'utf8'), 'new save');
  assert.equal(await readFile(db, 'utf8'), 'old blueprint');
  assert.equal((await readRustConfig(serverDir)).seed, 14);
  const stage = (await readdir(serverDir)).find(name => name.startsWith('.seedhost-rust-wipe-'));
  assert.ok(stage && failure.message.includes(stage));
  assert.equal(await readFile(path.join(serverDir, stage, 'map.sav'), 'utf8'), 'old save');
});
