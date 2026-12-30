import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { OwnershipLedger } from '../dist/src/core/ownership.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { serverFixture, readHandshake, statusResponse } from './fixtures/minecraft-status-fixtures.mjs';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { RelayNode } from '../dist/src/core/relay.js';
import { readSchedules, createSchedule } from '../dist/src/core/server-scheduler.js';
import { preflightMinecraftPort } from '../dist/src/core/port-preflight.js';
import { readPropertyValues } from '../dist/src/core/server-properties.js';

async function world(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r5a4-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const id = randomUUID().replaceAll('-', '');
  const server = { id, name: 'Orchard', serverDir: path.join(root, 'world'), snapshotId: 'b'.repeat(64),
    ledgerFile: path.join(root, 'ledger.sqlite'), storeDir: path.join(root, 'store') };
  await fs.mkdir(server.serverDir);
  const identity = await createIdentity();
  const app = new SeedHostApplication(root, identity, { groupHandbackCheckMs: 0 });
  app.saved = { servers: [server], activeServerId: id, peers: [] };
  const ledger = new OwnershipLedger(server.ledgerFile, identity.fingerprint);
  await ledger.initialize(server.snapshotId);
  return { root, server, app, ledger, id };
}


async function online(t) {
  const f = await world(t);
  const { app, server, ledger, id } = f;
  await ledger.startHosting();
  f.calls = 0; f.status = { online: 0, max: 30 };
  const peer = await serverFixture(t, (sock, request) => {
    if (!readHandshake(request)) return;
    f.calls++;
    sock.end(statusResponse(JSON.stringify({ players: f.status })));
  });
  const sent = [];
  const live = Object.assign(new EventEmitter(), { pid: 111, state: 'running', sendCommand: line => sent.push(line) });
  app.process = live;
  app.launchHeap = { process: live, serverId: id, port: peer.port, maxMiB: 2048 };
  t.after(() => { app.opened = false; app.process = undefined; });
  return Object.assign(f, { sent, live, peer });
}

for (const state of ['empty','occupied','unknown','cached zero before reconnect','contradictory','Rust unresponsive']) {
  test(`Displaced host after reconnect: ${state}`, { timeout: 30000 }, async t => {
    const f = await online(t), { app, server, id, sent, live } = f;
    if (state === 'cached zero before reconnect') assert.equal(await app.knownPlayers(id), 0);
    if (state === 'occupied' || state === 'cached zero before reconnect') f.status.online = 1;
    if (state === 'unknown') f.status.online = null;
    if (state === 'contradictory') f.status.sample = [{ name:'Sky' }];
    if (state === 'Rust unresponsive') server.game = 'rust';
    app.opened = true;
    // Exercise a real TLS status read against a group that has moved on. Only the old
    // process, its earlier session and the final stop/notice are simulated here.
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'later-host-'));
    const relay = new RelayNode(path.join(root, 'hub'), await createIdentity(), {log(){}});
    const next = new SeedHostApplication(path.join(root, 'new'), await createIdentity(), {groupHandbackCheckMs: 0});
    t.after(async () => {
      await next.close(); await relay.settled(); await relay.close();
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    await relay.open(); await relay.listen({host:'127.0.0.1',port:0});
    await relay.trust('Orchard', app.identity.fingerprint);
    await relay.trust('Next', next.identity.fingerprint); await relay.setOwner(next.identity.fingerprint);
    await next.open();
    const source = path.join(root, 'newer'); await fs.mkdir(source);
    await fs.writeFile(path.join(source,'level.dat'), 'newer');
    await fs.writeFile(path.join(source,'server.properties'),'server-port=0\n');
    await next.importExisting(source,true);
    const hub = {name: 'Relay', fingerprint: relay.identity.fingerprint, ...relay.endpoint};
    await next.addPeer(hub); await next.saveRelay({fingerprint:hub.fingerprint,parkOnStop:false});
    await next.parkAtRelay(); await relay.settled();
    assert.ok((await relay.custody()).generation > 0);
    const revision = {serverId:id,generation:0,reservation:'prior',relayFingerprint:hub.fingerprint};
    app.hostSessionRevision = revision;
    app.saved.peers = [hub];
    const decision = Promise.withResolvers();
    app.stopServer = async () => { decision.resolve('stop'); };
    live.sendCommand = message => { sent.push(message); decision.resolve('warn'); };
    assert.equal(await app.groupWentOnWhileRunning(revision), true);
    const outcome = await decision.promise;
    app.opened = false;
    t.diagnostic(`displaced ${state}: calls=${f.calls} decision=${outcome} notices=${sent.length}`);
    assert.equal(outcome, state === 'empty' ? 'stop' : 'warn');
  });
}

