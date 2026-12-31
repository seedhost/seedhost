import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { OwnershipLedger } from '../dist/src/core/ownership.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { serverFixture, readHandshake, statusResponse } from './fixtures/minecraft-status-fixtures.mjs';
import { once } from 'node:events';
import { ServerProcess } from '../dist/src/core/launcher.js';
import { ServerMetrics } from '../dist/src/core/server-metrics.js';
import { extractZip } from '../dist/src/core/server-zip.js';
import { materializeSnapshot } from '../dist/src/core/snapshots.js';
import { readSchedules } from '../dist/src/core/server-scheduler.js';

const child = String.raw`
  const fs = require('node:fs');
  const mode = process.argv[1];
  const deadline = setTimeout(() => process.exit(7), 9000);
  const input = require('node:readline').createInterface({ input: process.stdin });
  let requested = false;
  input.on('line', line => {
    if (line === 'stop') {
      requested = true;
      console.log('[Server thread/INFO]: Stopping server');
      fs.appendFileSync('events.txt', 'stop\n');
      if (mode !== 'quick') return;
    }
    if (!requested || (line !== 'stop' && line !== 'release')) return;
    if (mode === 'bad') console.error('[Server thread/ERROR]: Exception stopping the server');
    fs.writeFileSync('proof.txt', 'final:' + mode);
    clearTimeout(deadline); input.close(); process.stdin.destroy();
  });
  console.log('Done (0.01s)!');`;
async function stops(t, mode, mirror = false) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r5a4-stops-'));
  const profile = path.join(root, 'profile'), source = path.join(root, 'Cliffs');
  const identity = await createIdentity();
  const recorded = [];
  const open = async () => {
    const app = new SeedHostApplication(profile, identity, { groupHandbackCheckMs:0, groupDisbandCheckMs:0,
      warmFileChecks:()=>{}, onCleanStop: async rev => { recorded.push(rev); } });
    await app.open(); clearInterval(app.scheduleTimer);
    return app;
  };
  const app = await open();
  const f = { root, profile, source, app, recorded, open };
  t.after(async () => {
    if (f.proc?.pid) { f.release(); await f.closed(); }
    f.app.process = undefined;
    await f.app.close();
    assert.equal(await fs.readFile(path.join(source, 'proof.txt'), 'utf8'), 'initial');
    await fs.rm(root, { recursive:true, force:true, maxRetries:5 });
  });
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'server.properties'), 'motd=Cliffs\n');
  await fs.writeFile(path.join(source, 'proof.txt'), 'initial');
  await app.importExisting(source,true);
  const server = app.activeServer(), ledger = app.ledger();
  const proc = new ServerProcess({ cwd: server.serverDir, executable:process.execPath,
    args:['-e',child,mode], stopTimeoutMs: mode === 'quick' ? 3000 : 100 });
  f.closed = proc.whenClosed.bind(proc);
  f.release = () => proc.launch?.child?.stdin.write('release\n');
  await ledger.startHosting();
  app.process = proc; f.proc = proc;
  await proc.start();
  if (mirror) {
    f.mirror = path.join(root, 'mirror');
    await fs.mkdir(f.mirror);
    await app.setBackupMirrorDir(server.id, f.mirror);
  }
  const snapshot = server.snapshotId;
  return Object.assign(f, { server, ledger, snapshot });
}
async function verify(f, snapshot, expected) {
  const dir = path.join(f.root, randomUUID());
  await materializeSnapshot(f.server.storeDir, snapshot, dir);
  assert.equal(await fs.readFile(path.join(dir,'proof.txt'), 'utf8'), expected);
}

