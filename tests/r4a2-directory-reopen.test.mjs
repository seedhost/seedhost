// A real second directory + loopback client in another event loop. Hold the first
// writer before the SQLite write boundary; no mocked replies or direct table edits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { AccountService, AccountClient } from '../dist/src/core/accounts.js';
import { encodeInvite } from '../dist/src/core/invites.js';

const bind = { host: '127.0.0.1', port: 0 };
const endpoint = service => ({ ...service.endpoint, fingerprint: service.identity.fingerprint });
const relayFingerprint = 'c'.repeat(64);

async function renameOnLaptop() {
  const { root, directory, setup, gate } = workerData;
  const service = new AccountService(root, directory);
  await service.listen(bind);
  const client = new AccountClient(await createIdentity(), endpoint(service));
  try {
    const { token } = await client.call('login', { username: 'alice', password: setup });
    parentPort.postMessage('ready');
    const [command] = await once(parentPort, 'message');
    if (command !== 'rename') return;
    const result = await client.call('update-profile', { token, username: 'renamed', currentPassword: setup });
    Atomics.store(gate, 0, result.username === 'renamed' ? 1 : -1);
  } finally {
    if (!Atomics.load(gate, 0)) Atomics.store(gate, 0, -1);
    Atomics.notify(gate, 0);
    client.close();
    await service.close();
  }
}

async function race(t, op) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'r4a2-rename-'));
  const [directory, desktop, guest] = await Promise.all([createIdentity(), createIdentity(), createIdentity()]);
  const service = new AccountService(root, directory);
  const clients = [];
  let worker, exited;
  t.after(async () => {
    if (worker) worker.postMessage('close');
    try { if (exited) await exited; } finally {
      for (const client of clients) client.close();
      await service.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  await service.listen(bind);
  function connect(identity) {
    const client = new AccountClient(identity, endpoint(service));
    clients.push(client);
    return client;
  }
  const setup = randomBytes(16).toString('hex');
  const a = connect(desktop), b = connect(guest);
  const { token } = await a.call('register', { username: 'alice', password: setup });
  const guestSession = await b.call('register', { username: 'bob', password: randomBytes(16).toString('hex') });
  const { id } = await a.call('friend-send', { token, username: 'bob' });
  await b.call('friend-accept', { token: guestSession.token, id });
  await a.call('profile-set', { token, color: 'berry', bio: 'Initial' });
  const code = encodeInvite({ relayFingerprint, relayName: 'Lake', host: bind.host, port: service.endpoint.port,
    token: randomBytes(16), expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  await a.call('send', { token, username: 'bob', fingerprint: guest.fingerprint, code });

  const gate = new Int32Array(new SharedArrayBuffer(4));
  worker = new Worker(new URL(import.meta.url), { workerData: { root, directory, setup, gate } });
  exited = once(worker, 'exit');
  assert.deepEqual(await once(worker, 'message'), ['ready']);
  const db = service.db, exec = db.exec, stmt = service.stmt;
  function beforeWrite() {
    db.exec = exec;
    service.stmt = stmt;
    worker.postMessage('rename');
    Atomics.wait(gate, 0, 0, 15000);
    assert.equal(Atomics.load(gate, 0), 1, 'rename must have committed first');
  }
  db.exec = function (sql) {
    if (sql === 'BEGIN IMMEDIATE') beforeWrite();
    return exec.call(this, sql);
  };
  service.stmt = function (sql) {
    if (/INSERT INTO profiles/i.test(sql)) beforeWrite();
    return stmt.call(this, sql);
  };
  const data = op === 'retract' ? { token, relayFingerprint } : { token, color: 'ember', bio: 'Final' };
  let refused = false;
  try { await a.call(op, data); }
  catch (e) { assert.match(e.message, /account changed/i); refused = true; }
  assert.equal(Atomics.load(gate, 0), 1, 'the competing operation must run');
  assert.deepEqual(await exited, [0]);
  assert.equal((await a.call('me', { token })).username, 'renamed');
  // An explicit refusal can be retried. A success must already have committed to the current account.
  if (refused) await a.call(op, data);
  for (const client of clients) client.close();
  await service.close();
  await service.listen(bind);
  const observer = connect(guest);
  const inbox = await observer.call('inbox', { token: guestSession.token });
  const { profiles } = await observer.call('profile-get', { token: guestSession.token, usernames: ['renamed'] });
  assert.equal(profiles[0].bio, op === 'profile-set' ? 'Final' : 'Initial');
  assert.deepEqual(inbox.requests.map(r => r.from), op === 'retract' ? [] : ['renamed']);
}

if (!isMainThread) await renameOnLaptop();
else {
  test('another PC renaming during a bio save cannot leave a success under the retired name', t => race(t, 'profile-set'));
  test('another PC renaming during withdrawal cannot leave an invitation pending after success', t => race(t, 'retract'));
}
