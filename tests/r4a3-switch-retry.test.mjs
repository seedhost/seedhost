import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { applyPreparedServerUpgrade } from '../dist/src/core/server-upgrade.js';
import { readModIndex, writeModIndex } from '../dist/src/core/mod-index.js';

const profile = { executable: process.execPath, args: ['-Xmx2G', '-jar', 'server.jar', 'nogui'], startTimeoutSeconds: 90, stopTimeoutSeconds: 60 };
const before = { loader: 'fabric', gameVersion: '1.21.1' }, after = { loader: 'paper', gameVersion: '1.21.4' };
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'upgrade-cross-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const server = path.join(root, 'server'), prepared = path.join(root, 'prepared');
  const put = async (dir, name, text) => {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), text);
  };
  for (const [dir, value] of [[server, 'old'], [prepared, 'new']]) {
    await put(dir, 'server.jar', value);
    await put(dir, 'libraries/library.jar', `${value} lib`);
  }
  const keep = ['world/level.dat', 'mods/map.jar', 'mods-turned-off/map.jar', 'seedhost-client-mods/map.jar', 'plugins/map.jar', 'config/tuning.json'];
  for (const name of keep) await put(server, name, `my ${name}`);
  await writeModIndex(server, { version: 1, target: before, mods: [] });
  const apply = () => applyPreparedServerUpgrade(server, profile, { sourceDir: prepared, profile, ...after, assertSource: async () => {} });
  const verify = async version => {
    assert.equal(await fs.readFile(path.join(server, 'server.jar'), 'utf8'), version);
    assert.equal(await fs.readFile(path.join(server, 'libraries', 'library.jar'), 'utf8'), `${version} lib`);
    assert.deepEqual((await readModIndex(server)).target, version === 'old' ? before : after);
    for (const name of keep) assert.equal(await fs.readFile(path.join(server, name), 'utf8'), `my ${name}`);
    assert.deepEqual((await fs.readdir(server)).filter(x => x.startsWith('.seedhost-upgrade-')), []);
  };
  return { server, prepared, apply, verify, put, keep };
}

for (const mode of ['old file moved', 'old folder moved', 'index acknowledgement', 'wrong launcher bytes', 'wrong library bytes', 'ordinary copy error', 'normal']) {
  test(`version swap remains coherent and retryable after ${mode}`, async t => {
    const { server, prepared, apply, verify } = await fixture(t);
    const { rename, copyFile } = fs;
    let fired = false;
    const failure = () => { fired = true; throw Object.assign(Error('fixture I/O interruption'), { code: 'EIO' }); };
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (fired) return;
      if (mode === 'old file moved' && from === path.join(server, 'server.jar')) failure();
      if (mode === 'old folder moved' && from === path.join(server, 'libraries')) failure();
      if (mode === 'index acknowledgement' && to === path.join(server, 'seedhost-mods.json')) failure();
    };
    fs.copyFile = async (from, to, ...args) => {
      if (mode === 'ordinary copy error' && from === path.join(prepared, 'server.jar')) failure();
      await copyFile(from, to, ...args);
      if (mode === 'wrong launcher bytes' && from === path.join(prepared, 'server.jar')) { fired = true; await fs.writeFile(to, 'bad'); }
      if (mode === 'wrong library bytes' && from === path.join(prepared, 'libraries', 'library.jar')) { fired = true; await fs.writeFile(to, 'bad lib'); }
    };
    syncBuiltinESMExports();
    let result;
    try { result = await apply().catch(error => error); }
    finally { fs.rename = rename; fs.copyFile = copyFile; syncBuiltinESMExports(); }
    const bytes = async name => fs.readFile(path.join(server, name), 'utf8').catch(error => error.code);
    t.diagnostic(`receipt=${result.message || 'success'}, jar=${await bytes('server.jar')}, lib=${await bytes('libraries/library.jar')}, target=${(await readModIndex(server)).target.loader}`);
    if (mode !== 'normal') assert.ok(fired);
    if (mode === 'normal' || mode === 'index acknowledgement' && !(result instanceof Error)) assert.deepEqual(result.args, profile.args);
    else {
      assert.ok(result instanceof Error);
      await verify('old');
      await apply();
    }
    await verify('new');
  });
}

