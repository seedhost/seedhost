import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { beginModInstall, assertModInstallComplete } from '../dist/src/core/mod-transaction.js';
import { repairModInstall } from '../dist/src/core/mod-install.js';
import { writeModIndex } from '../dist/src/core/mod-index.js';
import { modsDirectory } from '../dist/src/core/mods.js';

for (const [loader, kind] of [['fabric', 'server'], ['fabric', 'client'], ['paper', 'server']]) {
  test(`repairing an interrupted ${loader} ${kind} install never replaces a previously parked jar`, async t => {
    const world = await mkdtemp(path.join(process.env.TMPDIR, 'mod-repair-'));
    t.after(() => rm(world, { recursive: true, force: true, maxRetries: 5 }));
    const active = modsDirectory(world, kind, loader);
    const parked = path.join(world, 'mods-turned-off', kind === 'client' ? 'client' : '');
    await mkdir(active);
    await mkdir(parked, { recursive: true });
    await writeModIndex(world, { version: 1, target: { loader, gameVersion: '1.21.1' }, mods: [] });
    const name = 'lighting.jar';
    await writeFile(path.join(parked, name), 'previously disabled');
    for (const marker of ['unfinished build two', 'unfinished build three']) {
      await beginModInstall(world, [{ kind, name }]);
      await writeFile(path.join(active, name), marker);
      await assert.rejects(assertModInstallComplete(world), /interrupted/);
      const moved = await repairModInstall(world);
      assert.equal(await readFile(path.join(parked, name), 'utf8'), 'previously disabled');
      assert.equal(await readFile(path.join(parked, moved[0]), 'utf8'), marker);
      assert.deepEqual(await readdir(active), []);
      await assertModInstallComplete(world);
      assert.equal(await repairModInstall(world), null);
    }
    const bytes = await Promise.all((await readdir(parked)).map(file => readFile(path.join(parked, file), 'utf8')));
    assert.deepEqual(bytes.sort(), ['previously disabled', 'unfinished build three', 'unfinished build two']);
  });
}

test('a refused move keeps the repair marker and both copies until retry', async t => {
  const world = await mkdtemp(path.join(process.env.TMPDIR, 'mod-retry-'));
  t.after(() => rm(world, { recursive: true, force: true, maxRetries: 5 }));
  const active = path.join(world, 'mods', 'lighting.jar'), parked = path.join(world, 'mods-turned-off');
  await mkdir(path.dirname(active));
  await writeFile(parked, 'unrelated');
  await writeModIndex(world, { version: 1, target: { loader: 'fabric', gameVersion: '1.21.1' }, mods: [] });
  await beginModInstall(world, [{ kind: 'server', name: 'lighting.jar' }]);
  await writeFile(active, 'interrupted');
  await assert.rejects(repairModInstall(world));
  await assert.rejects(assertModInstallComplete(world), /interrupted/);
  assert.equal(await readFile(active, 'utf8'), 'interrupted');
  assert.equal(await readFile(parked, 'utf8'), 'unrelated');
  await rm(parked);
  assert.deepEqual(await repairModInstall(world), ['lighting.jar']);
  assert.equal(await readFile(path.join(parked, 'lighting.jar'), 'utf8'), 'interrupted');
});
