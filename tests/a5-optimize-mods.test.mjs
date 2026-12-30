import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createSnapshot } from '../dist/src/core/snapshots.js';
import { readWorldUndo, writeWorldUndo, undoWorld } from '../dist/src/core/optimize-service.js';
import { patchOptimizationProperties } from '../dist/src/core/server-properties.js';
import { indexedMods, readModIndex, writeModIndex } from '../dist/src/core/mod-index.js';
import { modsDirectory } from '../dist/src/core/mods.js';

for (const [loader, side, edit] of [
  ['fabric', 'server', 'rename'], ['fabric', 'client', 'replace'], ['paper', 'server', 'replace'],
  ['fabric', 'client', 'other side'], ['fabric', 'server', 'unrelated'], ['fabric', 'server', 'none'],
]) {
  test(`Undo keeps later ${loader} ${side} changes in both the jar and mod index (${edit})`, async t => {
    const root = await mkdtemp(path.join(process.env.TMPDIR, 'optimizer-mod-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const world = path.join(root, 'world'), store = path.join(root, 'store');
    const target = { loader, gameVersion: '1.21.1' };
    const folder = modsDirectory(world, side, loader);
    await mkdir(folder, { recursive: true });
    const saveIndex = mods => writeModIndex(world, { version: 1, target, mods });
    const place = async (name, versionId, projectId = 'lights', kind = side) => {
      const dir = modsDirectory(world, kind, loader);
      await mkdir(dir, { recursive: true });
      const bytes = Buffer.from(`PK\x03\x04${projectId}:${versionId}`);
      await writeFile(path.join(dir, name), bytes);
      return { kind, name, source: { provider: 'modrinth', ...target, slug: projectId, title: projectId, projectId,
        versionId, versionNumber: versionId, sha512: createHash('sha512').update(bytes).digest('hex') } };
    };
    await saveIndex([]);
    const before = await createSnapshot(world, store);
    const added = await place('light.jar', 'v1');
    await saveIndex([added]);
    const rel = path.basename(folder) + '/light.jar';
    await writeWorldUndo(world, store, before.id, [rel, 'seedhost-mods.json'], { at: Date.now(), ...target,
      previousTarget: target, switchedToFabric: false, modsAdded: ['lights'], properties: {}, summary: null });
    const expected = [];
    if (edit === 'rename' || edit === 'replace') {
      await rm(path.join(folder, added.name));
      expected.push(await place(edit === 'rename' ? 'updated.jar' : added.name, 'v2'));
      await saveIndex(expected);
    } else if (edit !== 'none') {
      expected.push(edit === 'other side' ? await place('light.jar', 'v1', 'lights', 'server') : await place('other.jar', 'v1', 'other'));
      await saveIndex([added, ...expected]);
    }
    await undoWorld(world, await readWorldUndo(world), patchOptimizationProperties);
    const index = await readModIndex(world);
    for (const row of expected) assert.ok((await readFile(path.join(modsDirectory(world, row.kind, loader), row.name))).length > 0);
    if (edit !== 'replace') assert.ok(!(await readdir(folder).catch(e => { if (e.code === 'ENOENT') return []; throw e; })).includes(added.name));
    assert.deepEqual(index.mods, expected, 'later version/side must still have update metadata');
    for (const row of expected) {
      const listed = await indexedMods(world, row.kind, index);
      assert.equal(listed.find(entry => entry.name === row.name)?.source?.versionId, row.source.versionId);
    }
  });
}

test('Undo with a damaged mod list fails before removing jars, and works after the list is repaired', async t => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'undo-index-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const world = path.join(root, 'world'), store = path.join(root, 'store');
  const jar = path.join(world, 'mods', 'added.jar');
  await mkdir(path.dirname(jar), { recursive: true });
  const before = await createSnapshot(world, store);
  const target = { loader: 'fabric', gameVersion: '1.21.1' };
  await writeFile(jar, 'installed');
  await writeModIndex(world, { version: 1, target, mods: [] });
  const index = path.join(world, 'seedhost-mods.json');
  const saved = await readFile(index);
  await writeWorldUndo(world, store, before.id, ['mods/added.jar', 'seedhost-mods.json'], { at: Date.now(), ...target,
    previousTarget: null, switchedToFabric: false, modsAdded: ['added'], properties: {}, summary: null });
  await writeFile(index, '{');
  await assert.rejects(undoWorld(world, await readWorldUndo(world), patchOptimizationProperties));
  assert.equal(await readFile(jar, 'utf8'), 'installed');
  assert.equal(await readFile(index, 'utf8'), '{');
  await writeFile(index, saved);
  const retry = await undoWorld(world, await readWorldUndo(world), patchOptimizationProperties);
  assert.equal(retry.restored, 2);
  assert.equal(await readWorldUndo(world), null);
  await assert.rejects(readFile(jar), { code: 'ENOENT' });
});