for (const action of ['stop', 'idle', 'restart']) for (const mode of ['quick','slow','bad']) {
  test(`Scheduled ${action}: ${mode} exit, saved marker and recovery after re-open`, {timeout:30000}, async t => {
    const f = await stops(t, mode, true), {app,ledger,server,proc,recorded,snapshot} = f;
    let restarts = 0;
    app.launchInsideOperation = async () => { restarts++; }; // Stop is real; never run the next launch.
    const [job] = await app.saveServerSchedule(server.id, { action, name:'Save and stop',enabled:true,intervalMinutes:1 });
    if (action === 'idle') { app.emptySince = Date.now() - 65000; app.knownPlayers = async () => 0; }
    let during;
    proc.whenClosed = async () => { during = await ledger.status(); f.release(); return f.closed(); };
    await app.tickServerSchedules(job.nextRunAt);
    const [saved] = await readSchedules(f.profile);
    const state = await ledger.status();
    t.diagnostic(`mode=${mode}, whileSaving=${during?.state ?? '-'}, after=${state.state}, child=${proc.state}, outcome=${saved.lastOutcome}, cleanStopCalls=${recorded.length}`);
    if (mode !== 'quick') assert.equal(during?.state, 'uncertain');
    assert.equal(await fs.readFile(path.join(server.serverDir, 'events.txt'), 'utf8'), 'stop\n');
    await verify(f, snapshot, 'initial');
    if (mode === 'bad') {
      assert.equal(state.state, 'uncertain');
      assert.match(saved.lastOutcome, /^Failed:/);
      assert.equal(recorded.length, 0);
      await app.recoverStopped(true);
    } else {
      assert.equal(state.state, 'owned');
      assert.equal(saved.lastOutcome, { stop:'Completed graceful stop and final local backup', restart:'Completed graceful restart and backup', idle:'Stopped after inactivity' }[action]);
    }
    const checked = await ledger.status();
    assert.equal(checked.state, 'owned');
    assert.equal(checked.snapshotId, server.snapshotId);
    await verify(f, checked.snapshotId, `final:${mode}`);
    app.process = undefined;
    await app.close(); f.app = await f.open();
    assert.equal(f.app.activeServer().snapshotId, checked.snapshotId);
    assert.equal(f.app.schedules[0].lastOutcome, saved.lastOutcome);
    t.diagnostic(`reopen=verified initial and final:${mode}`);
    const zips = (await fs.readdir(f.mirror, {recursive:true})).filter(name => name.endsWith('.zip'));
    t.diagnostic(`mirror=${zips.length}, restarts requested=${restarts}`);
    assert.equal(restarts, Number(mode !== 'bad' && action === 'restart'));
    if (mode !== 'bad') {
      assert.deepEqual([recorded.length, zips.length], [1,1]);
      const restored = path.join(f.root,'restored');
      await fs.mkdir(restored);
      await extractZip(path.join(f.mirror,zips[0]),restored);
      assert.equal(await fs.readFile(path.join(restored,'proof.txt'), 'utf8'), `final:${mode}`);
      t.diagnostic(`ZIP bytes verified=final:${mode}`);
      assert.equal(recorded[0].snapshotId, checked.snapshotId);
    }
  });
}

for (const action of ['manual', 'scheduled']) for (const fault of ['none', 'precommit']) {
  test(`${action}: interruption while committing recovered revision (${fault})`, {timeout:30000}, async t => {
    const f = await stops(t, 'slow'), {app,server,ledger,proc,snapshot} = f;
    const original = OwnershipLedger.prototype.transaction;
    let blocked = 0, forced = 0;
    const fail = t.mock.method(OwnershipLedger.prototype, 'transaction', function (change) {
      return original.call(this, (state, db) => {
        const result = change(state, db);
        if (fault === 'precommit' && this.file === server.ledgerFile && result.state.snapshotId !== snapshot) {
          blocked++;
          throw Object.assign(new Error('fixture: write failed before new revision'), {code:'EIO'});
        }
        return result;
      });
    });
    proc.forceStop = async () => { forced++; throw new Error('Force stop must never be called'); };
    if (action === 'manual') {
      await assert.rejects(app.stopServer(), /timed out/);
      const recovery = app.stopRecovery(server.id);
      assert.ok(recovery?.attemptId);
      await assert.rejects(app.stopServer(), /Graceful shutdown did not finish/);
      assert.equal(app.stopRecovery(server.id).attemptId, recovery.attemptId);
      await assert.rejects(app.recoverStopped(true));
      await assert.rejects(app.forceStopServer(server.id, 'stale-token'), /stale/);
      f.release(); await f.closed();
      assert.equal(app.stopRecovery(server.id), null);
      await assert.rejects(app.forceStopServer(server.id, recovery.attemptId), /stale/);
      assert.equal(forced, 0);
      assert.equal((await ledger.status()).state, 'uncertain');
      if (fault === 'none') await app.recoverStopped(true);
      else await assert.rejects(app.recoverStopped(true), /fixture: write failed/);
    } else {
      const [job] = await app.saveServerSchedule(server.id, {action:'stop',name:'Save and stop',enabled:true,intervalMinutes:60});
      proc.whenClosed = async () => { f.release(); return f.closed(); };
      await app.tickServerSchedules(job.nextRunAt);
    }
    fail.mock.restore();
    assert.equal(blocked, Number(fault === 'precommit'));
    assert.equal(await fs.readFile(path.join(server.serverDir,'events.txt'), 'utf8'), 'stop\n');
    app.process = undefined;
    await app.close(); f.app = await f.open();
    const after = await f.app.ledger().status(), current = f.app.activeServer();
    await verify(f, snapshot, 'initial');
    await verify(f, current.snapshotId, 'final:slow');
    if (fault === 'precommit') {
      const retried = await f.app.recoverStopped(true).then(()=>'success', error => error.message);
      t.diagnostic(`after reopen: owner=${after.state}, pointerMatches=${after.snapshotId===current.snapshotId}, ledgerStillOriginal=${after.snapshotId===snapshot}, retry=${retried}`);
      assert.equal(after.state, 'uncertain');
      assert.equal(retried, 'success');
    }
    const checked = await f.app.ledger().status();
    assert.equal(checked.state, 'owned');
    assert.equal(checked.snapshotId, f.app.activeServer().snapshotId);
    await verify(f, checked.snapshotId, 'final:slow');
    t.diagnostic('Recovered revision bytes verified');
  });
}

