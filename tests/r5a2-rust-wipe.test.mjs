import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs, { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { defaultRustConfig, readRustConfig, writeRustConfig, RUST_CONFIG_FILE } from '../dist/src/core/rust-config.js';
import { wipeRustServer } from '../dist/src/core/rust-wipe.js';

async function fixture(t) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'r5a2-wipe-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const config = await writeRustConfig(dir, defaultRustConfig({ hostname: 'Pier', seed: 11 }));
  const world = path.join(dir, 'server', config.identity);
  const map = path.join(world, 'bay.sav'), db = path.join(world, 'player.blueprints.5.db');
  const json = path.join(dir, RUST_CONFIG_FILE), cfg = path.join(world, 'cfg/server.cfg');
  await writeFile(map, 'save 11');
  await writeFile(db, 'blueprints 11');
  const intact = async () => {
    assert.equal(await readFile(map, 'utf8'), 'save 11');
    assert.equal(await readFile(db, 'utf8'), 'blueprints 11');
  };
  const wipe = commit => wipeRustServer({ serverDir: dir, mode: 'full', seed: 22 }, commit);
  return { dir, config, map, db, json, cfg, intact, wipe };
}

async function whileStaging(f, action) {
  const rename = fs.rename;
  let fired = false;
  fs.rename = async (from, to) => {
    await rename(from, to);
    if (from === f.db && !fired) { fired = true; await action(); }
  };
  syncBuiltinESMExports();
  try { return await f.wipe(); } finally { fs.rename = rename; syncBuiltinESMExports(); assert.ok(fired); }
}

test('an ambiguous staging error after moving a database never deletes that database', async t => {
  const f = await fixture(t);
  await assert.rejects(whileStaging(f, () => { throw Object.assign(Error('move EIO'), { code: 'EIO' }); }), /move EIO/);
  await f.intact();
  assert.equal((await readRustConfig(f.dir)).seed, 11);
  assert.deepEqual((await f.wipe()).removedFiles, ['bay.sav', 'player.blueprints.5.db']);
});

test('a settings change during map staging cancels the wipe without reverting that save', async t => {
  const f = await fixture(t);
  await assert.rejects(whileStaging(f, () => writeRustConfig(f.dir, { ...f.config, hostname: 'Pier revised' })), /changed/i);
  await f.intact();
  const after = await readRustConfig(f.dir);
  assert.deepEqual([after.hostname, after.seed], ['Pier revised', 11]);
  assert.match(await readFile(f.cfg, 'utf8'), /Pier revised/);
  const retry = await f.wipe();
  assert.deepEqual([retry.config.hostname, retry.config.seed], ['Pier revised', 22]);
});

test('an interrupted final wipe revision restores original files without undoing a manual edit', async t => {
  const f = await fixture(t);
  const edited = (await readFile(f.cfg, 'utf8')) + 'server.radiation false\n';
  await assert.rejects(f.wipe(async () => {
    await writeFile(f.cfg, edited);
    throw Error('revision not saved');
  }), /revision not saved|changed/i);
  await f.intact();
  assert.equal((await readRustConfig(f.dir)).seed, 11);
  assert.equal(await readFile(f.cfg, 'utf8'), edited);
});
