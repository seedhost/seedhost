import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { AccountService } from '../dist/src/core/accounts.js';
import { AccountIntegration } from '../dist/src/core/account-integration.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { encodeInvite } from '../dist/src/core/invites.js';
const group = { fingerprint: 'b'.repeat(64), serverId: null };
const vault = { encrypt: data => Buffer.from(data), decrypt: b => b.toString() };
const setup = () => randomBytes(16).toString('hex');
async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'r4a2-shared-'));
  const di = await createIdentity(), db = path.join(dir, 'directory');
  const clientList = [], services = [];
  t.after(async () => {
    for (const c of clientList) c.close();
    for (const service of services) await service.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  async function listen() {
    const service = new AccountService(db, di);
    services.push(service);
    await service.listen({ host: '127.0.0.1', port: 0 });
    return service;
  }
  const service = await listen();
  const pc = await createIdentity(), laptop = await createIdentity(), guest = await createIdentity();
  const key = setup();
  const on = (identity, name, s = service) => {
    const ep = { ...s.endpoint, fingerprint: di.fingerprint };
    // Only relay issuance is a stand-in. Nothing contacts a relay or starts a game.
    const app = { async createInviteForGroup(relayFingerprint) {
      return { code: encodeInvite({ relayFingerprint, relayName: 'Marker', host: '127.0.0.1', port: ep.port,
        token: randomBytes(16), expiresAt: Math.floor(Date.now() / 1000) + 86400 }) };
    } };
    const integration = new AccountIntegration(path.join(dir, name), identity, vault, app, ep);
    clientList.push(integration);
    return integration;
  };
  const alice = on(pc, 'desktop'), bob = on(guest, 'friend');
  await alice.authenticate('register', { username: 'alice', password: key });
  await bob.authenticate('register', { username: 'bob', password: setup() });
  const friend = async () => bob.socialAccept((await alice.socialSend('bob')).id);
  await friend();
  async function change() {
    await alice.logout();
    await alice.authenticate('register', { username: 'carol', password: setup() });
    await friend();
  }
  async function rename() {
    const device = on(laptop, 'laptop', await listen());
    await device.authenticate('login', { username: 'alice', password: key });
    await device.updateProfile({ username: 'alice2', currentPassword: key });
  }
  async function prepareCarol() {
    const other = on(laptop, 'laptop'), password = setup();
    await other.authenticate('register', { username: 'carol', password });
    await bob.socialAccept((await other.socialSend('bob')).id);
    const switchToCarol = async account => {
      await account.logout();
      await account.authenticate('login', { username: 'carol', password });
    };
    return { other, switchToCarol };
  }
  return { alice, bob, rename, change, service, listen, prepareCarol, reopen: s => on(pc, 'desktop', s) };
}

// Wait at a real operation boundary. In particular no profile or inbox response is stubbed.
async function defer(account, action, op, before = false) {
  const wait = Promise.withResolvers(), release = Promise.withResolvers();
  const client = account.client, call = client.call.bind(client);
  client.call = async (name, ...args) => {
    if (name !== op) return call(name, ...args);
    client.call = call;
    if (before) { wait.resolve(); await release.promise; }
    const result = await call(name, ...args);
    if (!before) { wait.resolve(); await release.promise; }
    return result;
  };
  const pending = action();
  await Promise.race([wait.promise, pending.then(() => { throw new Error('pause not reached'); })]);
  return async () => { release.resolve(); return pending; };
}
const bio = async (a, name, fresh = false) => (await a.profiles([name], { fresh })).profiles[0]?.bio;
const save = (a, bio) => a.saveProfileLook({ color: 'berry', bio });
const senders = async a => (await a.requests()).map(r => r.from).sort();

test('a late look reply must not roll a verified local save back in the cache', async t => {
  const { alice } = await fixture(t);
  await save(alice, 'First');
  const finish = await defer(alice, () => bio(alice, 'alice', true), 'profile-get');
  assert.equal((await save(alice, 'Second')).profile.bio, 'Second');
  assert.equal(await bio(alice, 'alice'), 'Second');
  await finish().catch(() => {});
  const cached = await bio(alice, 'alice');
  assert.equal(await bio(alice, 'alice', true), 'Second');
  assert.equal(cached, 'Second');
});

test('a late contact detail from A must not replace newer details already fetched by C', async t => {
  const { alice, bob, change } = await fixture(t);
  await save(bob, 'First');
  const finish = await defer(alice, () => bio(alice, 'bob', true), 'profile-get');
  await change(); // Both accounts are friends of Bob.
  await save(bob, 'Second');
  assert.equal(await bio(alice, 'bob'), 'Second');
  await finish().catch(() => {});
  assert.equal((await alice.status()).username, 'carol');
  const cached = await bio(alice, 'bob');
  assert.equal(await bio(alice, 'bob', true), 'Second');
  assert.equal(cached, 'Second');
});

test('after a rename on another PC, confirmed profile saves must not report failure', async t => {
  const { alice, bob, rename, reopen } = await fixture(t);
  await rename();
  assert.equal((await alice.status()).username, 'alice2');
  assert.equal((await reopen().status()).username, 'alice2');
  const result = await save(alice, 'After rename').then(() => 'confirmed', e => e.message);
  assert.equal(await bio(bob, 'alice2', true), 'After rename');
  assert.equal(result, 'confirmed');
});

test('withdrawal completion belongs to the account, not every sender on this PC', async t => {
  const { alice, bob, prepareCarol, reopen } = await fixture(t);
  const { other, switchToCarol } = await prepareCarol();
  await alice.send('bob', group);
  await other.send('bob', group);
  assert.deepEqual(await senders(bob), ['alice', 'carol']);
  assert.equal((await alice.retractClosedGroups([group.fingerprint]))[0]?.retracted, 1);
  await switchToCarol(alice);
  assert.deepEqual(await senders(bob), ['carol']);
  await alice.retractClosedGroups([group.fingerprint]);
  const remaining = await senders(bob);
  await reopen().retractClosedGroups([group.fingerprint]);
  assert.deepEqual(await senders(bob), []);
  assert.deepEqual(remaining, []);
});

test('withdrawing a closed group must cover a previously issued send still in flight', async t => {
  const { alice, bob, reopen } = await fixture(t);
  const finish = await defer(alice, () => alice.send('bob', group), 'send', true);
  const closed = alice.retractClosedGroups([group.fingerprint]);
  // Allow a directory round trip and any pending disk work, but do not require withdrawal
  // to finish before release: a future implementation might intentionally join the send.
  let timer;
  try { await Promise.race([closed, new Promise(resolve => { timer = setTimeout(resolve, 1500); })]); }
  finally { clearTimeout(timer); }
  await finish().catch(() => {});
  await closed;
  await reopen().retractClosedGroups([group.fingerprint]);
  assert.deepEqual(await senders(bob), []);
});

test('control: directory interruption preserves the offline identity and permits fresh resolution', async t => {
  const { alice, service, listen, reopen } = await fixture(t);
  await save(alice, 'Durable');
  await service.close();
  const state = await alice.status();
  assert.deepEqual([state.signedIn, state.online, state.username], [true, false, 'alice']);
  const recovered = reopen(await listen());
  assert.equal((await recovered.status()).online, true);
  assert.equal(await bio(recovered, 'alice', true), 'Durable');
});

test('a request accepted before delivery verification should confirm friendship, not fail', async t => {
  const { alice, bob, reopen } = await fixture(t);
  await alice.socialRemove('bob');
  const finish = await defer(alice, () => alice.socialSend('bob'), 'friend-send');
  const request = (await bob.socialRequests()).find(r => r.from === 'alice');
  await bob.socialAccept(request.id);
  const result = await finish().then(r => r.added, e => e.message);
  assert.deepEqual((await reopen().socialFriends()).map(f => f.username), ['bob']);
  assert.equal(result, true);
});

test('a different local session must not finish sending a previous account’s invitation', async t => {
  const { alice, bob, prepareCarol, reopen } = await fixture(t);
  const { switchToCarol } = await prepareCarol();
  const finish = await defer(alice, () => alice.send('bob', group), 'lookup');
  await switchToCarol(reopen()); // Same scratch account file, different integration instance.
  assert.equal((await alice.status()).username, 'carol');
  await finish().catch(() => {});
  assert.deepEqual(await senders(bob), []);
});


test('A declined friend request is not an accepted friendship after a delayed send reply', async t=>{
  const {alice,bob}=await fixture(t);
  await alice.socialRemove('bob');
  const finish=await defer(alice,()=>alice.socialSend('bob'),'friend-send');
  const [pending]=await bob.socialRequests();
  await bob.socialDecline(pending.id);
  await assert.rejects(finish(),/verif|may have changed/i);
  assert.deepEqual(await alice.socialFriends(),[]);
});

test('Closing during invitation lookup must not send a stale invite after withdrawal', async t=>{
  const {alice,bob,reopen} = await fixture(t);
  const finish=await defer(alice,()=>alice.send('bob',group),'lookup');
  const closed=alice.retractClosedGroups([group.fingerprint]);
  await new Promise(resolve=>setImmediate(resolve));
  await finish().catch(()=>{});
  await closed;
  await reopen().retractClosedGroups([group.fingerprint]);
  assert.deepEqual(await senders(bob),[]);
});

test('Withdrawing a different group cannot absorb another send', async t=>{
  const {alice,bob} = await fixture(t);
  const finish=await defer(alice,()=>alice.send('bob',group),'send',true);
  const other='d'.repeat(64);
  const withdrawn=await alice.retractClosedGroups([other]);
  assert.deepEqual(withdrawn,[{fingerprint:other,retracted:0}]);
  await finish();
  assert.deepEqual(await senders(bob),['alice']);
});
