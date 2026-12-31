import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { adoptInstalledMods, readModIndex, writeModIndex, sourceMatches } from '../dist/src/core/mod-index.js';
import { fakeModrinth, fabricServerDir, modJar } from './fabric-fixtures.mjs';

for (const mode of ['target changed', 'file replaced', 'another record added', 'normal']) {
  test(`adopting a manual jar during a delayed project lookup: ${mode}`, async t => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'mod-adopt-'));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const dir = await fabricServerDir(root, path.join(root, 'mods-a'));
    const index = await readModIndex(dir);
    const projects = [];
    for (const slug of ['light', 'trees']) projects.push({ id: slug + '123', slug, title: slug,
      versions: [{ id: slug + 'v01', number: '1', bytes: await modJar(root, { id: slug, name: slug }) }] });
    const { client } = await fakeModrinth(t, projects);
    const manual = path.join(dir, 'mods', 'chosen.jar');
    await fs.writeFile(manual, projects[0].versions[0].bytes);
    let interrupted = false;
    client.projects = async ids => {
      if (!interrupted) {
        interrupted = true;
        if (mode === 'target changed') await writeModIndex(dir, { ...index, target: { loader: 'fabric', gameVersion: '26.5' } });
        if (mode === 'file replaced') await fs.writeFile(manual, projects[1].versions[0].bytes);
        if (mode === 'another record added') {
          await fs.writeFile(path.join(dir, 'mods', 'other.jar'), projects[1].versions[0].bytes);
          await adoptInstalledMods(dir, client);
        }
      }
      return projects.filter(p => ids.includes(p.id));
    };
    await adoptInstalledMods(dir, client);
    const disk = await readModIndex(dir);
    t.diagnostic(`${mode}: target=${disk.target.gameVersion}, records=${disk.mods.map(m => m.source.projectId)}`);
    assert.ok(interrupted);
    if (mode === 'target changed') assert.equal(disk.target.gameVersion, '26.5');
    if (mode === 'another record added') assert.equal(disk.mods.length, 2);
    if (mode === 'normal') assert.equal(disk.mods.length, 1);
    for (const m of disk.mods) assert.ok(await sourceMatches(dir, m));
    await adoptInstalledMods(dir, client);
    const fresh = await readModIndex(dir);
    const chosen = fresh.mods.find(m => m.name === 'chosen.jar');
    assert.equal(chosen.source.projectId, mode === 'file replaced' ? 'trees123' : 'light123');
    assert.equal(chosen.source.gameVersion, fresh.target.gameVersion);
    assert.ok(await sourceMatches(dir, chosen));
  });
}

test('a short install-journal write is caught before publishing even one jar; repair permits retry', async t => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'intent-short-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const { addModBatch } = await import('../dist/src/core/mods.js');
  const { repairModInstall, assertModInstallComplete } = await import('../dist/src/core/mod-install.js');
  const { MOD_INSTALL_FENCE_FILE } = await import('../dist/src/core/mod-transaction.js');
  const dir = await fabricServerDir(root, path.join(root, 'world'));
  const source = path.join(root, 'mine.jar');
  const bytes = await modJar(root, { id: 'mine', name: 'Mine' });
  await fs.writeFile(source, bytes);
  const add = () => addModBatch(dir, [{ kind: 'server', source }]);
  const open = fs.open;
  let injected = false;
  fs.open = async (name, ...args) => {
    const handle = await open(name, ...args);
    if (name === path.join(dir, MOD_INSTALL_FENCE_FILE) && args[0] === 'wx') {
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async text => { injected = true; await write(text.slice(0, 10)); };
    }
    return handle;
  };
  syncBuiltinESMExports();
  try { await assert.rejects(add(), /interrupted|repair/); }
  finally { fs.open = open; syncBuiltinESMExports(); }
  assert.ok(injected);
  await assert.rejects(assertModInstallComplete(dir), /interrupted/);
  const active = await fs.readdir(path.join(dir, 'mods'));
  t.diagnostic(`JARs published behind unreadable journal: ${active.length}`);
  assert.deepEqual(active, []);
  assert.deepEqual(await repairModInstall(dir), []);
  await add();
  assert.ok((await fs.readFile(path.join(dir, 'mods', 'mine.jar'))).equals(bytes));
  await assertModInstallComplete(dir);
});

test('a short staged index write does not destroy the previous target; the write can be retried', async t => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'index-write-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const initial = { version: 1, target: { loader: 'fabric', gameVersion: '26.3' }, mods: [] };
  const next = { ...initial, target: { ...initial.target, gameVersion: '26.4' } };
  await writeModIndex(root, initial);
  const open = fs.open;
  let injected = false;
  fs.open = async (name, ...args) => {
    const handle = await open(name, ...args);
    if (path.basename(name).startsWith('seedhost-mods.json.') && name.endsWith('.tmp')) {
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async text => { injected = true; await write(text.slice(0, 10)); };
    }
    return handle;
  };
  syncBuiltinESMExports();
  let result;
  try { result = await writeModIndex(root, next).catch(error => error); }
  finally { fs.open = open; syncBuiltinESMExports(); }
  assert.ok(injected);
  t.diagnostic(`index write=${result?.message ?? 'success'}, bytes=${(await fs.stat(path.join(root, 'seedhost-mods.json'))).size}`);
  assert.ok(result instanceof Error);
  assert.deepEqual(await readModIndex(root), initial);
  assert.deepEqual(await fs.readdir(root), ['seedhost-mods.json']);
  await writeModIndex(root, next);
  assert.deepEqual(await readModIndex(root), next);
});

test('a target change while the staged index is flushing must not be overwritten', async t => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'index-conflict-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const initial = { version: 1, target: { loader: 'fabric', gameVersion: '26.3' }, mods: [] };
  const later = { ...initial, target: { ...initial.target, gameVersion: '26.5' } };
  const next = { ...initial, target: { ...initial.target, gameVersion: '26.4' } };
  await writeModIndex(root, initial);
  const open = fs.open;
  let injected = false;
  fs.open = async (name, ...args) => {
    const handle = await open(name, ...args);
    if (!injected && path.basename(name).startsWith('seedhost-mods.json.') && name.endsWith('.tmp')) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { await sync(); injected = true; await writeModIndex(root, later); };
    }
    return handle;
  };
  syncBuiltinESMExports();
  let result;
  try { result = await writeModIndex(root, next).catch(error => error); }
  finally { fs.open = open; syncBuiltinESMExports(); }
  assert.ok(injected);
  t.diagnostic(`target after late change=${(await readModIndex(root)).target.gameVersion}, receipt=${result?.message ?? 'applied'}`);
  assert.ok(result instanceof Error);
  assert.deepEqual(await readModIndex(root), later);
  await writeModIndex(root, next);
  assert.deepEqual(await readModIndex(root), next);
});
