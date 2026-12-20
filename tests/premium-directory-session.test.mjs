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

test('Premium verifies a real directory login without consuming another account device slot', async t => {
  const root = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'premium-directory-'));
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
  const password = randomUUID();
  const original = await device.call('register', { username: 'island', password });
  const { baseUrl } = await premium.start();
  const client = new PremiumClient(join(root, 'desktop'), { baseUrl });
  await assert.rejects(client.signIn('island', randomUUID()), /Invalid SeedHost/);
  assert.equal((await client.signIn('Island', password)).username, 'island');
  assert.equal((await client.getSubscription()).status, 'none');
  assert.equal((await device.call('me', { token: original.token })).username, 'island');
  const db = new DatabaseSync(join(root, 'accounts', 'accounts.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1); }
  finally { db.close(); }
});
