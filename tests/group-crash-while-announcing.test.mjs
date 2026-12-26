import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { RelayNode } from '../dist/src/core/relay.js';

// A server can die right after it is ready, while this PC is still telling the group that it hosts. That exit used to
// go unnoticed, and the world stayed "hosted" by a PC that ran nothing. Real relay and ledgers; stand-in server process.
const server = (...more) => ({ executable: process.execPath, args: [path.resolve('tools/fake-java-server.mjs'), ...more] });
const until = async (check, what, ms = 15_000) => { const end = Date.now() + ms; while (!await check()) { if (Date.now() > end) assert.fail('timed out: ' + what); await new Promise(r => setTimeout(r, 25)); } };

async function crashWhileAnnouncing(t, options) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'group-crash-announce-')), f = { launch: server('--lifetime-ms=400', '--exit-code=1') };
  const relay = new RelayNode(path.join(root, 'relay'), await createIdentity(), { log() {}, name: 'Friends' }), apps = [];
  const make = async (name) => { const app = new SeedHostApplication(path.join(root, name), await createIdentity(), { resolveGroupLaunchProfile: async () => f.launch, ...options }); apps.push(app); await app.open(); return app; };
  const owner = await make('owner'), friend = await make('friend');
  t.after(async () => { for (const app of apps) await app.close().catch(() => {}); await relay.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  await relay.open(); await relay.listen();
  await relay.trust('Owner', owner.identity.fingerprint); await relay.setOwner(owner.identity.fingerprint);
  await owner.addPeer({ name: relay.name, fingerprint: relay.identity.fingerprint, ...relay.endpoint });
  const source = path.join(root, 'source'); await mkdir(source);
  for (const [name, data] of Object.entries({ 'world.bin': 'day 1', 'eula.txt': 'eula=true\n', 'server.properties': 'server-port=0\n' })) await writeFile(path.join(source, name), data);
  await owner.importExisting(source, true);
  await owner.saveRelay({ fingerprint: relay.identity.fingerprint, parkOnStop: false });
  await friend.joinHostingGroup({ code: (await owner.createInvite()).code, name: 'moe' });
  await owner.parkAtRelay(); await relay.settled();
  // The slow connection to the group: the server is gone before the announcement is sent.
  const announce = owner.openGroupHostSession.bind(owner);
  owner.openGroupHostSession = async (...args) => { await until(() => owner.process?.pid === undefined, 'the server exits'); return announce(...args); };
  const pin = relay.identity.fingerprint;
  await owner.startGroup(pin, true).catch(() => {});
  owner.openGroupHostSession = announce;
  await until(async () => { const s = await owner.getState(); return !s.busy && !s.server.processAlive; }, 'the start ends');
  f.launch = server('--lifetime-ms=60000');
  return { owner, friend, relay, start: (app) => app.startGroup(pin, true) };
}

test('a crash while the start is still being announced is noticed: the world can be recovered at once', async (t) => {
  const f = await crashWhileAnnouncing(t, { groupHandbackCheckMs: 0 });
  assert.equal((await f.owner.getState()).server.ownership.state, 'uncertain');
  await f.owner.recoverStopped(true);
  await f.owner.parkAtRelay(); await f.relay.settled();
  await f.start(f.friend);
  await f.friend.stopServer();
});

test('and by itself the world goes back to the group, so a friend can start it', async (t) => {
  const f = await crashWhileAnnouncing(t, {});
  await until(async () => (await f.owner.getState()).server.ownership.state === 'transferred', 'the hand-back');
  await f.relay.settled();
  await f.start(f.friend);
  await f.friend.stopServer();
});
