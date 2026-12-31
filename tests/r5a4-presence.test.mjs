import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parsePlayerLogLine } from '../dist/src/core/player-admin.js';
import { diagnoseConsoleLines } from '../dist/src/core/crash-reports.js';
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

const prefix = '[09:42:10] [Server thread/INFO]: ';
for (const quote of ['[09:42:10] [Async Chat Thread - #1/INFO]: Mira: ', '[09:42:10 INFO]: [CHAT] Mira: ',
    prefix + '[Server] My message: ', prefix + 'Mira issued server command: /say Earlier: ']) {
  test(`Quoted events do not change player presence: ${quote}`, async t => {
    const { app, id } = await world(t);
    const sent = [];
    app.process = { state: 'running', sendCommand: line => sent.push(line) };
    app.schedules = [{ serverId:id, action:'welcome', enabled:true, command:'Welcome {player}' }];
    for (const text of [prefix + 'Sky joined the game', quote + 'Sky left the game', quote + 'Pine joined the game',
      quote + 'UUID of player Sky is ' + randomUUID()]) app.ingestPlayerLog(id, text);
    const online = [...app.livePlayersByServer.get(id).keys()];
    t.diagnostic(`online=${online}, greetings=${sent.length}`);
    assert.deepEqual(online, ['sky']);
    assert.equal(sent.length, 1);
    assert.equal(app.recentUuidByServer.get(id)?.size ?? 0, 0);
  });
}

for (const [text, expected] of [
  ['[09:42:10 INFO]: Sky joined the game', 'join'],
  ['2013-06-02 09:42:10 [INFO] Sky joined the game', 'join'],
  ['2013-06-02 09:42:10 [INFO] Sky left the game', 'leave'],
  ['2013-06-02 09:42:10 [INFO] UUID of player Sky is ' + randomUUID(), 'uuid'],
  ['[09:42:10] [Server thread/INFO] [minecraft/MinecraftServer]: Sky left the game', 'leave'],
  [prefix + 'System chat: Sky joined the game', 'join'],
  [prefix + 'Sky (formerly known as Leaf) joined the game', 'join'],
  [prefix + '§eSky joined the game§r', 'join'],
  ['[User Authenticator #2/INFO]: UUID of player Sky is ' + randomUUID(), 'uuid'],
]) test(`Player event: ${text.split(' is ')[0]}`, () => {
  const event = parsePlayerLogLine(text);
  assert.equal(event?.kind, expected);
  assert.equal(event.name, 'Sky');
});

for (const quote of ['[09:42:10] [Async Chat Thread - #1/INFO]: Mira: ', '[09:42:10 INFO]: [CHAT] Mira: ', '2013-06-02 09:42:10 [INFO] <Mira> ']) {
  test(`Chat without angle brackets cannot determine crash recovery: ${quote}`, () => {
    assert.equal(diagnoseConsoleLines([quote + 'java.lang.OutOfMemoryError: Java heap space']), null);
    assert.equal(diagnoseConsoleLines([quote + 'Address already in use', prefix + 'Failed to load level.dat']).category, 'world-corrupt');
  });
}
