import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createNotifyCenter } from '../dist/apps/desktop/notify-center.js';

const initial = { windows: false, sound: true };
const muted = { windows: false, sound: false };
const event = { key: 'friend-request:1', kind: 'friend-request', title: 'Invitation', body: '', destination: 'friends' };

async function rig(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'r2a2-notifications-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(root, 'notifications.json');
  const deps = {
    read: () => readFile(file, 'utf8').catch(() => null),
    write: text => writeFile(file, text, 'utf8'),
    windowHidden: () => false,
    doNotDisturb: async () => false,
    playSound() { deps.sounds++; }, sounds: 0,
  };
  async function reopen() {
    const center = createNotifyCenter(deps);
    await center.load();
    return center;
  }
  const center = await reopen();
  await center.saveSettings(initial);
  return { center, deps, reopen };
}

test('explicit write failure rejects and preserves both last saved switches on disk and in memory', async t => {
  const { center, deps, reopen } = await rig(t);
  const write = deps.write;
  deps.write = async () => { throw Error('fixture disk full'); };
  await assert.rejects(center.saveSettings(muted), /disk full/);
  assert.deepEqual(center.settings(), initial);
  assert.deepEqual((await reopen()).settings(), initial);
  assert.equal((await center.post(event)).sound, true, 'best-effort dedup failure must not block alerts');
  deps.write = write;
  assert.deepEqual(await center.saveSettings(muted), muted);
  assert.deepEqual((await reopen()).settings(), muted);
});

for (const failed of [false, true]) {
  test(`a queued dedup write uses the last committed settings after a ${failed ? 'failed' : 'successful'} save`, async t => {
    const { center, deps, reopen } = await rig(t);
    const started = Promise.withResolvers(), release = Promise.withResolvers(), stored = Promise.withResolvers();
    const write = deps.write;
    let count = 0;
    deps.write = async text => {
      if (++count === 1) {
        started.resolve();
        await release.promise;
        if (failed) throw Error('fixture locked');
      }
      await write(text);
      if (count === 2) stored.resolve();
    };
    const save = center.saveSettings(muted);
    await started.promise;
    await center.post(event);
    release.resolve();
    const [result] = await Promise.allSettled([save]);
    await stored.promise;
    const again = await reopen();
    assert.deepEqual(again.settings(), failed ? initial : muted);
    assert.equal(result.status, failed ? 'rejected' : 'fulfilled');
    assert.equal((await again.post(event)).duplicate, true);
  });
}

test('two saves each report their own committed settings, not a pending later request', async t => {
  const { center, deps, reopen } = await rig(t);
  const write = deps.write;
  let count = 0;
  deps.write = async text => {
    if (++count === 2) throw Error('second save refused');
    await write(text);
  };
  const [first, second] = await Promise.allSettled([center.saveSettings(muted), center.saveSettings(initial)]);
  assert.deepEqual(first, { status: 'fulfilled', value: muted });
  assert.equal(second.status, 'rejected');
  assert.deepEqual(center.settings(), muted);
  assert.deepEqual((await reopen()).settings(), muted);
});

test('a muted user does not hear a delayed Focus Assist reply after the change has been saved', async t => {
  const { center, deps } = await rig(t);
  const wait = Promise.withResolvers();
  deps.doNotDisturb = () => wait.promise;
  const pending = center.post(event, { push: true });
  await center.saveSettings(muted);
  wait.resolve(false);
  assert.equal((await pending).sound, false);
  assert.equal(deps.sounds, 0);
});
