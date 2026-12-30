import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { PremiumClient } from '../dist/src/core/premium-client.js';

// No listener: the synthetic ticket identifies the account returned by the intercepted request.
async function fixture(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'premium-race-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const baseUrl = 'http://127.0.0.1:0';
  const open = () => new PremiumClient(root, { baseUrl });
  const client = open();
  const gate = { pause: async () => {} };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === `${baseUrl}/v1/subscription`) return Response.json({}, { status: 401 });
    assert.equal(url, `${baseUrl}/v1/auth/session`);
    const username = JSON.parse(options.body).ticket;
    await gate.pause(username);
    return Response.json({ token: 'fixture', subscription: { username } });
  });
  await client.signInWithTicket('alice');
  return { client, open, gate };
}

for (const when of ['ticket', 'response', 'same account']) {
  test(`a delayed Premium renewal cannot undo sign-out or account change (${when})`, async t => {
    const { client, open, gate } = await fixture(t);
    await client.setAutoSyncOnStop(true);
    const started = Promise.withResolvers(), finish = Promise.withResolvers();
    const pause = async () => { started.resolve(); await finish.promise; };
    if (when !== 'ticket') gate.pause = name => name === 'alice' ? pause() : undefined;
    const refreshing = client.getSubscriptionOrSignedOut(async () => {
      if (when === 'ticket') await pause();
      return 'alice';
    });
    await started.promise;
    await client.signOut();
    if (when !== 'ticket') {
      gate.pause = async () => {};
      await client.signInWithTicket(when === 'response' ? 'bob' : 'alice');
    }
    const expected = await client.getSessionInfo();
    finish.resolve();
    const result = await refreshing;
    assert.deepEqual(await open().getSessionInfo(), expected, 'reopened profile must keep the newer sign-in decision');
    assert.deepEqual(await client.getSessionInfo(), expected);
    assert.equal(result.signedIn, false);
    assert.equal(result.subscription, null);
  });
}

test('an uninterrupted Premium renewal keeps auto-sync and the original account', async t => {
  const { client, open } = await fixture(t);
  await client.setAutoSyncOnStop(true);
  const refreshed = await client.getSubscriptionOrSignedOut(async () => 'alice');
  assert.equal(refreshed.subscription.username, 'alice');
  assert.equal((await open().getSessionInfo()).autoSyncOnStop, true);
});

test('a delayed Premium renewal keeps the latest auto-sync choice', async t => {
  const { client, open, gate } = await fixture(t);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  gate.pause = async () => { started.resolve(); await finish.promise; };
  const refresh = client.getSubscriptionOrSignedOut(async () => 'alice');
  await started.promise;
  await client.setAutoSyncOnStop(true);
  finish.resolve();
  const result = await refresh;
  assert.equal((await open().getSessionInfo()).autoSyncOnStop, true);
  assert.equal(result.autoSyncOnStop, true);
});

test('a late auto-sync save cannot sign the previous user back in', async t => {
  const { client, open } = await fixture(t);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const resolve = client.resolveBaseUrl.bind(client);
  t.mock.method(client, 'resolveBaseUrl', async () => {
    started.resolve();
    await finish.promise;
    return resolve();
  }, { times: 1 });
  const saving = client.setAutoSyncOnStop(true);
  await started.promise;
  await client.signOut();
  await client.signInWithTicket('bob');
  finish.resolve();
  const result = await saving.catch(error => error);
  assert.equal((await open().getSessionInfo()).username, 'bob');
  assert.match(result.message, /changed/i);
});

test('an authenticated rename on a 401 renewal is still signed in and keeps its backup preference', async t => {
  const { client, open } = await fixture(t);
  await client.setAutoSyncOnStop(true);
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/v1/subscription')) return Response.json({}, { status: 401 });
    assert.ok(url.endsWith('/v1/auth/session'));
    return Response.json({ token: 'fixture', previousUsernames: ['alice'], subscription: { username: 'alice_new' } });
  });
  const refreshed = await client.getSubscriptionOrSignedOut(async () => 'renamed');
  assert.equal(refreshed.signedIn, true, refreshed.error);
  assert.equal(refreshed.subscription.username, 'alice_new');
  assert.equal((await open().getSessionInfo()).autoSyncOnStop, true);
});
