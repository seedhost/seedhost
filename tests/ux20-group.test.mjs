import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { RelayNode } from '../dist/src/core/relay.js';

const fakeServer = path.resolve('tools/fake-java-server.mjs');
const healthy = { executable: process.execPath, args: [fakeServer, '--lifetime-ms=30000'] };

async function sharedAutomation(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'sh-handback-'));
  const relay = new RelayNode(path.join(root, 'relay'), await createIdentity(), { log() {}, name: 'Shared world' });
  const options = {
    resolveGroupLaunchProfile: async () => healthy,
    groupHandbackCheckMs: 2000,
    groupHandbackWaitMs: 5000,
  };
  const owner = new SeedHostApplication(path.join(root, 'owner'), await createIdentity(), options);
  const memberId = await createIdentity();
  const member = new SeedHostApplication(path.join(root, 'member'), memberId, {
    ...options,
    groupHandbackCheckMs: 2000,
  });
  const opened = [member, owner];
  t.after(async () => {
    await relay.close().catch(() => undefined);
    for (const app of opened) await app.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await relay.open();
  await relay.listen({ host: '127.0.0.1', port: 0 });

  await owner.open();
  await member.open();
  await relay.trust('Owner', owner.identity.fingerprint);
  await relay.setOwner(owner.identity.fingerprint);
  await owner.addPeer({ name: relay.name, fingerprint: relay.identity.fingerprint, ...relay.endpoint });
  const source = path.join(root, 'source');
  await mkdir(source);
  await writeFile(path.join(source, 'world.bin'), 'initial');
  await writeFile(path.join(source, 'eula.txt'), 'eula=true\n');
  await writeFile(path.join(source, 'server.properties'), 'motd=initial\nserver-port=0\n');
  await owner.importExisting(source, true);
  const id = (await owner.getState()).server.id;
  await owner.saveServerSchedule(id, { action: 'idle', name: 'Auto Stop', enabled: true, intervalMinutes: 15 });
  await owner.saveRelay({ fingerprint: relay.identity.fingerprint, parkOnStop: false });
  await member.joinHostingGroup({ code: (await owner.createInvite()).code, name: 'pugsy' });
  const pin = relay.identity.fingerprint;
  await owner.parkAtRelay();
  await relay.settled();
  await member.claimPendingGroup(pin);
  await member.parkAtRelay();
  await relay.settled();
  await member.startGroup(pin, true);

  const sid = (await member.getState()).server.id;
  const schedules = async (ap, id) => (await ap.getServerDashboard(id)).schedules.map((j) => j.name);
  assert.deepEqual(await schedules(member, sid), ['Auto Stop']);
  await member.saveServerSchedule(sid, {
    action: 'announce',
    name: 'Welcome to Hills',
    command: 'Hello',
    intervalMinutes: 30,
    enabled: true,
  });
  await member.stopServer();
  await relay.settled();
  await owner.startGroup(pin, true);
  assert.deepEqual((await schedules(owner, id)).sort(), ['Auto Stop', 'Welcome to Hills']);
  await owner.stopServer();
  await relay.settled();
}
test('automation after a solo world becomes shared', sharedAutomation);
