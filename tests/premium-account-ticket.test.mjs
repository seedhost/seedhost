import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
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
  return { root, device, login, baseUrl, endpoint };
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