test('a later replacement of a set-aside launcher is not deleted while handling a source error', async t => {
  const { server, prepared } = await fixture(t);
  let calls = 0;
  const assertSource = async () => {
    if (++calls === 2) {
      await fs.writeFile(path.join(server, 'server.jar'), 'user B', { flag: 'wx' });
      throw Error('fixture source refused');
    }
  };
  const result = await applyPreparedServerUpgrade(server, profile, { sourceDir: prepared, profile, ...after, assertSource }).catch(error => error);
  assert.equal(calls, 2);
  assert.ok(result instanceof Error);
  assert.equal(await fs.readFile(path.join(server, 'server.jar'), 'utf8'), 'user B');
  const kept = (await fs.readdir(server)).find(name => name.startsWith('.seedhost-upgrade-rollback-'));
  assert.ok(kept && result.message.includes(kept));
  assert.equal(await fs.readFile(path.join(server, kept, 'server.jar'), 'utf8'), 'old');
  assert.equal(await fs.readFile(path.join(server, 'libraries', 'library.jar'), 'utf8'), 'old lib');
});

test('loader staging cannot replace existing map, mod, disabled, plugin, player or config trees', async t => {
  const { prepared, apply, verify, keep, put } = await fixture(t);
  for (const name of keep) await put(prepared, name, 'installer default');
  const result = await apply().catch(error => error);
  t.diagnostic(`extra loader data: ${result.message || 'accepted'}`);
  if (result instanceof Error) {
    await verify('old');
    for (const name of keep) await fs.rm(path.join(prepared, name.split('/')[0]), { recursive: true });
    await apply();
  }
  await verify('new');
});

for (const name of ['server.jar', 'libraries/library.jar', 'libraries/later.jar']) {
  test(`version rollback must not delete a later edit inside ${name}`, async t => {
    const { server, apply } = await fixture(t);
    const { rename } = fs;
    let injected = false;
    fs.rename = async (from, to) => {
      if (to !== path.join(server, 'seedhost-mods.json')) return rename(from, to);
      await fs.writeFile(path.join(server, name), 'add');
      injected = true;
      throw Error('fixture index refused');
    };
    syncBuiltinESMExports();
    let result;
    try { result = await apply().catch(error => error); }
    finally { fs.rename = rename; syncBuiltinESMExports(); }
    const kept = (await fs.readdir(server)).find(n => n.startsWith('.seedhost-upgrade-rollback-'));
    const current = await fs.readFile(path.join(server, name), 'utf8').catch(error => error.code);
    t.diagnostic(`injected=${injected}, disk=${current}, report=${result.message}`);
    assert.ok(injected && result instanceof Error);
    assert.equal(current, 'add');
    assert.ok(kept && result.message.includes(kept));
    const library = name.startsWith('libraries/');
    const saved = path.join(server, kept, library ? 'libraries/library.jar' : 'server.jar');
    assert.equal(await fs.readFile(saved, 'utf8'), library ? 'old lib' : 'old');
    assert.deepEqual((await readModIndex(server)).target, before);
  });
}

test('a concurrent target change during a version swap cancels the stale switch', async t => {
  const { server, prepared, verify, apply } = await fixture(t);
  let calls = 0;
  const other = { version: 1, target: { loader: 'fabric', gameVersion: '1.21.2' }, mods: [] };
  const assertSource = async () => { if (++calls === 2) await writeModIndex(server, other); };
  const result = await applyPreparedServerUpgrade(server, profile, { sourceDir: prepared, profile, ...after, assertSource }).catch(error => error);
  t.diagnostic(`later target=${(await readModIndex(server)).target.gameVersion}, result=${result.message || 'applied'}`);
  assert.ok(result instanceof Error);
  assert.deepEqual(await readModIndex(server), other);
  await writeModIndex(server, { ...other, target: before });
  await verify('old');
  await apply();
  await verify('new');
});
