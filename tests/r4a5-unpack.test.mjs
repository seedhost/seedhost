import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import { renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { extractZip } from '../dist/src/core/server-zip.js';
import { buildZip } from './zip-fixture.mjs';

async function sample(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'unpack-ownership-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const target = path.join(root, 'output'), other = path.join(root, 'other'), archive = path.join(root, 'test.zip');
  await fs.mkdir(target);
  await fs.mkdir(other);
  const bytes = buildZip([{ name: 'world/level.dat', data: 'A-map' }, { name: 'mods/a.jar', data: 'A-mod' }]);
  await fs.writeFile(archive, bytes);
  return { target, other, archive, bytes };
}

for (const name of ['world/level.dat', 'world/other.dat', 'notes.txt']) {
  test(`ZIP rollback does not erase an intervening edit to ${name}`, async t => {
    const { target, archive, bytes } = await sample(t);
    const incoming = path.join(target, name);
    await assert.rejects(extractZip(archive, target, { onProgress(p) {
      if (p.doneFiles !== 2) return;
      writeFileSync(incoming, 'B-admin');
      throw new Error('cancel unpack');
    } }), /cancel unpack/);
    assert.equal(await fs.readFile(incoming, 'utf8'), 'B-admin');
    assert.deepEqual(await fs.readFile(archive), bytes);
    assert.ok(!(await fs.readdir(target)).includes('mods'));
  });
}

test('a file competing with an exclusive open is never deleted on EEXIST', async t => {
  const { target, archive } = await sample(t);
  const incoming = path.join(target, 'mods');
  await fs.writeFile(archive, buildZip([{ name: 'world/level.dat', data: 'A' }, { name: 'mods', data: 'A' }]));
  await assert.rejects(extractZip(archive, target, { onProgress(p) {
    if (p.doneFiles || p.doneBytes) return;
    writeFileSync(incoming, 'B-mod');
  } }));
  assert.equal(await fs.readFile(incoming, 'utf8'), 'B-mod');
  assert.deepEqual(await fs.readdir(target), ['mods']);
});

for (const mode of ['root', 'subfolder', 'rollback']) {
  test(`an unpack ${mode} redirect cannot write into or sweep another save`, async t => {
    const { target, other, archive } = await sample(t);
    await fs.writeFile(path.join(other, 'keep'), 'B-save');
    let swapped = false;
    await assert.rejects(extractZip(archive, target, { onProgress(p) {
      if (swapped || (mode === 'rollback' && p.doneFiles !== 2)) return;
      swapped = true;
      if (mode !== 'subfolder') renameSync(target, target + '-moved');
      symlinkSync(other, mode === 'subfolder' ? path.join(target, 'world') : target, 'junction');
      if (mode === 'rollback') throw Error('interrupted');
    } }), /changed|folder|interrupted|exists/i);
    assert.equal(swapped, true);
    assert.deepEqual(await fs.readdir(other), ['keep']);
    assert.equal(await fs.readFile(path.join(other, 'keep'), 'utf8'), 'B-save');
  });
}

test('interrupted extraction without competing edits leaves a clean target for retry', async t => {
  const { archive, target } = await sample(t);
  await assert.rejects(extractZip(archive, target, { onProgress(p) { if (p.doneFiles === 2) throw Error('retry'); } }), /retry/);
  assert.deepEqual(await fs.readdir(target), []);
  assert.equal((await extractZip(archive, target)).files, 2);
  assert.equal(await fs.readFile(path.join(target, 'world', 'level.dat'), 'utf8'), 'A-map');
});

test('an archive with alternate casing of a directory still extracts all non-conflicting files', async t => {
  const { target, archive } = await sample(t);
  await fs.writeFile(archive, buildZip([{ name: 'Mods/' }, { name: 'mods/a.jar', data: 'a' }, { name: 'Mods/b.jar', data: 'b' }]));
  assert.equal((await extractZip(archive, target)).files, 2);
  assert.equal(await fs.readFile(path.join(target, 'mods/a.jar'), 'utf8'), 'a');
  assert.equal(await fs.readFile(path.join(target, 'Mods/b.jar'), 'utf8'), 'b');
});

test('a ZIP replaced at the same path during unpack cannot be confirmed as the new selection', async t => {
  const { target, archive, bytes } = await sample(t);
  const next = buildZip([{ name: 'world/level.dat', data: 'B-map' }, { name: 'mods/a.jar', data: 'B-mod' }]);
  let changed = false;
  const result = await extractZip(archive, target, { onProgress() {
    if (changed) return;
    renameSync(archive, archive + '.old');
    writeFileSync(archive, next);
    changed = true;
  } }).then(() => null, e => e);
  assert.equal(changed, true);
  assert.match(result?.message ?? '', /changed/i);
  assert.deepEqual(await fs.readdir(target), []);
  assert.deepEqual(await fs.readFile(archive + '.old'), bytes);
  assert.deepEqual(await fs.readFile(archive), next);
  await extractZip(archive, target);
  assert.equal(await fs.readFile(path.join(target, 'world/level.dat'), 'utf8'), 'B-map');
});

for (const mutation of ['same-size edit', 'missing file', 'unchanged']) {
  test(`ZIP confirmation checks the staged result after progress: ${mutation}`, async t => {
    const { target, archive, bytes } = await sample(t);
    const world = path.join(target, 'world/level.dat');
    let done = false;
    const result = await extractZip(archive, target, { onProgress(p) {
      if (done || p.doneFiles !== 2) return;
      done = true;
      if (mutation === 'same-size edit') writeFileSync(world, 'B-map');
      if (mutation === 'missing file') renameSync(world, path.join(target, 'personal.dat'));
    } }).catch(e => e);
    assert.ok(done);
    assert.deepEqual(await fs.readFile(archive), bytes);
    if (mutation === 'unchanged') {
      assert.equal(result.files, 2);
      assert.equal(await fs.readFile(world, 'utf8'), 'A-map');
      return;
    }
    assert.ok(result instanceof Error, 'the first file no longer matches the selected ZIP');
    assert.match(result.message, /changed|verif|unpack/i);
    if (mutation === 'same-size edit') assert.equal(await fs.readFile(world, 'utf8'), 'B-map');
    else assert.equal(await fs.readFile(path.join(target,'personal.dat'), 'utf8'), 'A-map');
    const retry = path.join(target, '..', 'retry');
    await fs.mkdir(retry);
    await extractZip(archive, retry);
    assert.equal(await fs.readFile(path.join(retry, 'world/level.dat'),'utf8'), 'A-map');
  });
}

test('rollback preserves an edit even when file timestamps do not advance', async t => {
  const { target, archive } = await sample(t);
  const world = path.join(target, 'world/level.dat');
  const { syncBuiltinESMExports } = await import('node:module');
  const original = fs.lstat;
  let frozen;
  try {
    fs.lstat = async (name, ...args) => {
      const current = await original(name, ...args);
      if (name !== world) return current;
      return frozen ??= current;
    };
    syncBuiltinESMExports();
    await assert.rejects(extractZip(archive, target, { onProgress(p) {
      if (p.doneFiles === 2) { writeFileSync(world, 'B-map'); throw Error('cancel'); }
    } }), /cancel/);
    assert.equal(await fs.readFile(world, 'utf8'), 'B-map');
  } finally { fs.lstat = original; syncBuiltinESMExports(); }
});

for (const fault of ['short write', 'close']) test(`disk full on ${fault} leaves the unpack folder ready for retry`, async t => {
  const { target, archive } = await sample(t);
  const { syncBuiltinESMExports } = await import('node:module');
  const open = fs.open;
  const full = () => Object.assign(Error('disk full'), { code: 'ENOSPC' });
  let partial = false;
  try {
    fs.open = async (...args) => {
      const file = await open(...args);
      if (args[1] === 'wx') {
        if (fault === 'close') {
          const close = file.close.bind(file);
          file.close = async () => { await close(); partial = true; throw full(); };
          return file;
        }
        const put = file.write.bind(file);
        file.write = async (chunk, offset) => {
          if (partial) throw full();
          partial = true;
          return put(chunk, offset, 2);
        };
      }
      return file;
    };
    syncBuiltinESMExports();
    await assert.rejects(extractZip(archive, target), /Not enough space/);
  } finally { fs.open = open; syncBuiltinESMExports(); }
  assert.ok(partial);
  assert.deepEqual(await fs.readdir(target), []);
  assert.equal((await extractZip(archive, target)).files, 2);
});
