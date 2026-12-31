import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { renameSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { copyClosedWorld, readWorldHandoff } from '../dist/src/core/world-handoff.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'world-sharing-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const world = path.join(root, 'saves', 'Season A'), requests = path.join(root, 'requests');
  await mkdir(world, { recursive: true });
  await mkdir(requests);
  const level = path.join(world, 'level.dat');
  await writeFile(level, 'map-A');
  const send = async changes => {
    const id = randomUUID();
    const request = { format: 1, worldDir: world, worldName: 'Season A', createdAt: Date.now(), gameVersion: '1.21.1', loader: 'fabric', mods: [], ...changes };
    await writeFile(path.join(requests, id + '.json'), JSON.stringify(request));
    return id;
  };
  return { root, world, level, requests, send };
}

for (const change of ['replace', 'rewrite']) {
  test(`world copy catches a same-size ${change} preserving the old timestamp at final progress`, async t => {
    const { root, world, level } = await fixture(t);
    const time = new Date('2024-01-01T00:00:00Z');
    await utimes(level, time, time);
    await writeFile(path.join(world, 'inventory.dat'), 'marker');
    let edits = 0;
    const copy = copyClosedWorld(world, path.join(root, 'first'), (done, total) => {
      if (done.files !== total.files) return;
      edits++;
      if (change === 'replace') renameSync(level, path.join(root, 'previous.dat'));
      writeFileSync(level, 'map-B');
      utimesSync(level, time, time);
    });
    await assert.rejects(copy, /still open|changed/i);
    assert.equal(edits, 1);
    assert.equal(await readFile(level, 'utf8'), 'map-B');
    await copyClosedWorld(world, path.join(root, 'retry'));
    assert.equal(await readFile(path.join(root, 'retry', 'level.dat'), 'utf8'), 'map-B');
  });
}

test('a handoff with empty level.dat stays retryable instead of presenting an empty save', async t => {
  const { requests, send, level } = await fixture(t);
  await writeFile(level, '');
  const id = await send();
  await assert.rejects(readWorldHandoff(requests, id), /level.dat|incomplete/i);
  assert.deepEqual(await readdir(requests), [id + '.json']);
  await writeFile(level, 'restored');
  assert.equal((await readWorldHandoff(requests, await send())).worldName, 'Season A');
});

for (const problem of ['empty', 'missing', 'replaced by a link']) {
  test(`the selected save is ${problem} before copy: do not stage a different or incomplete map`, async t => {
    const { root, world, requests, send, level } = await fixture(t);
    const selected = await readWorldHandoff(requests, await send());
    if (problem === 'empty') await writeFile(level, '');
    if (problem === 'missing') await rm(level);
    if (problem === 'replaced by a link') {
      const parked = path.join(root, 'elsewhere');
      await rename(world, parked);
      await symlink(parked, world, process.platform === 'win32' ? 'junction' : 'dir');
    }
    const target = path.join(root, 'staging');
    await assert.rejects(copyClosedWorld(selected.worldDir, target), /level.dat|incomplete|link|folder/i);
    await assert.rejects(readdir(target), { code: 'ENOENT' });
    if (problem === 'replaced by a link') assert.equal(await readFile(level, 'utf8'), 'map-A');
  });
}

test('a save changed since the companion sent its request must be shared again with the new rules', async t => {
  const { requests, send, level } = await fixture(t);
  const now = Date.now(), old = new Date(now - 120_000);
  await utimes(level, old, old);
  const stale = await send({ createdAt: now - 60_000, gameMode: 'creative', difficulty: 'peaceful' });
  assert.equal((await readWorldHandoff(requests, stale, now)).gameMode, 'creative');
  await writeFile(level, 'map-B');
  await assert.rejects(readWorldHandoff(requests, stale), /changed.*Minecraft.*again/i);
  const fresh = await send({ gameMode: 'survival', difficulty: 'hard' });
  const next = await readWorldHandoff(requests, fresh);
  assert.equal(next.gameMode, 'survival');
  assert.equal(next.difficulty, 'hard');
  assert.equal(await readFile(level, 'utf8'), 'map-B');
});
