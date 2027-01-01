import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AccountClient, AccountService } from '../dist/src/core/accounts.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { PremiumService } from '../dist/src/premium/server.js';

// A SeedHost account keeps its Premium plan and backups through a username change, and nobody else can pick them up by
// taking the old name. Real account directory and real Premium service on loopback; no Stripe.
const password = 'correct horse battery';
const plan = { agent: 'agent_pro', cloudSync: 'sync_50gb' };
async function setup(t, options = {}) {
  const root = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), 'premium-rename-'));
  const identity = await createIdentity();
  let directory = new AccountService(path.join(root, 'accounts'), identity);
  await directory.listen({ port: 0 });
  const endpoint = { ...directory.endpoint, fingerprint: identity.fingerprint };
  const premium = new PremiumService({ root: path.join(root, 'premium'), accountEndpoint: endpoint, ...options });
  const clients = [];
  t.after(async () => { for (const c of clients) c.close(); await premium.close(); await directory.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const { baseUrl } = await premium.start();
  const pc = async () => { const c = new AccountClient(await createIdentity(), endpoint); clients.push(c); return c; };
  const alicePc = await pc(), alice = await alicePc.call('register', { username: 'alice', password });
  const ticket = async (device, token) => (await device.call('service-ticket', { token, audience: 'premium' })).ticket;
  const rename = (username) => alicePc.call('update-profile', { token: alice.token, username, currentPassword: password });
  const subscribe = (username) => premium.store.upsertUserSubscription({ username, stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1', status: 'active', selection: plan, cancelAtPeriodEnd: false, currentPeriodEnd: Date.now() + 1e9 });
  const backup = (username) => premium.store.insertCloudSnapshot({ username, serverId: 'a'.repeat(32), serverName: 'Private world', game: 'minecraft', snapshotId: 'b'.repeat(64), objectKey: 'k', sizeBytes: 5, sha256: 'c'.repeat(64), encrypted: true, note: null });
  return { root, premium, baseUrl, pc, alicePc, alice, ticket, rename, subscribe, backup, client: () => new PremiumClient(path.join(root, 'desktop'), { baseUrl }), directoryDb: path.join(root, 'accounts', 'accounts.sqlite') };
}

test('the plan, the backups and an open Premium session follow a renamed account', async (t) => {
  const f = await setup(t), client = f.client();
  await client.signInWithTicket(await f.ticket(f.alicePc, f.alice.token));
  f.subscribe('alice'); f.backup('alice');
  f.premium.store.recordAiUsage('alice', { messages: 3, spendMicroUsd: 1000 });
  await f.rename('alice2');
  const after = await client.signInWithTicket(await f.ticket(f.alicePc, f.alice.token));
  assert.equal(after.username, 'alice2');
  assert.equal(after.status, 'active');
  assert.equal(f.premium.store.getAiUsage('alice2').messageCount, 3);
  assert.equal((await client.listCloudSnapshots()).snapshots.length, 1);
  assert.equal(f.premium.store.findUsernameByStripeCustomer('cus_1'), 'alice2', 'Stripe events reach the renamed account');
});

test('a plan bought before accounts had an ID follows a rename made before the next Premium visit', async (t) => {
  const f = await setup(t);
  f.subscribe('alice'); // Premium has only ever known the name.
  await f.rename('alice2'); await f.rename('alice3');
  const sub = await f.client().signInWithTicket(await f.ticket(f.alicePc, f.alice.token));
  assert.deepEqual([sub.username, sub.status], ['alice3', 'active']);
});

test('nobody else can register or take a name an account used before; its owner can take it back', async (t) => {
  const f = await setup(t), other = await f.pc();
  await f.rename('alice2');
  await assert.rejects(other.call('register', { username: 'alice', password }), /taken/i);
  const bob = await other.call('register', { username: 'bobby', password });
  await assert.rejects(other.call('update-profile', { token: bob.token, username: 'alice', currentPassword: password }), /taken/i);
  assert.equal((await f.rename('alice')).username, 'alice');
  await assert.rejects(other.call('register', { username: 'alice2', password }), /taken/i);
});

test('if two accounts ever claim one name, the plan stays with the account that bought it', async (t) => {
  const f = await setup(t);
  await f.client().signInWithTicket(await f.ticket(f.alicePc, f.alice.token));
  f.subscribe('alice'); f.backup('alice');
  await f.rename('alice2');
  // An old directory backup restored without the reserved names: a stranger now gets "alice".
  const db = new DatabaseSync(f.directoryDb); db.exec('DELETE FROM retired_names'); db.close();
  const stranger = await f.pc(), s = await stranger.call('register', { username: 'alice', password });
  const theirs = new PremiumClient(path.join(f.root, 'stranger'), { baseUrl: f.baseUrl });
  assert.equal((await theirs.signInWithTicket(await f.ticket(stranger, s.token))).status, 'none');
  assert.equal((await theirs.listCloudSnapshots()).snapshots.length, 0);
  assert.equal((await f.client().signInWithTicket(await f.ticket(f.alicePc, f.alice.token))).status, 'active');
});

test('groups in SeedHost Cloud follow the renamed owner', async (t) => {
  const moved = [];
  const f = await setup(t, { cloud: { useQuota() {}, ownerBytes: () => 0, renameOwner: async (from, to) => { moved.push([from, to]); } } });
  await f.client().signInWithTicket(await f.ticket(f.alicePc, f.alice.token));
  await f.rename('alice2');
  await f.client().signInWithTicket(await f.ticket(f.alicePc, f.alice.token));
  assert.deepEqual(moved, [['alice', 'alice2']]);
});

test('this PC can still open its own encrypted backups after a rename', async (t) => {
  const f = await setup(t), client = f.client();
  await client.signInWithTicket(await f.ticket(f.alicePc, f.alice.token));
  const key = await client.getOrCreateSyncKey();
  await client.setAutoSyncOnStop(true);
  await f.rename('alice2');
  await client.signInWithTicket(await f.ticket(f.alicePc, f.alice.token));
  assert.deepEqual(await client.getOrCreateSyncKey(), key);
  assert.equal((await client.getSessionInfo()).autoSyncOnStop, true);
});

test('a payment finishes on the right account when the name changes while the payment page is open', async (t) => {
  const f = await setup(t), { store } = f.premium;
  const client = f.client();
  await client.signInWithTicket(await f.ticket(f.alicePc, f.alice.token));
  const attempt = store.checkoutAttempt('alice', plan); store.linkCheckout(attempt.attempt_id, 'cs_test_1');
  await f.rename('alice2');
  await client.signInWithTicket(await f.ticket(f.alicePc, f.alice.token));
  const paid = { id: 'cs_test_1', mode: 'subscription', status: 'complete', payment_status: 'paid', customer: 'cus_9',
    metadata: { seedhost_username: 'alice', selection: JSON.stringify(plan) }, subscription: { id: 'sub_9', customer: 'cus_9', status: 'active', metadata: { selection: JSON.stringify(plan) }, items: { data: [] } } };
  assert.equal(f.premium.applyCheckout(paid, 'alice2'), 'alice2');
  assert.equal((await client.getSubscription()).status, 'active');
  assert.equal(f.premium.applyCheckout(paid), 'alice2', 'Stripe repeating the event doesn’t bring the old name back');
  assert.equal(store.getUser('alice').status, 'none');
});

test('signing in with the password (1.1.0 apps) keeps the plan after a rename too', async (t) => {
  const f = await setup(t);
  f.subscribe('alice');
  await f.rename('alice2');
  assert.equal((await f.client().signIn('alice2', password)).status, 'active');
});

test('Engineer history belongs to the permanent paid account through rename, relink and restart', async t => {
  const f = await setup(t), first = f.client();
  const link = async client => client.signInWithTicket(await f.ticket(f.alicePc, f.alice.token));
  await link(first);
  await assert.rejects(first.getEngineerAccount(), /active|plan|Engineer/i);
  f.subscribe('alice');
  const sub = await first.getSubscription();
  const identity = await first.getEngineerAccount();
  assert.equal(identity.mode, 'account');
  assert.match(identity.key, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(identity).includes('alice'));
  assert.ok(!JSON.stringify(sub).includes(identity.key));
  assert.equal('engineerOwner' in sub, false, 'the renderer does not need a storage identifier');
  await f.rename('moss');
  await link(first);
  assert.deepEqual(await first.getEngineerAccount(), identity);
  assert.deepEqual(await f.client().getEngineerAccount(), identity);
  await first.signOut();
  await assert.rejects(first.getEngineerAccount(), /account|connect|sign/i);
  await link(first);
  assert.deepEqual(await first.getEngineerAccount(), identity);
});

test('A new owner of a reclaimed spelling never inherits the other paid account’s Engineer scope', async t => {
  const f = await setup(t), client = f.client();
  await client.signInWithTicket(await f.ticket(f.alicePc, f.alice.token));
  f.subscribe('alice');
  const prior = await client.getEngineerAccount();
  await f.rename('alice2');
  const db = new DatabaseSync(f.directoryDb); db.exec('DELETE FROM retired_names'); db.close();
  const other = await f.pc(), user = await other.call('register', { username: 'alice', password });
  await client.beginDirectoryLogin('alice');
  assert.equal((await client.getSessionInfo()).signedIn, false);
  await client.signInWithTicket(await f.ticket(other, user.token));
  await assert.rejects(client.getEngineerAccount(), /active|plan|Engineer/i);
  f.premium.store.upsertUserSubscription({ username: 'alice', status: 'active', selection: plan });
  await client.getSubscription();
  assert.notDeepEqual(await client.getEngineerAccount(), prior);
});
