import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { editOfflinePlayerList, editOfflineOperatorList, readServerPlayerLists } from '../dist/src/core/player-admin.js';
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

for (const [file, action] of [['banned-players.json', 'pardon'], ['whitelist.json', 'whitelist-remove'], ['ops.json', 'deop']]) {
  test(`Stopped world ${action} must not trim unrelated entries at the dashboard limit`, async t => {
    const { server, app, id } = await world(t);
    const rows = Array.from({ length: 507 }, (_, i) => ({ name: `Player${i}`, uuid: randomUUID(), notes: { fixture: `untouched-${i}` } }));
    const target = path.join(server.serverDir, file);
    await fs.writeFile(target, JSON.stringify(rows));
    const response = action === 'deop' ? await app.manageOperator(id, action, 'Player1') : await app.managePlayer(id, action, 'Player1');
    const changed = JSON.parse(await fs.readFile(target, 'utf8'));
    t.diagnostic(`offlineEdit=${response.offlineEdit}, before=${rows.length}, after=${changed.length}, last=${changed.at(-1).name}`);
    assert.equal(changed.length, rows.length - 1);
    assert.deepEqual(changed, rows.filter(row => row.name !== 'Player1'));
    assert.equal((await readServerPlayerLists(server.serverDir)).known.length, 500);
  });
}

for (const [issue, bytes] of [['empty', ''], ['truncated', '[{"name":"Chris"'], ['not an array', '{}'], ['mixed rows', '[{"name":"Chris"},null]'],
  ['too large', '["' + 'x'.repeat(1024 * 1024) + '"]'], ['invalid encoding', Buffer.concat([Buffer.from('[{"name":"'), Buffer.of(255), Buffer.from('"}]')])]]) {
  test(`Unknown player list state is not an empty list: ${issue}`, async t => {
    const { server, app, id } = await world(t);
    const target = path.join(server.serverDir, 'banned-players.json');
    await fs.writeFile(target, bytes);
    const before = await fs.readFile(target);
    const result = await app.managePlayer(id, 'pardon', 'Alex').catch(error => error);
    const after = await fs.readFile(target);
    t.diagnostic(`before=${before.length}, after=${after.length}, preserved=${before.equals(after)}, acknowledged=${!!result.sent}`);
    assert.ok(result instanceof Error);
    assert.ok(before.equals(after));
    await fs.writeFile(target, JSON.stringify([{ name: 'Alex' }, { name: 'Chris' }]));
    await app.managePlayer(id, 'pardon', 'Alex');
    assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), [{ name: 'Chris' }]);
  });
}

for (const action of ['op', 'whitelist-add', 'ban']) {
  test(`An intervening save during ${action} cannot be overwritten by an old list`, async t => {
    const { server } = await world(t);
    const file = action === 'op' ? 'ops.json' : action === 'ban' ? 'banned-players.json' : 'whitelist.json';
    const target = path.join(server.serverDir, file);
    const saved = JSON.stringify([{ name: 'Alex', uuid: randomUUID() }]);
    await fs.writeFile(target, saved);
    const newer = saved.replace('Alex', 'Joey');
    const options = { onlineMode: true, fetchImpl: async () => {
      await fs.writeFile(target, newer);
      return { ok: true, json: async () => ({ id: randomUUID() }) };
    } };
    const edit = () => action === 'op' ? editOfflineOperatorList(server.serverDir, action, 'Blair', options)
      : editOfflinePlayerList(server.serverDir, action, 'Blair', undefined, options);
    const outcome = await edit().catch(error => error);
    t.diagnostic(`preserved=${newer === await fs.readFile(target, 'utf8')}`);
    assert.ok(outcome instanceof Error);
    assert.equal(await fs.readFile(target, 'utf8'), newer);
    await edit();
    assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')).map(row => row.name), ['Joey', 'Blair']);
  });
}

test('A missing list can be created and preserved across a second addition', async t => {
  const { server } = await world(t);
  for (const name of ['Alex', 'Blair']) await editOfflinePlayerList(server.serverDir, 'whitelist-add', name);
  assert.deepEqual((await readServerPlayerLists(server.serverDir)).whitelist.map(row => row.name), ['Alex', 'Blair']);
});

test('The offline writer cannot create a file its own reader rejects for size', async t => {
  const { server } = await world(t);
  const target = path.join(server.serverDir, 'whitelist.json');
  const before = JSON.stringify([{ name: 'Alex', extra: 'x'.repeat(1024 * 1024 - 45) }]);
  await fs.writeFile(target, before);
  const result = await editOfflinePlayerList(server.serverDir, 'whitelist-add', 'Joey').catch(error => error);
  t.diagnostic(`before=${before.length}, after=${(await fs.stat(target)).size}`);
  assert.ok(result instanceof Error);
  assert.equal(await fs.readFile(target, 'utf8'), before);
  assert.deepEqual(await fs.readdir(server.serverDir), ['whitelist.json']);
});
