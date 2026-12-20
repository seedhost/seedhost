import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { PremiumService } from '../dist/src/premium/server.js';
import { encryptCloudSyncBlob, decryptCloudSyncBlob } from '../dist/src/core/cloud-sync.js';

test('sign-out clears the session and demo URL, not the only key to local cloud backups', async t => {
  const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'premium-signout-'));
  const service = new PremiumService({ root: join(dir, 'service'), devMock: true });
  t.after(async () => { await service.close(); await rm(dir, { recursive: true, force: true }); });
  const { baseUrl } = await service.start();
  const profile = join(dir, 'pc');
  const first = new PremiumClient(profile);
  const initial = await first.resolveBaseUrl();
  const password = randomUUID();
  await first.signIn('builder', password, baseUrl);
  const key = await first.getOrCreateSyncKey();
  const blob = encryptCloudSyncBlob(Buffer.from('island'), key);
  await first.signOut();
  assert.equal((await first.getSessionInfo()).signedIn, false);
  const next = new PremiumClient(profile);
  await next.signIn('neighbor', randomUUID(), baseUrl);
  assert.ok(!key.equals(await next.getOrCreateSyncKey()));
  await next.signOut();
  await next.signIn('builder', password, baseUrl);
  assert.equal(decryptCloudSyncBlob(blob, await next.getOrCreateSyncKey()).toString(), 'island');
  assert.equal(await first.resolveBaseUrl(), initial);
});

test('switching Premium accounts never copies the previous backup key or auto-sync consent', async t => {
  const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'premium-switch-'));
  const service = new PremiumService({ root: join(dir, 'service'), devMock: true });
  t.after(async () => { await service.close(); await rm(dir, { recursive: true, force: true }); });
  const { baseUrl } = await service.start();
  const client = new PremiumClient(join(dir, 'desktop'), { baseUrl });
  const password = randomUUID();
  await client.signIn('first', password);
  const first = await client.getOrCreateSyncKey();
  await client.setAutoSyncOnStop(true);
  await client.signIn('second', randomUUID());
  assert.equal((await client.getSessionInfo()).autoSyncOnStop, false);
  assert.ok(!first.equals(await client.getOrCreateSyncKey()));
  await client.signIn('first', password);
  assert.ok(first.equals(await client.getOrCreateSyncKey()));
});
