import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { copyServerSideMods, readWorldHandoff } from '../dist/src/core/world-handoff.js';
import { modJar } from './fabric-fixtures.mjs';

async function setup(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'sharing-mods-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const inbox = path.join(root, 'requests'), world = path.join(root, 'saves', 'marked');
  await mkdir(inbox);
  await mkdir(world, { recursive: true });
  await writeFile(path.join(world, 'level.dat'), 'map-131');
  async function request(mods) {
    const token = randomUUID();
    await writeFile(path.join(inbox, token + '.json'), JSON.stringify({
      format: 1, worldName: 'Marked', worldDir: world, gameVersion: '26.4', loader: 'fabric', createdAt: Date.now(), mods,
    }));
    return readWorldHandoff(inbox, token);
  }
  return { root, request };
}

test('a malformed mod list is not silently interpreted as an unmodded save', async t => {
  const { root, request } = await setup(t);
  const mod = path.join(root, 'required.jar');
  await assert.rejects(request(mod), /mod list/i);
  await assert.rejects(request({ required: mod }), /mod list/i);
  assert.deepEqual((await request([])).mods, []);
  assert.deepEqual((await request([mod, mod])).mods, [mod]);
});

test('an empty mod is not reported as installed; repairing it allows retry with the original choices', async t => {
  const { root, request } = await setup(t);
  const mod = path.join(root, 'required.jar'), output = path.join(root, 'staging');
  await writeFile(mod, '');
  const world = await request([mod]);
  await assert.rejects(copyServerSideMods(world.mods, output), /required.jar.*empty/i);
  assert.deepEqual(await readdir(output), []);
  const bytes = await modJar(root, { id: 'machines', name: 'Machines' });
  await writeFile(mod, bytes);
  assert.deepEqual(await copyServerSideMods(world.mods, output), { copied: 1, clientOnly: [], missing: [] });
  assert.ok(bytes.equals(await readFile(path.join(output, 'required.jar'))));
  assert.ok(bytes.equals(await readFile(mod)));
});

test('duplicate filenames keep distinct server mods, missing and client-only entries stay separate', async t => {
  const { root, request } = await setup(t);
  const out = path.join(root, 'server-mods');
  const jars = [];
  for (const id of ['first', 'second', 'cosmetic']) {
    const folder = path.join(root, id);
    await mkdir(folder);
    const jar = path.join(folder, 'same.jar');
    await writeFile(jar, await modJar(root, { id, name: id, environment: id === 'cosmetic' ? 'client' : '*' }));
    jars.push(jar);
  }
  const world = await request([...jars, jars[1], path.join(root, 'absent.jar')]);
  const copied = await copyServerSideMods(world.mods, out);
  assert.deepEqual(copied, { copied: 2, clientOnly: ['cosmetic'], missing: ['absent.jar'] });
  assert.ok((await readFile(jars[0])).equals(await readFile(path.join(out, 'same.jar'))));
  assert.ok((await readFile(jars[1])).equals(await readFile(path.join(out, 'same-2.jar'))));
  assert.deepEqual((await readdir(out)).sort(), ['same-2.jar', 'same.jar']);
});

for (const timing of ['before copying', 'during a later copy']) {
  test(`a mod replaced ${timing} cannot silently produce a mixed pack`, async t => {
    const { root, request } = await setup(t);
    const first = path.join(root, 'machines.jar'), second = path.join(root, 'tools.jar');
    const updated = path.join(root, 'updated.jar');
    const latest = await modJar(root, { id: 'machines', name: 'Machines', version: '2.0.0' });
    await writeFile(first, await modJar(root, { id: 'machines', name: 'Machines' }));
    await writeFile(updated, latest);
    await writeFile(second, await modJar(root, { id: 'tools', name: 'Tools' }));
    const world = await request([first, second]);
    const original = fs.copyFile;
    let changes = 0;
    fs.copyFile = async (from, ...args) => {
      if (from === (timing === 'before copying' ? first : second)) {
        await fs.rename(updated, first);
        changes++;
      }
      return original(from, ...args);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(copyServerSideMods(world.mods, path.join(root, 'staging')), /machines.jar.*changed/i);
    } finally { fs.copyFile = original; syncBuiltinESMExports(); }
    assert.equal(changes, 1);
    assert.ok((await readFile(first)).equals(latest));
    const retry = path.join(root, 'retry');
    assert.equal((await copyServerSideMods(world.mods, retry)).copied, 2);
    assert.ok((await readFile(path.join(retry, 'machines.jar'))).equals(latest));
  });
}