for (const state of ['empty', 'unknown', 'joined', 'contradictory', 'live log only']) {
  test(`Idle final probe after claim: ${state}`, async t => {
    const f = await online(t), { app, server, id, root } = f;
    await app.saveServerSchedule(id,{action:'idle', name:'Idle Stop', enabled:true, intervalMinutes:1});
    const save = app.persistSchedules.bind(app);
    app.persistSchedules = async jobs => {
      await save(jobs);
      if (jobs[0].lastOutcome !== 'Started; completion unconfirmed') return;
      if (state === 'unknown') f.status.max = null;
      if (state === 'joined') f.status.online = 1;
      if (state === 'contradictory') f.status.sample = [{ name:'Pine' }];
      if (state === 'live log only') app.ingestPlayerLog(id, '[Server thread/INFO]: Pine joined the game');
    };
    let stops = 0;
    app.stopForSchedule = async () => { stops++; };
    const now = Date.now(); app.emptySince = now - 62000;
    await app.tickServerSchedules(now);
    const [saved] = await readSchedules(root);
    t.diagnostic(`idle ${state}: calls=${f.calls} stops=${stops} outcome=${saved.lastOutcome}`);
    assert.equal(stops,state === 'empty' ? 1 : 0);
    assert.equal(f.calls, 2);
  });
}

for (const state of ['empty', 'joined since dashboard', 'unknown']) {
  test(`Performance statistics from the current launch: ${state}`, async t => {
    const f = await online(t), { app, server, id } = f;
    app.options.hostMachine = { memory: () => ({memoryUsedMiB:2048, memoryTotalMiB:8192}) };
    app.metrics = { sample: async pid => ({ pid, cpuPercent:10, memoryMiB:100, uptimeSeconds:123, error:null }) };
    app.machineCpu = () => ({ primed:()=>true, sample:()=>25 });
    app.machineCores = () => 4; app.quietTickProbe = () => {};
    if (state === 'unknown') f.status = null;
    const dashboard = await app.knownPlayers(id);
    if (state === 'joined since dashboard') app.ingestPlayerLog(id, '[Server thread/INFO]: Pine joined the game');
    const known = await app.knownPlayers(id);
    const perf = await app.getServerPerformance(id);
    t.diagnostic(`initial=${dashboard}, known=${known}, perf=${perf.stats.playersOnline}`);
    assert.equal(perf.stats.playersOnline, known);
    assert.equal(known, state === 'empty' ? 0 : state === 'unknown' ? null : 1);
  });
}

async function hosted(t) {
  const f = await world(t);
  const { app, ledger, server, id } = f;
  server.group = { fingerprint:'e'.repeat(64) };
  app.saved.peers.push({fingerprint:server.group.fingerprint});
  await ledger.startHosting();
  const sent = [];
  app.process = { pid: 23, state: 'running', sendCommand: text => sent.push(text) };
  return Object.assign(f, {sent});
}
const text = 'say Good morning';
for (const from of ['welcome','announce','different command','unchanged command','paused command']) {
  test(`Re-acquire shared schedule after editing ${from}`, async t => {
    const { app, ledger, server, id, root, sent } = await hosted(t);
    const action = from.includes('command') ? 'command' : from;
    const [old] = await app.saveServerSchedule(id, { name:'Greeting', action, command:from==='different command'?'say Yesterday':text,
      enabled:from!=='paused command', intervalMinutes:30 });
    const moved = { id:old.id, name:'Greeting', action:'command', command:text, enabled:true, intervalMinutes:30 };
    await fs.writeFile(path.join(server.serverDir, 'seedhost-automation.json'), JSON.stringify({version:1,jobs:[moved]}));
    await app.importSchedules(server);
    const [loaded] = await readSchedules(root);
    await app.tickServerSchedules(loaded.nextRunAt);
    t.diagnostic(`from=${from}, enabled=${loaded.enabled}, sent=${sent.length}, note=${loaded.lastOutcome}`);
    const same = from === 'unchanged command';
    assert.equal(loaded.enabled,same);
    assert.deepEqual(sent, same ? [text] : []);
    if (!same) assert.match(loaded.lastOutcome, /Review and enable/);
  });
}

