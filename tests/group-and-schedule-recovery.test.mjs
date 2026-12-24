// Hosting groups and schedules after something ordinary went wrong: the always-on PC was off, a host lost its connection,
// an app was killed, an approval came while the app was closed, a restart that was slow or failed once.
// Loopback relays and a stand-in server process only: never a real JVM, Minecraft or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { loadIdentity } from '../dist/src/core/identity-store.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { relayStatus } from '../dist/src/core/relay-client.js';
import { relayKeepOnlineApprove } from '../dist/src/core/keep-online.js';
import { KeepOnlineService } from '../dist/src/core/keep-online-service.js';
import { withRelayLock } from '../dist/src/core/relay-friends-store.js';
import { computeNextScheduleRun } from '../dist/src/core/server-scheduler.js';

const FAKE = path.resolve('tools/fake-java-server.mjs'), sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const vault = { encrypt: v => Buffer.from([...Buffer.from(v)].map(b => b ^ 0x5a)), decrypt: v => Buffer.from([...v].map(b => b ^ 0x5a)).toString() };
const profile = (...extra) => ({ executable: process.execPath, args: [FAKE, '--lifetime-ms=120000', ...extra] });
const until = async (check, ms = 15000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await check()) return true; return false; };
const freePort = () => new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
async function scratch(t, apps) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'sh-recover-'));
  t.after(async () => { for (const app of apps()) { await app.process?.forceStop?.().catch(() => {}); await Promise.race([app.close().catch(() => {}), sleep(4000)]); } await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return root;
}
async function source(root, port = 0) {
  const dir = path.join(root, 'source'); await mkdir(dir); await writeFile(path.join(dir, 'world.bin'), 'v0'); await writeFile(path.join(dir, 'eula.txt'), 'eula=true\n');
  await writeFile(path.join(dir, 'server.properties'), `server-port=${port}\nserver-ip=127.0.0.1\n`); return dir;
}

/** An owner and members of one group whose world rests on the always-on PC. */
async function group(t, names) {
  const f = { apps: {}, relay: null }; f.root = await scratch(t, () => Object.values(f.apps)); t.after(() => f.relay.close().catch(() => {}));
  const relayId = await loadIdentity(path.join(f.root, 'relay'), vault), relay = () => new RelayNode(path.join(f.root, 'relay'), relayId, { log: () => {}, name: 'Friends', vault });
  f.relay = relay(); await f.relay.open(); await f.relay.listen({ port: 0 }); f.peer = { fingerprint: relayId.fingerprint, ...f.relay.endpoint };
  for (const name of names) { f.apps[name] = new SeedHostApplication(path.join(f.root, name), await createIdentity(), { resolveGroupLaunchProfile: async () => profile(), groupHandbackCheckMs: 0 }); await f.apps[name].open(); }
  const owner = f.apps[names[0]]; await f.relay.trust(names[0], owner.identity.fingerprint); await f.relay.setOwner(owner.identity.fingerprint); await owner.addPeer({ name: 'Friends', ...f.peer });
  await owner.importExisting(await source(f.root), true); await owner.saveRelay({ fingerprint: relayId.fingerprint, parkOnStop: false });
  for (const name of names.slice(1)) await f.apps[name].joinHostingGroup({ code: (await owner.createInvite()).code, name });
  await owner.parkAtRelay(); await f.relay.settled();
  f.start = name => f.apps[name].startGroup(f.peer.fingerprint, true);
  f.world = async (name, text) => { const file = path.join((await f.apps[name].getState()).server.serverDir, 'world.bin'); if (text !== undefined) await writeFile(file, text); return readFile(file, 'utf8'); };
  f.reopenRelay = async minutesOff => {
    await f.relay.close(); const file = path.join(f.root, 'relay', 'contacts.json'), saved = JSON.parse(await readFile(file, 'utf8'));
    for (const id of Object.keys(saved.devices)) saved.devices[id] -= minutesOff * 60_000; await writeFile(file, JSON.stringify(saved));
    f.relay = relay(); await f.relay.open(); await f.relay.listen({ port: f.peer.port });
  };
  return f;
}
async function solo(t, { args = [], options = {}, ...rest } = {}) {
  const f = { app: null }; f.root = await scratch(t, () => [f.app]);
  f.app = new SeedHostApplication(path.join(f.root, 'app'), await createIdentity(), options); await f.app.open(); await f.app.importExisting(await source(f.root, await freePort()), true);
  await f.app.saveProfile({ ...profile(...args), ...rest }); f.id = (await f.app.getState()).server.id; f.log = async () => (await f.app.getState()).logs.join('\n');
  f.nightly = (extra = {}) => f.app.saveServerSchedule(f.id, { name: 'Nightly', action: 'restart', intervalMinutes: 60, enabled: true, ...extra });
  f.due = () => f.app.tickServerSchedules(Date.now() + 61 * 60_000); return f;
}

test('time the always-on PC was off never counts as silence of the PC that is hosting', async t => {
  const f = await group(t, ['Angel', 'pugsy', 'moe']); await f.start('pugsy'); await f.reopenRelay(11);
  const status = await relayStatus(f.apps.moe.identity, f.peer); assert.notEqual(status.stuckHosting?.recoverable, true);
  await assert.rejects(f.apps.moe.recoverStuckHosting(true), /in contact|still connected/i);
  assert.equal(f.apps.pugsy.process.state, 'running');
  // The PC stays on but sleeps: the same, without a restart.
  f.apps.pugsy.closeGroupHostSession(); const id = f.apps.pugsy.identity.fingerprint; f.relay.contacts[id] = Date.now() - 11 * 60_000; f.relay.noteClock(Date.now() - 11 * 60_000);
  f.relay.noteClock(Date.now()); await assert.rejects(f.apps.moe.recoverStuckHosting(true), /in contact/i);
});

test('a host the group moved on without can stop, keeps what it played as a backup, and can start again', async t => {
  const f = await group(t, ['Angel', 'pugsy', 'moe']), { pugsy, moe } = f.apps; await f.start('pugsy'); await f.world('pugsy', 'played without a connection');
  pugsy.closeGroupHostSession(); await sleep(200); f.relay.contacts[pugsy.identity.fingerprint] = Date.now() - 11 * 60_000;
  await moe.recoverStuckHosting(true); await f.start('moe'); await f.world('moe', 'the group’s newer world'); await moe.stopServer();
  await assert.rejects(pugsy.stopServer(), error => { assert.match(error.message, /group.*went on.*kept as a backup/is); assert.notEqual(error.code, 'GROUP_PUBLISH_PENDING'); return true; });
  await assert.rejects(pugsy.parkAtRelay(), /went on|newer/i); assert.equal((await f.relay.custody()).state, 'owned');
  await f.start('pugsy'); assert.equal(await f.world('pugsy'), 'the group’s newer world'); await pugsy.stopServer();
  await f.start('pugsy'); await pugsy.stopServer();
  const kept = (await pugsy.listSnapshots()).find(row => /without the group/i.test(row.note ?? '')); assert.ok(kept, 'the session is still in Backups');
});

test('a lock left by a killed app is released; a lock in use never is', async t => {
  const root = await scratch(t, () => []), lock = path.join(root, '.friends-mutation.lock'), owner = path.join(lock, 'owner.json');
  let inside; await withRelayLock(root, async () => { await until(async () => (await readFile(owner, 'utf8').catch(() => '')).endsWith('}')); inside = JSON.parse(await readFile(owner, 'utf8')); }); assert.equal(inside.pid, process.pid); assert.equal(existsSync(lock), false);
  const dead = spawnSync(process.execPath, ['-e', '']).pid; await mkdir(lock); await writeFile(owner, JSON.stringify({ ...inside, pid: dead, instance: 'gone' }));
  let running = 0, most = 0; await Promise.all(Array.from({ length: 6 }, () => withRelayLock(root, async () => { most = Math.max(most, ++running); await sleep(20); running--; })));
  assert.equal(most, 1, 'one at a time, also while the old lock is cleared');
  await mkdir(lock); await writeFile(owner, JSON.stringify({ ...inside, pid: process.ppid, instance: 'other' })); await assert.rejects(withRelayLock(root, async () => {}), /locked/i); assert.ok(existsSync(lock));
  await rm(lock, { recursive: true }); await mkdir(lock); await assert.rejects(withRelayLock(root, async () => {}), /restart this PC/i, 'without an owner only a PC restart proves it');
});

test('an approval to keep the group online still counts when this PC’s app was closed at the time', async t => {
  const f = await group(t, ['Angel', 'Mini']), { Angel, Mini } = f.apps, groupsDir = path.join(f.root, 'mini-groups'); await mkdir(groupsDir); let adopted = 0;
  const service = () => new KeepOnlineService({ app: Mini, vault, javaProblem: async () => null, helpers: { groupsDir, list: () => [], adopt: async () => { adopted++; return { fingerprint: f.peer.fingerprint, host: null }; } },
    publicAddress: { agentApproved: async () => false, enableGroupGateway: async () => {}, groupGatewayStatus: () => ({ state: 'off', address: null, detail: '' }) } });
  const first = service(); assert.equal((await first.set(f.peer.fingerprint, 'address')).waitingForOwner, true); first.stop();
  await relayKeepOnlineApprove(Angel.identity, f.peer, Mini.identity.fingerprint, true);
  const second = service(); t.after(() => second.stop()); await second.restore(); await second.requests(); await second.tick(); assert.equal(adopted, 1);
});

test('deleting, turning off or editing a schedule during its countdown cancels the restart', async t => {
  const f = await solo(t); await f.app.startServer(true); const pid = f.app.process.pid;
  for (const change of [job => f.app.saveServerSchedule(f.id, { id: job.id, name: 'Nightly', action: 'restart', intervalMinutes: 60, warnSeconds: 5, enabled: false }), job => f.app.deleteServerSchedule(f.id, job.id)]) {
    const job = (await f.nightly({ warnSeconds: 5 })).at(-1); const run = f.due(); await sleep(700); await change(job); const at = Date.now(); await run;
    assert.ok(Date.now() - at < 3000, 'the countdown ends at once'); assert.equal(f.app.process.pid, pid);
  }
  assert.match(await f.log(), /changed or deleted/i);
});

test('a scheduled restart waits for a slow save and still restarts', async t => {
  const f = await solo(t, { args: ['--stop-delay-ms=7000'], stopTimeoutSeconds: 5 }); await f.app.startServer(true); const pid = f.app.process.pid; await f.nightly(); await f.due();
  assert.equal(f.app.process.state, 'running'); assert.notEqual(f.app.process.pid, pid); assert.equal((await f.app.getState()).server.ownership.state, 'hosting'); assert.match(f.app.schedules[0].lastOutcome, /^Completed/);
});

/** A server that fails to start the second time only. */
const flaky = async f => { const file = path.join(f.root, 'flaky.mjs'), count = JSON.stringify(path.join(f.root, 'count')); await writeFile(file, `import fs from 'node:fs';let n=0;try{n=+fs.readFileSync(${count},'utf8')}catch{}fs.writeFileSync(${count},String(n+1));if(n===1){console.log('transient problem');process.exit(1)}console.log('Done (1.0s)! For help, type "help"');process.stdin.on('data',d=>{const t=String(d);if(t.includes('stop'))process.exit(0);if(t.includes('boom'))process.exit(3)});setTimeout(()=>{},600000);`); await f.app.saveProfile({ executable: process.execPath, args: [file] }); };
test('a restart that fails once is tried again, after a crash and after a schedule', { timeout: 120000 }, async t => {
  for (const scheduled of [false, true]) {
    const f = await solo(t); await flaky(f); const crashes = []; f.app.onEvent(e => { if (e.type === 'crash') crashes.push(e); }); await f.app.saveServerHostingPrefs(f.id, { autoRestartOnCrash: true }); await f.app.startServer(true);
    if (scheduled) { await f.nightly(); await f.due(); } else f.app.sendCommand('boom');
    assert.ok(await until(async () => f.app.process?.state === 'running' && +(await readFile(path.join(f.root, 'count'), 'utf8')) === 3, 40000), 'running again: ' + await f.log());
    assert.ok(crashes.length >= 1, 'the person is told');
  }
});

test('a daily stop or restart missed while the PC slept is skipped, and a corrected clock does not delay a schedule', async t => {
  const f = await solo(t); await f.app.startServer(true); const soon = new Date(Date.now() + 90_000), two = n => String(n).padStart(2, '0');
  await f.app.saveServerSchedule(f.id, { name: 'Stop at night', action: 'stop', intervalMinutes: 1440, dailyTime: `${two(soon.getHours())}:${two(soon.getMinutes())}`, enabled: true });
  const wake = f.app.schedules[0].nextRunAt + 16 * 3600e3; await f.app.tickServerSchedules(wake);
  assert.equal(f.app.process.state, 'running'); assert.match(f.app.schedules[0].lastOutcome, /^Skipped: this PC was asleep/); assert.equal(f.app.schedules[0].nextRunAt, computeNextScheduleRun(f.app.schedules[0], wake));
  await f.app.tickServerSchedules(f.app.schedules[0].nextRunAt + 60_000); assert.equal(f.app.process.state, 'offline', 'the next one runs on time');
  await f.app.deleteServerSchedule(f.id, f.app.schedules[0].id); await f.app.saveServerSchedule(f.id, { name: 'Backup', action: 'backup', intervalMinutes: 60, enabled: true }); f.app.schedules[0].nextRunAt += 8 * 3600e3;
  await f.app.tickServerSchedules(Date.now()); assert.ok(f.app.schedules[0].nextRunAt <= Date.now() + 61 * 60_000);
});

test('a server-ip this PC no longer has is named, not blamed on another program', async t => {
  const f = await solo(t), file = path.join((await f.app.getState()).server.serverDir, 'server.properties'); await writeFile(file, (await readFile(file, 'utf8')).replace('server-ip=127.0.0.1', 'server-ip=192.0.2.50'));
  await assert.rejects(f.app.startServer(true), /192\.0\.2\.50.*server-ip/is);
});
