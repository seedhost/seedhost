import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs, { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import {
  installRustPluginFromSource, installRustPluginFromFile, listRustPlugins, setRustPluginEnabled,
  readRustPluginConfig, writeRustPluginConfig, removeRustPlugin,
} from '../dist/src/core/rust-plugins.js';

async function scratch(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'rust-synthetic-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6 }));
  return root;
}

async function disabled(t) {
  const root = await scratch(t);
  const world = path.join(root, 'world');
  const active = path.join(world, 'oxide/plugins/Lights.cs');
  const parked = path.join(world, 'oxide/plugins-disabled/Lights.cs');
  const source = path.join(root, 'Lights.cs');
  await writeFile(source, '// chosen update');
  await installRustPluginFromSource(world, 'Lights', '// original');
  await writeRustPluginConfig(world, 'Lights', '{"intensity": 5}');
  await setRustPluginEnabled(world, 'Lights', false);
  return { world, active, parked, source };
}

test('failed Add .cs replacement preserves the disabled file, settings and a clean retry', async t => {
  const { world, active, parked, source } = await disabled(t);
  const { rename } = fs;
  fs.rename = async (from, to, ...rest) => {
    if (to === active || to === parked) throw Object.assign(Error('Injected full drive'), { code: 'ENOSPC' });
    return rename(from, to, ...rest);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(installRustPluginFromFile(world, source), /full drive/); }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  assert.equal(await readFile(parked, 'utf8'), '// original');
  assert.deepEqual(await readdir(path.dirname(active)), []);
  assert.deepEqual(await readdir(path.dirname(parked)), ['Lights.cs']);
  const result = await installRustPluginFromFile(world, source);
  assert.equal(result.enabled, false);
  assert.equal(JSON.parse(await readRustPluginConfig(world, 'Lights')).intensity, 5);
  assert.equal(await readFile(source, 'utf8'), '// chosen update');
});

test('updating a disabled plugin does not re-enable it; explicit enable and an active update still work', async t => {
  const { world, active, parked, source } = await disabled(t);
  const updated = await installRustPluginFromFile(world, source);
  assert.equal(updated.enabled, false);
  assert.equal(await readFile(parked, 'utf8'), '// chosen update');
  assert.deepEqual((await listRustPlugins(world)).map(p => [p.enabled, p.hasConfig]), [[false, true]]);
  await setRustPluginEnabled(world, 'Lights', true);
  const newer = await installRustPluginFromSource(world, 'Lights', '// next update');
  assert.equal(newer.enabled, true);
  assert.equal(await readFile(active, 'utf8'), '// next update');
  assert.deepEqual(await readdir(path.dirname(parked)), []);
});

for (const [action, execute] of [
  ['enable', world => setRustPluginEnabled(world, 'Lights', true)],
  ['disable', world => setRustPluginEnabled(world, 'Lights', false)],
  ['replace', world => installRustPluginFromSource(world, 'Lights', '// replacement')],
  ['remove', world => removeRustPlugin(world, 'Lights')],
]) {
  test(`${action} must refuse conflicting copies rather than erase the other plugin`, async t => {
    const { world, active, parked } = await disabled(t);
    await writeFile(active, '// second copy');
    await assert.rejects(execute(world), /both|two|conflict/i);
    assert.equal(await readFile(active, 'utf8'), '// second copy');
    assert.equal(await readFile(parked, 'utf8'), '// original');
  });
}

test('a non-file at the requested toggle destination is not an already-enabled plugin', async t => {
  const world = await scratch(t);
  await mkdir(path.join(world, 'oxide/plugins/Lights.cs'), { recursive: true });
  await assert.rejects(setRustPluginEnabled(world, 'Lights', true), /ordinary file|regular file/i);
});

for (const [label, content] of [
  ['large numeric identifiers', '{"member":9007199254740993,"factor":1e400}'],
  ['compact JSON near the reader limit', '[' + '0,'.repeat(260000) + '1]'],
]) {
  test(`saving ${label} is readable without altering values`, async t => {
    const world = await scratch(t);
    await writeRustPluginConfig(world, 'Lights', content);
    const saved = await readRustPluginConfig(world, 'Lights');
    assert.ok(saved.replace(/\s/g, '') === content, 'precision or size lost');
    await assert.rejects(writeRustPluginConfig(world, 'Lights', '{broken'));
    assert.ok(await readRustPluginConfig(world, 'Lights') === saved);
  });
}

for (const [label, action] of [
  ['install', world => installRustPluginFromSource(world, 'Lights', '// new')],
  ['list', world => listRustPlugins(world)],
  ['disable', world => setRustPluginEnabled(world, 'Lights', false)],
  ['remove', world => removeRustPlugin(world, 'Lights')],
  ['save', world => writeRustPluginConfig(world, 'Lights', '{"x":1}')],
  ['read', world => readRustPluginConfig(world, 'Lights')],
]) {
  test(`${label} refuses a redirected Oxide folder belonging to another world`, async t => {
    const root = await scratch(t), world = path.join(root, 'A'), other = path.join(root, 'B');
    await mkdir(world);
    await installRustPluginFromSource(other, 'Lights', '// belongs to B');
    await writeRustPluginConfig(other, 'Lights', '{"x":2}');
    await symlink(path.join(other, 'oxide'), path.join(world, 'oxide'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(action(world), /directory|folder|link/i);
    assert.equal(await readFile(path.join(other, 'oxide/plugins/Lights.cs'), 'utf8'), '// belongs to B');
    assert.equal(JSON.parse(await readRustPluginConfig(other, 'Lights')).x, 2);
  });
}

test('an unreadable disabled path is not absence and must not activate a second copy', async t => {
  const { world, active, parked } = await disabled(t);
  const { lstat } = fs;
  fs.lstat = async (file, ...rest) => {
    if (file === parked) throw Object.assign(Error('Inspection refused'), { code: 'EACCES' });
    return lstat(file, ...rest);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(installRustPluginFromSource(world, 'Lights', '// new'), /Inspection refused/); }
  finally { fs.lstat = lstat; syncBuiltinESMExports(); }
  assert.equal(await readFile(parked, 'utf8'), '// original');
  await assert.rejects(readFile(active), { code: 'ENOENT' });
});

test('a new destination copy created during plugin activation is never overwritten', async t => {
  const { world, active, parked } = await disabled(t);
  const { mkdir } = fs;
  let injected = false;
  fs.mkdir = async (dir, ...args) => {
    const output = await mkdir(dir, ...args);
    if (!injected && dir === path.dirname(active)) {
      injected = true;
      await writeFile(active, '// installed separately');
    }
    return output;
  };
  syncBuiltinESMExports();
  try { await assert.rejects(setRustPluginEnabled(world, 'Lights', true), /changed|exists|collision/i); }
  finally { fs.mkdir = mkdir; syncBuiltinESMExports(); }
  assert.ok(injected);
  assert.equal(await readFile(active, 'utf8'), '// installed separately');
  assert.equal(await readFile(parked, 'utf8'), '// original');
});
