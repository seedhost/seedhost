import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { readScheduleSnapshot } from '../dist/src/core/server-scheduler.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { OwnershipLedger } from '../dist/src/core/ownership.js';

async function world(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r5a4-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const id = randomUUID().replaceAll('-', '');
  const server = { id, name: 'Orchard', serverDir: path.join(root, 'world'), snapshotId: 'b'.repeat(64),
    ledgerFile: path.join(root, 'ledger.sqlite'), storeDir: path.join(root, 'store') };
  await fs.mkdir(server.serverDir);
  const identity = { fingerprint: 'a'.repeat(64) };
  const app = new SeedHostApplication(root, identity, { groupHandbackCheckMs: 0 });
  app.saved = { servers: [server], activeServerId: id, peers: [] };
  const ledger = new OwnershipLedger(server.ledgerFile, identity.fingerprint);
  await ledger.initialize(server.snapshotId);
  return { root, server, app, ledger, id };
}

const announcementRule = { name:'Mountain hours', action:'command', command:'say Good evening 雪', enabled:true, intervalMinutes:5 };
for (const mode of ['short chunks', 'ordinary', 'early EOF', 'changed while reading']) {
  test(`A schedule tick on ${mode} must use exactly one complete unchanged claim`, async t => {
    const { root, app, ledger, id } = await world(t);
    const sent = [];
    await ledger.startHosting();
    app.process = { state:'running', sendCommand: value => sent.push(value) };
    const [job] = await app.saveServerSchedule(id, announcementRule);
    const file = path.join(root, 'schedules.json');
    const initial = await fs.readFile(file);
    const open = fs.open;
    let calls = 0;
    fs.open = async (name, ...args) => {
      const handle = await open(name, ...args);
      if (name !== file) return handle;
      const read = handle.read.bind(handle);
      handle.read = async (buffer, offset, length, position) => {
        calls++;
        if (mode === 'early EOF' && calls === 2) return { bytesRead:0, buffer };
        const reply = await read(buffer, offset, mode === 'ordinary' ? length : Math.min(23, length), position);
        if (mode === 'changed while reading' && calls === 1) await fs.appendFile(file, ' ');
        return reply;
      };
      return handle;
    };
    syncBuiltinESMExports();
    try { await app.tickServerSchedules(job.nextRunAt); }
    finally { fs.open = open; syncBuiltinESMExports(); }
    t.diagnostic(`reads=${calls} sent=${sent.length} error=${app.scheduleError}`);
    if (mode === 'early EOF' || mode === 'changed while reading') {
      assert.equal(sent.length, 0);
      assert.ok(app.scheduleError);
      assert.deepEqual(await fs.readFile(file), mode === 'early EOF' ? initial : Buffer.concat([initial, Buffer.from(' ')]));
      return;
    }
    assert.equal(app.scheduleError, null);
    assert.deepEqual(sent, [announcementRule.command]);
    const { jobs, revision } = await readScheduleSnapshot(root);
    assert.equal(jobs[0].lastRunAt, job.nextRunAt);
    assert.ok(jobs[0].nextRunAt > job.nextRunAt);
    // Restore only the saved rule state into the next scheduler, as at startup.
    const next = new SeedHostApplication(root, app.identity, { groupHandbackCheckMs:0 });
    Object.assign(next, { saved:app.saved, schedules:jobs, scheduleRevision:revision, process:app.process });
    await next.tickServerSchedules(job.nextRunAt);
    assert.deepEqual(sent,[announcementRule.command]);
    await next.tickServerSchedules(jobs[0].nextRunAt);
    assert.deepEqual(sent,[announcementRule.command, announcementRule.command]);
  });
}


test('Reopening damaged rule text must not turn it into a different scheduled message', async t => {
  const { root, app, ledger, id } = await world(t);
  await ledger.startHosting();
  const [job] = await app.saveServerSchedule(id, announcementRule);
  const file = path.join(root, 'schedules.json');
  const good = await fs.readFile(file);
  const corrupted = Buffer.from(good);
  const index = corrupted.indexOf(Buffer.from('雪'));
  assert.ok(index > 0);
  corrupted[index] = 0xff;
  await fs.writeFile(file, corrupted);
  const result = await readScheduleSnapshot(root).catch(error => error);
  const sent = [];
  if (!(result instanceof Error)) {
    const next = new SeedHostApplication(root, app.identity, {groupHandbackCheckMs:0});
    Object.assign(next, { saved:app.saved, schedules:result.jobs, scheduleRevision:result.revision,
      process:{ state:'running', sendCommand: text => sent.push(text) } });
    await next.tickServerSchedules(job.nextRunAt);
  }
  t.diagnostic(`sent=${JSON.stringify(sent)}, preserved=${corrupted.equals(await fs.readFile(file))}`);
  assert.ok(result instanceof Error);
  assert.deepEqual(sent, []);
  assert.deepEqual(await fs.readFile(file), corrupted);
  await fs.writeFile(file, good);
  assert.equal((await readScheduleSnapshot(root)).jobs[0].command, announcementRule.command);
});
