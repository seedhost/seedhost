import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { installRustPluginFromFile, installRustPluginFromSource, pluginConfigHash,
  readRustPluginConfig, setRustPluginEnabled, writeRustPluginConfig } from '../dist/src/core/rust-plugins.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'r5a2-plugin-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const world = path.join(root, 'server');
  const active = path.join(world, 'oxide/plugins/Lights.cs'), disabled = path.join(world, 'oxide/plugins-disabled/Lights.cs');
  const settings = path.join(world, 'oxide/config/Lights.json');
  await installRustPluginFromSource(world, 'Lights', '// current');
  await setRustPluginEnabled(world, 'Lights', false);
  const original = '{ "count" : 1, "label" : "old" }\n';
  await writeRustPluginConfig(world, 'Lights', original);
  const save = n => writeRustPluginConfig(world, 'Lights', JSON.stringify({count:n}), pluginConfigHash(original));
  return {root,world,active,disabled,settings,original,save};
}

async function withRename(hook, work) {
  const rename = fs.rename;
  fs.rename = (from, to) => hook(from, to, () => rename(from, to));
  syncBuiltinESMExports();
  try { return await work(); } finally { fs.rename = rename; syncBuiltinESMExports(); }
}

test('Rust enable: unrelated replacement after a failed rename is not success', async t => {
  const f = await fixture(t);
  let hit = false;
  await withRename(async(from, to, rename) => {
    if (from !== f.disabled || to !== f.active) return rename();
    hit = true;
    await fs.copyFile(from, to);
    await fs.unlink(from);
    await writeFile(to, '// foreign');
    throw Object.assign(Error('fixture rename failed'), {code:'EIO'});
  }, () => assert.rejects(setRustPluginEnabled(f.world, 'Lights', true), /rename failed|changed|verify/i));
  assert.equal(hit, true);
  assert.equal(await readFile(f.active,'utf8'), '// foreign');
});

for (const kind of ['settings', 'disabled']) {
  test(`visible plugin ${kind} replacement followed by EIO preserves the last good file`, async t => {
    const f = await fixture(t);
    const update = () => kind === 'settings' ? f.save(8) : installRustPluginFromSource(f.world, 'Lights', '// update');
    let fault = false;
    await withRename(async (from, to, rename) => {
      await rename();
      if (to === f[kind] && !fault) { fault = true; throw Object.assign(Error('post-replace failure'), {code:'EIO'}); }
    }, () => assert.rejects(update(), /post-replace failure/));
    assert.ok(fault);
    assert.equal(await readFile(f.disabled, 'utf8'), '// current');
    assert.equal(await readRustPluginConfig(f.world, 'Lights'), f.original);
    await assert.rejects(readFile(f.active), {code:'ENOENT'});
    await update();
    assert.equal(await readFile(f[kind], 'utf8'), kind === 'settings' ? '{"count":8}' : '// update');
  });
}

test('simultaneous saves from the same settings view cannot both succeed', async t => {
  const f = await fixture(t);
  let raced = false, competing;
  await withRename(async (from, to, rename) => {
    if (!raced && to === f.settings) {
      raced = true;
      competing = await f.save(5).then(() => 'saved', e => e.message);
    }
    await rename();
  }, () => f.save(3));
  assert.ok(raced);
  assert.match(competing, /changed|in progress/i);
  assert.equal(await readRustPluginConfig(f.world, 'Lights'), '{"count":3}');
});

test('invalid file encoding cannot silently transcode and replace a disabled plugin', async t => {
  const f = await fixture(t);
  const source = path.join(f.root, 'Lights.cs');
  await writeFile(source, Buffer.from([0xff, 0xfe, 47, 0, 47, 0, 98, 0]));
  await assert.rejects(installRustPluginFromFile(f.world, source), /UTF-8/i);
  assert.equal(await readFile(f.disabled, 'utf8'), '// current');
  await writeFile(source, '// café');
  assert.equal((await installRustPluginFromFile(f.world, source)).enabled, false);
  assert.equal(await readFile(f.disabled, 'utf8'), '// café');
});

test('a destination created during the final asynchronous plugin check survives activation', async t => {
  const f = await fixture(t);
  await mkdir(path.dirname(f.active), {recursive:true});
  await assert.rejects(setRustPluginEnabled(f.world, 'Lights', true, async () => {
    await writeFile(f.active, '// separate install');
  }), /changed|exists|collision/i);
  assert.equal(await readFile(f.active, 'utf8'), '// separate install');
  assert.equal(await readFile(f.disabled, 'utf8'), '// current');
});

test('invalid settings bytes cannot be replaced after a lossy preview', async t => {
  const f = await fixture(t);
  const damaged = Buffer.from([123,34,97,34,58,34,255,34,125]);
  await writeFile(f.settings, damaged);
  await assert.rejects(readRustPluginConfig(f.world, 'Lights'), /UTF-8/);
  await assert.rejects(writeRustPluginConfig(f.world, 'Lights', '{}', pluginConfigHash(damaged.toString('utf8'))), /UTF-8|changed/);
  assert.ok((await readFile(f.settings)).equals(damaged));
});

test('a disabled copy arriving during a new install is not shadowed by an active duplicate', async t => {
  const f = await fixture(t);
  const active = path.join(path.dirname(f.active), 'Moon.cs');
  const disabled = path.join(path.dirname(f.disabled), 'Moon.cs');
  const open = fs.open;
  let reached = false;
  fs.open = async (file, ...args) => {
    const handle = await open(file, ...args);
    if (!reached && file.startsWith(active + '.') && file.endsWith('.tmp')) {
      reached = true;
      await writeFile(disabled, '// independent');
    }
    return handle;
  };
  syncBuiltinESMExports();
  try { await assert.rejects(installRustPluginFromSource(f.world, 'Moon', '// attempt'), /changed|both/i); }
  finally { fs.open = open; syncBuiltinESMExports(); }
  assert.ok(reached);
  assert.equal(await readFile(disabled, 'utf8'), '// independent');
  await assert.rejects(readFile(active), {code:'ENOENT'});
  assert.equal((await installRustPluginFromSource(f.world, 'Moon', '// retry')).enabled, false);
});