for (const mode of ['one rule', 'unrelated world added', 'another rule changed', 'launch failed', 'restart rule itself changed']) {
  test(`Restart across handback and re-import: ${mode}`, async t => {
    const { app, ledger, server, id, root, sent } = await hosted(t);
    const [job] = await app.saveServerSchedule(id, { action:'restart', name:'Restart', enabled:true, intervalMinutes:30 });
    let other;
    if (mode === 'unrelated world added') {
      other = createSchedule(randomUUID().replaceAll('-', ''), { action:'stop', name:'Other world', enabled:true, intervalMinutes:180 });
      await app.persistSchedules([...app.schedules, other]); app.schedules.push(other);
    }
    let stopped=0, claimed=0, launches=0;
    app.stopForSchedule = async () => { stopped++; app.process = undefined; await ledger.stopHosting(server.snapshotId); };
    app.claimBoundServer = async () => { claimed++; };
    app.launchInsideOperation = async () => {
      launches++;
      const file = path.join(server.serverDir,'seedhost-automation.json');
      const incoming = JSON.parse(await fs.readFile(file,'utf8'));
      if (mode === 'another rule changed') incoming.jobs.push({id: randomUUID().replaceAll('-', ''), name:'Welcome', action:'welcome', enabled:true, command:'Hello', intervalMinutes:20});
      if (mode === 'restart rule itself changed') Object.assign(incoming.jobs[0], { action:'stop', name:'Changed' });
      await fs.writeFile(file, JSON.stringify(incoming));
      // The real launch invokes importSchedules before attempting a spawn.
      await app.importSchedules(server);
      if (mode === 'launch failed') throw new Error('fixture: start failed');
      await ledger.startHosting(); app.process = { state:'running', pid:24 };
    };
    app.startGroupSharedAddress = async () => false; app.watchGroupAddressOnline = () => {};
    if (mode === 'launch failed') await assert.rejects(app.runServerSchedule(id,job.id), /fixture: start failed/);
    else await app.runServerSchedule(id,job.id);
    const saved = await readSchedules(root), current = saved.find(row => row.id === job.id);
    t.diagnostic(`mode=${mode}, stops=${stopped}, claims=${claimed}, launches=${launches}, saved=${current.action}, outcome=${current.lastOutcome}`);
    assert.deepEqual([stopped,claimed,launches],[1,1,1]);
    if (other) assert.deepEqual(saved.find(row => row.id === other.id), other);
    if (mode === 'restart rule itself changed') {
      assert.equal(current.action, 'stop'); assert.equal(current.lastOutcome, null);
    } else {
      assert.equal(current.lastOutcome, mode === 'launch failed' ? 'Failed: fixture: start failed' : 'Completed graceful restart and backup');
      assert.ok(current.nextRunAt > current.lastRunAt);
    }
  });
}

