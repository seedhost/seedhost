import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AccountService } from '../dist/src/core/accounts.js';
import { AccountIntegration } from '../dist/src/core/account-integration.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { relayFriends, relayDisbandGroup, relayDisbandStatus } from '../dist/src/core/relay-client.js';

const local = { host: '127.0.0.1', port: 0 };
const vault = { encrypt: text => Buffer.from(text), decrypt: buf => buf.toString() };
async function setup(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'r6a5-directory-'));
  const [directory, owner, guest] = await Promise.all(Array.from({length: 3}, () => createIdentity()));
  const relays = [], accounts = [], apps = [], services = [];
  const stop = async () => {
    for (const account of accounts.splice(0)) account.close();
    for (const app of apps.splice(0)) await app.close();
    for (const service of services.splice(0)) await service.close();
  };
  t.after(async () => {
    await stop();
    for (const node of relays) await node.close();
    await rm(root, {recursive: true, force: true, maxRetries: 5});
  });
  async function listen() {
    const service = new AccountService(path.join(root, 'directory'), directory);
    services.push(service);
    await service.listen(local);
    return service;
  }
  function account(service, app, identity) {
    const a = new AccountIntegration(app.root, identity, vault, app, {...service.endpoint, fingerprint: directory.fingerprint});
    accounts.push(a);
    return a;
  }
  async function app(name, identity) {
    const pc = new SeedHostApplication(path.join(root, name), identity, {groupHandbackCheckMs: 0});
    apps.push(pc);
    await pc.open();
    return pc;
  }
  async function reopen() {
    await stop();
    const service = await listen();
    const host = await app('owner', owner), friend = await app('guest', guest);
    return {service, host, friend, alice: account(service, host, owner), bob: account(service, friend, guest)};
  }
  const first = await reopen();
  const register = (a, username) => a.authenticate('register', {username, password: randomBytes(16).toString('hex')});
  await register(first.alice, 'alice');
  await register(first.bob, 'bob');
  await first.bob.socialAccept((await first.alice.socialSend('bob')).id);
  async function group(host = first.host) {
    const identity = await createIdentity();
    const server = new RelayNode(path.join(root, 'relay-' + relays.length), identity, {name: 'Lake', log() {}});
    relays.push(server);
    await server.open();
    await server.trust('alice', owner.fingerprint);
    await server.setOwner(owner.fingerprint);
    await server.listen(local);
    await host.joinHostingGroup({code: (await server.createInvite()).code, name: 'alice'});
    const peer = {...server.endpoint, fingerprint: identity.fingerprint};
    return {
      server, peer, target: {fingerprint: identity.fingerprint, serverId: null},
      members: async () => (await relayFriends(owner, peer)).members.filter(m => m.fingerprint === guest.fingerprint),
    };
  }
  return {...first, owner, guest, register, reopen, group, listen, account, app};
}

// Hold an actual response after commit but before the next operation is dispatched.
async function pause(obj, operation, method, action) {
  const reached = Promise.withResolvers(), release = Promise.withResolvers();
  const original = obj[method].bind(obj);
  obj[method] = async (...args) => {
    if (operation && args[0] !== operation) return original(...args);
    obj[method] = original;
    const value = await original(...args);
    reached.resolve();
    await release.promise;
    return value;
  };
  const pending = action().catch(e => e);
  await Promise.race([reached.promise, pending.then(v => { throw v instanceof Error ? v : Error('missing hold'); })]);
  return async () => { release.resolve(); return pending; };
}

for (const stage of ['account', 'backend', 'open']) {
  const close = stage !== 'open';
  test(`issued but unsent invitation: ${stage} at withdrawal`, async t => {
    const f = await setup(t), first = await f.group(), second = await f.group();
    await f.alice.send('bob', second.target);
    const [other] = await f.bob.requests();
    const finish = await pause(f.host, null, 'createInviteForGroup', () => f.alice.send('bob', first.target));
    let result;
    try {
      if (close) {
        if (stage === 'backend') await f.host.close();
        else f.alice.close();
        const fresh = f.account(f.service, f.host, f.owner);
        await relayDisbandGroup(f.owner, first.peer);
        assert.equal((await relayDisbandStatus(f.owner, first.peer)).disbanded, true);
        const [sweep] = await fresh.retractClosedGroups([first.target.fingerprint]);
        assert.equal(sweep.retracted, 0);
      }
    } finally { result = await finish(); }
    const {alice, bob, friend} = await f.reopen();
    if (close) assert.deepEqual(await alice.retractClosedGroups([first.target.fingerprint]), []);
    const requests = await bob.requests();
    const extra = requests.filter(r => r.id !== other.id);
    assert.ok(requests.some(r => r.id === other.id));
    t.diagnostic(`delivery=${result instanceof Error ? result.message : 'reported sent'} new requests=${extra.length}`);
    assert.equal(extra.length, close ? 0 : 1);
    assert.equal(result instanceof Error, close);
    const target = close ? second : first;
    assert.equal((await bob.accept(close ? other.id : extra[0].id)).fingerprint, target.target.fingerprint);
    assert.equal((await friend.getState()).pendingGroups.length, 1);
    const reopened = await f.reopen();
    assert.deepEqual((await reopened.friend.getState()).pendingGroups.map(g => g.fingerprint), [target.target.fingerprint]);
    assert.equal((await target.members()).length, 1);
    assert.equal((await reopened.bob.requests()).length, close ? 0 : 1);
  });
}

for (const stage of ['account', 'backend', 'open']) {
  test(`deferred invitation acceptance: ${stage} before joining`, async t => {
    const f = await setup(t), target = await f.group();
    await f.alice.send('bob', target.target);
    const [invitation] = await f.bob.requests();
    const finish = await pause(f.bob, 'request', 'call', () => f.bob.accept(invitation.id));
    let result;
    try {
      if (stage === 'account') f.bob.close();
      if (stage === 'backend') await f.friend.close();
    } finally { result = await finish(); }
    const { bob, friend } = await f.reopen();
    const members = await target.members(), requests = await bob.requests();
    t.diagnostic(`stage=${stage}, current members=${members.length}, requests=${requests.length}, joined=${!!result?.joined}`);
    if (stage !== 'open') {
      assert.ok(result instanceof Error);
      assert.equal(members.length, 0);
      assert.deepEqual(requests.map(r => r.id), [invitation.id]);
      assert.equal((await friend.getState()).pendingGroups.length, 0);
      assert.equal((await bob.accept(invitation.id)).fingerprint, target.target.fingerprint);
    } else assert.equal(result.joined, true);
    assert.equal((await target.members()).length, 1);
    assert.deepEqual(await bob.requests(), []);
    assert.deepEqual((await friend.getState()).pendingGroups.map(g => g.fingerprint), [target.target.fingerprint]);
  });
}
