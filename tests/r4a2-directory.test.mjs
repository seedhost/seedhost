import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { AccountService, AccountClient } from '../dist/src/core/accounts.js';
import { encodeInvite, decodeInvite } from '../dist/src/core/invites.js';

const loopback = { host: '127.0.0.1', port: 0 };
let directory, alice, bob, laptop;
before(async () => { [directory, alice, bob, laptop] = await Promise.all(Array.from({ length: 4 }, () => createIdentity())); });

async function fixture(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'r4a2-directory-'));
  const services = new Set(), clients = [];
  t.after(async () => {
    for (const client of clients) client.close();
    for (const service of services) await service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const person = { alice, bob, laptop }, sessions = {}, setup = randomBytes(16).toString('hex');
  async function open(service = new AccountService(root, directory)) {
    services.add(service);
    await service.listen(loopback);
    const endpoint = { ...service.endpoint, fingerprint: directory.fingerprint };
    const peers = {};
    for (const [name, identity] of Object.entries(person)) {
      peers[name] = new AccountClient(identity, endpoint);
      clients.push(peers[name]);
    }
    const call = (name, op, payload = {}, photo) => peers[name].call(op, { token: sessions[name], ...payload }, photo);
    return { service, peers, call };
  }
  const first = await open();
  for (const username of ['alice', 'bob']) {
    sessions[username] = (await first.peers[username].call('register', { username, password: setup })).token;
  }
  const addLaptop = async () => {
    sessions.laptop = (await first.peers.laptop.call('login', { username: 'bob', password: setup })).token;
  };
  const befriend = async () => {
    const { id } = await first.call('alice', 'friend-send', { username: 'bob' });
    await first.call('bob', 'friend-accept', { id });
  };
  // Commit an ordinary operation on another SQLite connection just before the first takes
  // its writer lock. These particular service operations are synchronous up to their return.
  async function interleave(name, op, data) {
    const { service } = await open();
    const primary = first.service, db = primary.db, exec = db.exec, stmt = primary.stmt;
    let pending;
    function competingWrite() {
      db.exec = exec;
      primary.stmt = stmt;
      pending = service.perform(op, { token: sessions[name], ...data }, person[name].fingerprint, loopback.host);
    }
    db.exec = function (sql) {
      if (sql === 'BEGIN IMMEDIATE') competingWrite();
      return exec.call(this, sql);
    };
    // Single-statement profile upserts acquire their writer lock on the statement itself.
    primary.stmt = function (sql) {
      if (/INSERT INTO profiles/i.test(sql)) competingWrite();
      return stmt.call(this, sql);
    };
    return () => { assert.ok(pending, 'second service must have run'); return pending; };
  }
  return { ...first, open, befriend, addLaptop, interleave };
}

test('presence stops on explicit sign-out, not while another checked-in PC remains', async t => {
  const { call, befriend, addLaptop } = await fixture(t);
  await befriend();
  await addLaptop();
  await call('laptop', 'me');
  const online = async () => (await call('alice', 'friend-presence')).online;
  assert.deepEqual(await online(), ['bob']);
  await call('bob', 'logout');
  assert.deepEqual(await online(), ['bob']);
  await call('laptop', 'logout');
  assert.deepEqual(await online(), []);
});

test('a dormant second PC does not keep presence alive after the active one signs out elsewhere', async t => {
  const { call, open, befriend, addLaptop } = await fixture(t);
  await befriend();
  await addLaptop(); // Signed in but has not checked in with this directory instance.
  const other = await open();
  assert.deepEqual((await call('alice', 'friend-presence')).online, ['bob']);
  await other.call('bob', 'logout');
  assert.deepEqual((await call('alice', 'friend-presence')).online, []);
  await call('laptop', 'me');
  assert.deepEqual((await call('alice', 'friend-presence')).online, ['bob']);
});

test('restarting the same directory requires fresh check-ins, not new friendships', async t => {
  const { service, call, open, befriend } = await fixture(t);
  await befriend();
  assert.deepEqual((await call('alice', 'friend-presence')).online, ['bob']);
  await service.close();
  const again = await open(service);
  assert.deepEqual((await again.call('alice', 'friend-presence')).online, []);
  await again.call('bob', 'me');
  assert.deepEqual((await again.call('alice', 'friend-presence')).online, ['bob']);
});

test('a declined request cannot be auto-accepted by a reciprocal send racing the decline', async t => {
  const { call, open, interleave } = await fixture(t);
  const { id } = await call('alice', 'friend-send', { username: 'bob' });
  const declined = await interleave('bob', 'friend-decline', { id });
  const result = await call('bob', 'friend-send', { username: 'alice' });
  assert.equal((await declined()).declined, true);
  const again = await open();
  assert.deepEqual((await again.call('alice', 'friend-list')).friends.map(f => f.username), []);
  assert.equal(result.sent, true);
  assert.deepEqual((await again.call('alice', 'friend-inbox')).requests.map(r => r.from), ['bob']);
  // With real reciprocal intent the existing single-step acceptance should still work.
  assert.equal((await again.call('alice', 'friend-send', { username: 'bob' })).added, true);
  assert.deepEqual((await call('bob', 'friend-list')).friends.map(f => f.username), ['alice']);
});

// Directory envelopes only. The endpoint is synthetic and no relay is contacted.
const lake = 'a'.repeat(64), meadow = 'b'.repeat(64);
function invite(service, relayFingerprint, relayName, expiresAt = Math.floor(Date.now() / 1000) + 3600) {
  const code = encodeInvite({ relayFingerprint, relayName, host: loopback.host, port: service.endpoint.port,
    token: randomBytes(16), expiresAt });
  return { username: 'bob', fingerprint: bob.fingerprint, code };
}
async function labels(call) {
  return (await call('bob', 'inbox')).requests.map(r => decodeInvite(r.code).relayName);
}

test('an invite racing friend removal cannot come back after the friend is gone', async t => {
  const { service, call, open, befriend, interleave } = await fixture(t);
  await befriend();
  await call('alice', 'send', invite(service, lake, 'Original'));
  const removed = await interleave('bob', 'friend-remove', { username: 'alice' });
  const delivered = await call('alice', 'send', invite(service, lake, 'Late')).then(() => true, e => {
    assert.match(e.message, /add this person as a friend/i);
    return false;
  });
  assert.equal((await removed()).removed, true);
  const again = await open();
  assert.deepEqual((await again.call('alice', 'friend-list')).friends, []);
  assert.deepEqual(await labels(again.call), []);
  assert.equal(delivered, false);
  await befriend();
  await call('alice', 'send', invite(service, lake, 'Retry'));
  assert.deepEqual(await labels(again.call), ['Retry']);
});

test('concurrent replacements leave one live invite with one stable retry ID', async t => {
  const { service, call, open, befriend, interleave } = await fixture(t);
  await befriend();
  const original = await call('alice', 'send', invite(service, lake, 'Original'));
  const replacement = await interleave('alice', 'send', invite(service, lake, 'First'));
  const last = invite(service, lake, 'Second');
  const latest = await call('alice', 'send', last);
  const other = await replacement();
  const again = await open();
  assert.deepEqual(await labels(again.call), ['Second']);
  assert.equal((await again.call('alice', 'send', last)).id, latest.id);
  for (const { id } of [original, other]) await assert.rejects(call('bob', 'dismiss', { id }), /not found/i);
  assert.deepEqual(await labels(call), ['Second']);
});

test('retract covers a replacement committed just before it and leaves other groups alone', async t => {
  const { service, call, open, befriend, interleave } = await fixture(t);
  await befriend();
  await call('alice', 'send', invite(service, meadow, 'Other group'));
  await call('alice', 'send', invite(service, lake, 'Original'));
  const race = await interleave('alice', 'send', invite(service, lake, 'Replacement'));
  const result = await call('alice', 'retract', { relayFingerprint: lake });
  await race();
  assert.equal(result.retracted, 1);
  const again = await open();
  assert.deepEqual(await labels(again.call), ['Other group']);
  assert.equal((await again.call('alice', 'retract', { relayFingerprint: lake })).retracted, 0);
});

const greenSquare = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAF0lEQVR4nGNQnpBAEmIY1TCqIWHYagAA9qwTEK9V904AAAAASUVORK5CYII=', 'base64'); // 16×16 PNG
const profile = async call => (await call('bob', 'profile-get', { usernames: ['alice'] })).profiles[0];

test('saving a bio does not put back a photo just removed on another connection', async t => {
  const { call, open, befriend, interleave } = await fixture(t);
  await befriend();
  await call('alice', 'profile-photo-set', { size: greenSquare.length }, greenSquare);
  assert.ok((await profile(call)).photo);
  const removed = await interleave('alice', 'profile-photo-remove', {});
  await call('alice', 'profile-set', { color: 'berry', bio: 'New bio' });
  assert.equal((await removed()).photo, null);
  const again = await open();
  const saved = await profile(again.call);
  assert.equal(saved.bio, 'New bio');
  assert.equal(Boolean(saved.photo), false);
  await assert.rejects(again.call('alice', 'profile-photo', { username: 'alice' }), /not found/i);
});

test('uploading a new photo preserves a concurrent bio and color change', async t => {
  const { call, open, befriend, interleave } = await fixture(t);
  await befriend();
  await call('alice', 'profile-set', { color: 'ember', bio: 'Previous' });
  const update = await interleave('alice', 'profile-set', { color: 'berry', bio: 'Lake 🌊' });
  await call('alice', 'profile-photo-set', { size: greenSquare.length }, greenSquare);
  assert.equal((await update()).bio, 'Lake 🌊');
  const again = await open();
  const saved = await profile(again.call);
  assert.ok(saved.photo);
  assert.deepEqual([saved.bio, saved.color], ['Lake 🌊', 'berry']);
  assert.equal((await again.call('bob', 'profile-photo', { username: 'alice' })).data, greenSquare.toString('base64'));
});

test('same-second invitations remain newest first after reopening, not random UUID order', async t => {
  const { service, call, open, befriend } = await fixture(t);
  await befriend();
  const expires = Math.floor(Date.now() / 1000) + 86400, names = [];
  for (let n = 1; n <= 12; n++) {
    const name = `Group ${n}`;
    await call('alice', 'send', invite(service, n.toString(16).repeat(64), name, expires));
    names.unshift(name);
  }
  const again = await open();
  assert.deepEqual(await labels(again.call), names);
});

test('a failed replacement rolls back the previous invitation, then permits a clean retry', async t => {
  const { service, call, open, befriend } = await fixture(t);
  await befriend();
  const original = await call('alice', 'send', invite(service, lake, 'Original'));
  await call('alice', 'send', invite(service, meadow, 'Other'));
  const next = invite(service, lake, 'Corrected');
  service.db.exec(`CREATE TEMP TRIGGER fail_replace BEFORE INSERT ON requests
    BEGIN SELECT RAISE(ABORT, 'fixture write interrupted'); END`);
  await assert.rejects(call('alice', 'send', next), /fixture write interrupted/);
  service.db.exec('DROP TRIGGER fail_replace');
  const again = await open();
  assert.deepEqual((await labels(again.call)).sort(), ['Original', 'Other']);
  assert.equal((await again.call('bob', 'request', { id: original.id })).id, original.id);
  const fixed = await call('alice', 'send', next);
  assert.notEqual(fixed.id, original.id);
  assert.deepEqual((await labels(again.call)).sort(), ['Corrected', 'Other']);
});

test('explicit acceptance rechecks a competing decline and permits a new request', async t => {
  const { call, open, interleave } = await fixture(t);
  const { id } = await call('alice', 'friend-send', { username: 'bob' });
  const declined = await interleave('bob', 'friend-decline', { id });
  await assert.rejects(call('bob', 'friend-accept', { id }), /not found/i);
  assert.equal((await declined()).declined, true);
  const again = await open();
  assert.deepEqual((await again.call('alice', 'friend-list')).friends, []);
  const next = await again.call('alice', 'friend-send', { username: 'bob' });
  assert.notEqual(next.id, id);
  assert.equal((await call('bob', 'friend-accept', { id: next.id })).added, true);
});