for (const scope of ['127.0.0.1','127.0.0.2']) for (const edit of [false, true]) {
  test(`Server bound to ${scope}: status authority is the launch route, properties edit=${edit}`, async t => {
    const { app, root, ledger, server, id } = await world(t);
    const expected = scope === '127.0.0.1';
    const file = path.join(server.serverDir,'server.properties');
    let probes = 0, stops = 0;
    const peer = await serverFixture(t, (sock, bytes) => {
      if (!readHandshake(bytes)) return;
      probes++;
      sock.end(statusResponse(JSON.stringify({ players:{ online:0,max:16 }, description:expected?'active':'different listener' })));
    });
    const props = `server-port=${peer.port}\nserver-ip=${scope}\n`;
    await fs.writeFile(file,props);
    // Only simulate bind outcome. No real second interface, DNS or binding on .2.
    const create = net.createServer, asked = [];
    net.createServer = () => {
      const server = new EventEmitter();
      server.listen = ({host,port}, ready) => { asked.push({host,port}); ready(); };
      server.close = done => done();
      return server;
    };
    syncBuiltinESMExports();
    try { await preflightMinecraftPort(server.serverDir,undefined,peer.port); }
    finally { net.createServer=create; syncBuiltinESMExports(); }
    assert.deepEqual(asked,[{host:scope,port:peer.port}]);
    const captured = readPropertyValues(props,['server-ip'])['server-ip'];
    assert.equal(captured, scope);
    await ledger.startHosting();
    app.process = { state:'running', pid:222 };
    // The original launch record knows only the port. Supply the proposed field to both builds.
    app.launchHeap = { process:app.process, serverId:id, maxMiB:2048, port:peer.port, bindHost:captured };
    if (edit) await fs.writeFile(file, props.replace(scope, expected?'127.0.0.2':'127.0.0.1'));
    await app.saveServerSchedule(id,{action:'idle', name:'Idle stop', intervalMinutes:1,enabled:true});
    app.stopForSchedule = async () => { stops++; };
    const now=Date.now();app.emptySince=now-62000;
    const known = await app.knownPlayers(id);
    await app.tickServerSchedules(now);
    t.diagnostic(`launch=${scope}, loopback calls=${probes}, known=${known}, stops=${stops}`);
    assert.equal(known, expected ? 0 : null);
    assert.equal(stops, Number(expected));
    if (!expected) assert.equal(probes,0);
  });
}

const damage = '[10:10:01] [Server thread/ERROR]: Failed to load level.dat';
const oom = 'java.lang.OutOfMemoryError: Java heap space';
async function report(dir, name, text, time) {
  await fs.mkdir(dir, {recursive:true});
  const file = path.join(dir, name);
  await fs.writeFile(file, text);
  const ts = new Date(time); await fs.utimes(file, ts, ts);
}
for (const event of ['only console', 'old latest', 'current latest', 'previous report', 'future report', 'weak report', 'current report']) {
  test(`Startup diagnosis after a rapid retry: ${event}`, async t => {
    const { app, server } = await world(t);
    const now = Date.now(), since = now - 1000;
    const dir = path.join(server.serverDir, 'crash-reports');
    if (event === 'current latest') await report(path.join(server.serverDir, 'logs'), 'latest.log', oom, since + 500);
    if (event === 'old latest') await report(path.join(server.serverDir, 'logs'), 'latest.log', oom, since - 700);
    if (event === 'previous report') await report(dir, 'previous.txt', oom, since - 500);
    if (event === 'future report') await report(dir, 'future.txt', oom, now + 900_000);
    if (event === 'weak report') await report(dir, 'now.txt', oom, since + 500);
    if (event === 'current report') await report(dir, 'now.txt', damage, since + 500);
    const tail = event === 'current report' ? oom : damage;
    const actual = await app.startFailureReason(server, new Error('Server exited before stdout readiness. Startup log:\n' + tail), since, true);
    t.diagnostic(`reason=${actual.slice(0,100)}`);
    assert.match(actual, /World chunk|level\.dat/i);
  });
}
for (const future of [false, true, 'many']) {
  test(`Newest eligible report when a backup contains a future timestamp: ${future}`, async t => {
    const {app,server,id} = await world(t);
    const now = Date.now(), dir = path.join(server.serverDir, 'crash-reports');
    await report(dir, 'current.txt', damage, now - 1000);
    if (future) await report(dir, 'future.txt', oom, now + 900_000);
    if (future === 'many') for (let i=0; i<20; i++) await report(dir, `wrong-clock-${i}.txt`, oom, now + 901_000 + i);
    app.serverHostingPrefs = () => ({autoRestartOnCrash:true});
    const restart = [];
    app.scheduleCrashRestart = id => restart.push(id);
    app.log('Shutdown after exception', id);
    await app.handleUnexpectedCrash(id, server.serverDir, false, now - 3000);
    const current = app.lastCrashByServer.get(id);
    t.diagnostic(`category=${current.category} filename=${current.filename} restart=${restart.length}`);
    assert.equal(current.filename, 'current.txt');
    assert.equal(restart.length, 0);
  });
}
