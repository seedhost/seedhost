import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { AccountClient, AccountService } from '../dist/src/core/accounts.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { PremiumService } from '../dist/src/premium/server.js';

// A signed-in SeedHost account opens Premium without typing the password again: the app asks the account directory
// for a short-lived single-use ticket for Premium, and Premium redeems it with the directory to learn the username.
async function setup(t) {
  const root = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'premium-ticket-'));
  const identity = await createIdentity();
  const directory = new AccountService(join(root, 'accounts'), identity);
  await directory.listen({ host: '127.0.0.1', port: 0 });
  const endpoint = { ...directory.endpoint, fingerprint: identity.fingerprint };
  const device = new AccountClient(await createIdentity(), endpoint);
  const premium = new PremiumService({ root: join(root, 'premium'), accountEndpoint: endpoint });
  t.after(async () => {
    device.close(); await premium.close(); await directory.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const { baseUrl } = await premium.start();
  const login = await device.call('register', { username: 'island', password: randomUUID() });
  return { root, device, login, baseUrl, endpoint, premium };
}

test('the directory advertises service tickets', async t => {
  const { device } = await setup(t);
  assert.ok((await device.call('capabilities', {})).features.includes('service-tickets'));
});

test('a signed-in account opens Premium with a ticket, no password, and no extra device slot', async t => {
  const { root, device, login, baseUrl } = await setup(t);
  const reply = await device.call('service-ticket', { token: login.token, audience: 'premium' });
  assert.deepEqual(Object.keys(reply).sort(), ['expiresAt', 'ticket']);
  assert.match(reply.ticket, /^[a-f0-9]{64}$/);
  assert.ok(reply.expiresAt > Date.now() && reply.expiresAt <= Date.now() + 120_000);
  const client = new PremiumClient(join(root, 'desktop'), { baseUrl });
  const sub = await client.signInWithTicket(reply.ticket);
  assert.equal(sub.username, 'island');
  assert.equal((await client.getSubscription()).status, 'none');
  assert.equal((await client.getSessionInfo()).signedIn, true);
  const db = new DatabaseSync(join(root, 'accounts', 'accounts.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1); }
  finally { db.close(); }
});

test('a ticket works once, only for Premium, and only with a real session', async t => {
  const { root, device, login, baseUrl } = await setup(t);
  const { ticket } = await device.call('service-ticket', { token: login.token, audience: 'premium' });
  const first = new PremiumClient(join(root, 'one'), { baseUrl });
  await first.signInWithTicket(ticket);
  const second = new PremiumClient(join(root, 'two'), { baseUrl });
  await assert.rejects(second.signInWithTicket(ticket), /sign in/i);
  await assert.rejects(second.signInWithTicket('a'.repeat(64)), /sign in/i);
  await assert.rejects(device.call('service-ticket', { token: login.token, audience: 'relay' }), /Invalid account request/);
  await assert.rejects(device.call('service-ticket', { token: 'b'.repeat(64), audience: 'premium' }), /Sign in again/);
  // A ticket is bound to the PC that holds the session: another device cannot mint one with a stolen token.
  const other = new AccountClient(await createIdentity(), device.endpoint);
  t.after(() => other.close());
  await assert.rejects(other.call('service-ticket', { token: login.token, audience: 'premium' }), /Sign in again/);
});

test('password sign-in keeps working for 1.1.0 apps', async t => {
  const { root, baseUrl, device } = await setup(t);
  await device.call('register', { username: 'meadow', password: 'meadow-pass-1' });
  const client = new PremiumClient(join(root, 'old'), { baseUrl });
  assert.equal((await client.signIn('meadow', 'meadow-pass-1')).username, 'meadow');
});

test('upgrading from the demo uses the configured service, never the old port, token or backup key', async t => {
  const { root, device, login, baseUrl } = await setup(t);
  const profile = join(root, 'upgrade');
  const demo = new PremiumService({ root: join(root, 'demo'), devMock: true });
  const old = await demo.start();
  try {
    const legacy = new PremiumClient(profile);
    await legacy.signIn('island', randomUUID(), old.baseUrl);
    const key = await legacy.getOrCreateSyncKey();
    await legacy.setAutoSyncOnStop(true);
    const defaultClient = new PremiumClient(profile);
    assert.equal(await defaultClient.resolveBaseUrl(), 'https://premium.seedhost.org');
    assert.equal((await defaultClient.getSessionInfo()).signedIn, false);
    const target = new PremiumClient(profile, { baseUrl });
    assert.equal((await target.getSessionInfo()).autoSyncOnStop, false);
    await assert.rejects(target.getSubscription(), /Sign in/);
    await writeFile(join(profile, 'premium-service.json'), JSON.stringify({ baseUrl }));
    const upgraded = new PremiumClient(profile);
    const { ticket } = await device.call('service-ticket', { token: login.token, audience: 'premium' });
    assert.equal((await upgraded.signInWithTicket(ticket)).username, 'island');
    assert.equal((await upgraded.getSubscription()).status, 'none');
    assert.equal((await upgraded.getSessionInfo()).autoSyncOnStop, false);
    assert.ok(!key.equals(await upgraded.getOrCreateSyncKey()));
    const next = new PremiumClient(profile);
    assert.equal((await next.getSessionInfo()).signedIn, true);
    assert.ok((await next.getOrCreateSyncKey()).equals(await upgraded.getOrCreateSyncKey()));
    await next.signIn('island', randomUUID(), old.baseUrl);
    assert.ok(key.equals(await next.getOrCreateSyncKey()), 'old backup key still recoverable');
  } finally { await demo.close(); }
});

test('a rejected Premium token renews once from the same SeedHost login, without losing Cloud Sync settings', async t => {
  const { root, device, login, baseUrl, premium } = await setup(t);
  const profile = join(root, 'revoked');
  const client = new PremiumClient(profile, { baseUrl });
  const ticket = async () => (await device.call('service-ticket', { token: login.token, audience: 'premium' })).ticket;
  await client.signInWithTicket(await ticket());
  const key = await client.getOrCreateSyncKey();
  await client.setAutoSyncOnStop(true);
  const invalidate = async () => premium.store.revokeSession(JSON.parse(await readFile(join(profile, 'premium-session.json'), 'utf8')).plainToken);
  await invalidate();
  let tries = 0;
  const refresh = () => client.getSubscriptionOrSignedOut(async () => { tries++; return ticket(); });
  assert.equal((await refresh()).subscription?.username, 'island');
  assert.equal((await refresh()).autoSyncOnStop, true);
  assert.ok(key.equals(await client.getOrCreateSyncKey()));
  assert.equal(tries, 1);
  await invalidate();
  const rejected = await client.getSubscriptionOrSignedOut(async () => { tries++; return 'b'.repeat(64); });
  assert.equal(rejected.signedIn, false);
  assert.equal(tries, 2);
});
