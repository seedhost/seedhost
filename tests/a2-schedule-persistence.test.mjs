import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, open, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { createSchedule, readScheduleSnapshot, writeSchedules } from '../dist/src/core/server-scheduler.js';

async function profile(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'a2-schedules-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  return root;
}
const rule = { name: 'Daily', action: 'command', command: 'say hello', intervalMinutes: 60, enabled: true };
const original = createSchedule('a'.repeat(32), rule);

for (const problem of ['duplicate ID', 'oversized file']) {
  test(`schedule save refuses ${problem} without replacing the last readable revision`, async t => {
    const root = await profile(t);
    const revision = await writeSchedules(root, [original], null);
    const file = path.join(root, 'schedules.json');
    const previous = await readFile(file);
    const jobs = problem === 'duplicate ID'
      ? [original, { ...original, serverId: 'b'.repeat(32) }]
      : Array.from({ length: 450 }, (_, i) => createSchedule(Math.floor(i / 50).toString(16).padStart(32, '0'),
        { ...rule, command: 'say ' + '界'.repeat(340) }));
    let error;
    try { await writeSchedules(root, jobs, revision); } catch (e) { error = e; }
    const reopened = await readScheduleSnapshot(root);
    assert.match(error?.message || '', problem === 'duplicate ID' ? /duplicate/i : /oversized|too large/i);
    assert.deepEqual(reopened, { jobs: [original], revision });
    assert.deepEqual(await readFile(file), previous);
    assert.deepEqual(await readdir(root), ['schedules.json']);
    const updated = { ...original, enabled: false };
    await writeSchedules(root, [updated], revision);
    await assert.rejects(writeSchedules(root, [original], revision), /changed/);
    assert.deepEqual((await readScheduleSnapshot(root)).jobs, [updated]);
  });
}

test('a failed schedule sync discards staging, keeps the original, and allows retry', async t => {
  const root = await profile(t);
  const revision = await writeSchedules(root, [original], null);
  const handle = await open(path.join(root, 'schedules.json'), 'r');
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const sync = t.mock.method(prototype, 'sync', async () => { throw new Error('fixture sync failed'); });
  try { await assert.rejects(writeSchedules(root, [], revision), /fixture sync failed/); }
  finally { sync.mock.restore(); }
  assert.deepEqual(await readdir(root), ['schedules.json']);
  assert.deepEqual(await readScheduleSnapshot(root), { jobs: [original], revision });
  await writeSchedules(root, [], revision);
  assert.deepEqual((await readScheduleSnapshot(root)).jobs, []);
});