for (const mode of ['empty', 'local player', 'player, translated log', 'lost status']) {
  test(`Idle Stop while host gateway drains: ${mode}`, { timeout:30000 }, async t => {
    const f = await stops(t, 'quick'), { app, ledger, proc, server } = f;
    const status = { online: 0, max: 5 };
    let samples = 0, reconnects = 0;
    const peer = await serverFixture(t, (sock, bytes) => {
      if (!readHandshake(bytes)) return;
      samples++;
      sock.end(statusResponse(JSON.stringify({players:status})));
    });
    // An independent local listener simulates the child's Minecraft status replies.
    app.launchHeap = { serverId:server.id, process:proc, port:peer.port, maxMiB:2048 };
    await app.saveServerSchedule(server.id,{action:'idle',intervalMinutes:1,enabled:true,name:'Auto Stop'});
    const draining = Promise.withResolvers(), finish = Promise.withResolvers();
    app.gatewayTunnel = { close: async () => { draining.resolve(); await finish.promise; } };
    app.startGameGateway = async () => { reconnects++; };
    const now = Date.now(); app.emptySince = now - 61000;
    const work = app.tickServerSchedules(now);
    try {
      await Promise.race([draining.promise,work.then(() => { throw new Error('No gateway drain'); })]);
      assert.equal(samples, 2, 'Both pre-drain checks saw an empty server');
      if (mode.startsWith('local') || mode.startsWith('player')) {
        status.online = 1;
        app.ingestPlayerLog(server.id,'[Server thread/INFO]: Sky ' + (mode === 'local player' ? 'joined the game' : 'se unió a la partida'));
      }
      if (mode === 'lost status') status.online = null;
      finish.resolve(); await work;
      const [saved] = await readSchedules(f.profile);
      const state = await ledger.status();
      t.diagnostic(`mode=${mode}, online=${status.online}, samples=${samples}, proc=${proc.state}, owner=${state.state}, reconnects=${reconnects}, outcome=${saved.lastOutcome}`);
      assert.equal(proc.state, mode === 'empty' ? 'offline' : 'running');
      assert.equal(state.state, mode === 'empty' ? 'owned' : 'hosting');
      assert.equal(reconnects, Number(mode !== 'empty'));
    } finally {
      finish.resolve(); await work;
      if (proc.pid) await app.stopServer();
    }
  });
}

for (const nextPid of ['reused','different']) {
  test(`Load sample across a stop and a restart with ${nextPid} PID`, {timeout:30000}, async t => {
    const f = await stops(t,'quick'), {app,proc,server,ledger} = f;
    const pid = proc.pid;
    let now=100, reads=0, generation='old';
    const paused = Promise.withResolvers(), release = Promise.withResolvers();
    app.options.hostMachine = { memory: () => ({memoryUsedMiB:2048, memoryTotalMiB:8192}) };
    app.machineCpu = () => ({primed:()=>true, sample:()=>25});
    app.machineCores = () => 4; app.quietTickProbe = () => {};
    app.samplePlayers = async () => ({online:0,max:10,sample:[],error:null});
    app.metrics = new ServerMetrics({testOnly:{monotonicNow:()=>now,readProcess:async pid => {
      const old = generation==='old';
      const row = {pid,identity:generation,uptimeSeconds:old?350:1,memoryBytes:(old?111:999)*1024*1024,cpuSeconds:now/2000};
      if (++reads === 2) { paused.resolve(); await release.promise; }
      return row;
    }}});
    await app.metrics.sample(pid); now+=1000;
    const prior = app.getServerPerformance(server.id);
    await paused.promise;
    await app.stopServer();
    assert.equal((await ledger.status()).state,'owned');
    generation='replacement'; now+=1800;
    // Deliberately reuse the numeric PID in the injected sampler only. Do not start any process.
    app.process = {pid:nextPid==='reused'?pid:pid+1,state:'running'};
    const replacement = app.getServerPerformance(server.id);
    release.resolve();
    const [stale,current] = await Promise.all([prior,replacement]);
    t.diagnostic(`prior pid=${stale.pid}, current readings=${reads}, MiB=${current.stats.serverMemoryMiB}, uptime=${current.stats.uptimeSeconds}`);
    assert.equal(stale.pid,null);
    assert.equal(current.stats.serverMemoryMiB,999);
    assert.equal(current.stats.uptimeSeconds,1);
  });
}
