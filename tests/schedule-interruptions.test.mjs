import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { readSchedules } from '../dist/src/core/server-scheduler.js';

async function rig(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'schedule-refresh-'));
  const profile = path.join(root, 'profile'), source = path.join(root, 'Aurora');
  const app = new SeedHostApplication(profile, await createIdentity(), { groupHandbackCheckMs: 0, groupDisbandCheckMs: 0 });
  await app.open();
  clearInterval(app.scheduleTimer); // Explicit tick, no game or external service.
  await mkdir(source);
  await writeFile(path.join(source, 'server.properties'), 'max-players=23\n');
  await app.importExisting(source, true);
  const server = app.activeServer(), ledger = app.ledger(), sent = [];
  const fake = () => Object.assign(new EventEmitter(), {state: 'running', sendCommand(line) { sent.push(line); }});
  await ledger.startHosting();
  app.process = fake();
  t.after(async () => {
    app.process = undefined;
    await ledger.stopHosting(server.snapshotId);
    await app.close();
    await rm(root, { recursive:true, force:true, maxRetries:4 });
  });
  return { app, id: server.id, profile, sent, fake };
}

const restart = {action: 'restart', name: 'Aurora restart', enabled:true, warnSeconds:30, intervalMinutes:60, skipEmpty:true};
for (const change of ['pause', 'delete', 'different process', 'unchanged']) for (const online of [0, 1]) {
  test(`delayed player count: ${change}, ${online} online`, async t => {
    const { app, id, profile, fake } = await rig(t);
    const [job] = await app.saveServerSchedule(id, restart);
    const queried = Promise.withResolvers(), answer = Promise.withResolvers();
    app.knownPlayers = async () => { queried.resolve(); return answer.promise; };
    let warnings = 0;
    app.runRestartCountdown = async () => { warnings++; return false; };
    const work = app.tickServerSchedules(job.nextRunAt);
    await queried.promise;
    try {
      if (change === 'pause') await app.saveServerSchedule(id, {...restart, id:job.id, name:'Paused', enabled:false});
      if (change === 'delete') await app.deleteServerSchedule(id, job.id);
      if (change === 'different process') app.process = fake();
    } finally { answer.resolve(online); }
    await work;
    const [saved] = await readSchedules(profile);
    assert.equal(warnings, change === 'unchanged' ? online : 0);
    if (change === 'delete') return assert.equal(saved, undefined);
    assert.equal(saved.enabled, change !== 'pause');
    if (change === 'pause') assert.equal(saved.name, 'Paused');
    if (change === 'unchanged' && !online) assert.match(saved.lastOutcome, /Skipped/);
    else assert.equal(saved.lastRunAt, null);
  });
}

for (const change of ['new job', 'new process', 'unchanged', 'paused one-off']) {
  test(`manual Run during same-time daily warning: ${change}`, async t => {
    const { app, id, profile, fake } = await rig(t);
    const input = {...restart, intervalMinutes:1440, skipEmpty:false, dailyTime:'16:47', enabled:change !== 'paused one-off'};
    const [job] = await app.saveServerSchedule(id, input);
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    app.runRestartCountdown = async () => { started.resolve(); await release.promise; return true; };
    let stopped = 0;
    app.stopForSchedule = async () => { stopped++; throw Error('fixture: intercepted before stop'); };
    const pending = app.runServerSchedule(id, job.id).catch(e => e.message);
    await started.promise;
    try {
      if (change === 'new job') {
        await app.saveServerSchedule(id, { id:job.id, name:'Backup only', action:'backup', enabled:true, dailyTime:input.dailyTime, intervalMinutes:1440 });
      }
      if (change === 'new process') app.process = fake();
    } finally { release.resolve(); }
    await pending;
    const [saved] = await readSchedules(profile);
    assert.equal(saved.enabled, input.enabled);
    assert.equal(saved.action, change === 'new job' ? 'backup' : 'restart');
    assert.equal(stopped, change.startsWith('new') ? 0 : 1);
  });
}

test('the Stop countdown must not promise players the server will restart', async t => {
  const { app, id, sent } = await rig(t);
  const [job] = await app.saveServerSchedule(id, { name:'Dinner', action:'stop', intervalMinutes:20, warnSeconds:1, enabled:true });
  app.stopForSchedule = async () => {};
  // The production warning clock is unref'ed, so give the simulated process one referenced handle.
  const alive = setTimeout(() => {}, 8000);
  try { await app.runServerSchedule(id, job.id); } finally { clearTimeout(alive); }
  assert.equal(sent.length, 1);
  assert.match(sent[0], /server stopping in 1 second\b/i);
  assert.doesNotMatch(sent[0], /restart/i);
});

test('a late zero-player observation cannot shorten the empty period of a new idle rule', async t => {
  const { app, id } = await rig(t);
  const rule = { name:'Stop on empty', action:'idle', intervalMinutes:2, enabled:true };
  const [job] = await app.saveServerSchedule(id, rule);
  const started = Promise.withResolvers(), response = Promise.withResolvers();
  app.knownPlayers = () => { started.resolve(); return response.promise; };
  const pending = app.tickServerSchedules(Date.now());
  await started.promise;
  try { await app.saveServerSchedule(id, { ...rule, id:job.id, intervalMinutes:1 }); } finally { response.resolve(0); }
  await pending;
  assert.equal(app.emptySince, null);
});

test('finishing a running backup must not undo an intervening pause', async t => {
  const { app, id, profile } = await rig(t);
  const rule = { name:'Preserve', action:'backup', intervalMinutes:5, enabled:true };
  const [job] = await app.saveServerSchedule(id,rule);
  const started = Promise.withResolvers(), done = Promise.withResolvers();
  app.backUpWhileRunning = async () => { started.resolve(); await done.promise; };
  const pending = app.runServerSchedule(id,job.id);
  await started.promise;
  try { await app.saveServerSchedule(id,{ ...rule,id:job.id,enabled:false }); } finally { done.resolve(); }
  await pending;
  assert.equal((await readSchedules(profile))[0].enabled, false);
});
