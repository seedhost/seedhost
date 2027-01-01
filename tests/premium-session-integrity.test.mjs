import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PremiumClient } from '../dist/src/core/premium-client.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'premium-profile-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const baseUrl = 'http://127.0.0.1:0';
  const open = () => new PremiumClient(root, { baseUrl });
  const client = open();
  const state = { name: 'ridge', override: {}, network: 0 };
  t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(url.startsWith(baseUrl + '/v1/'));
    if (url.endsWith('/auth/session')) return Response.json({ token: 'local', subscription: { username: state.name }, ...state.override });
    state.network++;
    await state.hold?.();
    return Response.json({ username: state.name });
  });
  const signIn = () => client.signInWithTicket('fixture', state.name);
  await signIn();
  const key = await client.getOrCreateSyncKey();
  const session = path.join(root, 'premium-session.json');
  const saved = () => fs.readFile(session, 'utf8');
  return { state, client, signIn, key, root, open, session, saved };
}

for (const [name, override] of [
  ['missing token', { token: undefined }], ['empty token', { token: '  ' }], ['invalid token type', { token: {} }],
  ['no subscription', { subscription: null }], ['non-numeric expiry', { expiresAt: 'later' }], ['expired session', { expiresAt: 1 }],
]) {
  test(`Premium refuses ${name} before overwriting the current session`, async t => {
    const f = await fixture(t);
    const before = await f.saved();
    f.state.override = override;
    await assert.rejects(f.signIn(), /invalid|session|sign.in/i);
    assert.equal(await f.saved(), before);
    assert.deepEqual(await f.open().getOrCreateSyncKey(), f.key);
  });
}

test('Changing the service URL fences requests already in flight, even after changing back', async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  f.state.hold = async () => { entered.resolve(); await gate.promise; };
  const request = f.client.getSubscription();
  await entered.promise;
  f.client.setBaseUrl('http://127.0.0.1:1');
  f.client.setBaseUrl('http://127.0.0.1:0');
  gate.resolve();
  await assert.rejects(request, /changed/i);
});

test('Starting sign-out immediately revokes in-process access while the original key is being preserved', async t => {
  const f = await fixture(t);
  const wait = Promise.withResolvers(), entered = Promise.withResolvers();
  const keep = f.client.keepSyncKey.bind(f.client);
  t.mock.method(f.client, 'keepSyncKey', async session => { entered.resolve(); await wait.promise; return keep(session); });
  const before = f.client.accountGeneration;
  const done = f.client.signOut();
  await entered.promise;
  try {
    assert.notEqual(f.client.accountGeneration, before);
    assert.equal((await f.client.getSessionInfo()).signedIn, false);
    await assert.rejects(f.client.getSubscription(), /account|sign in/i);
    assert.equal(f.state.network, 0);
  } finally { wait.resolve(); await done; }
  await f.signIn();
  assert.deepEqual(await f.client.getOrCreateSyncKey(), f.key);
});

for (const kind of ['session', 'kept backup key']) {
  test(`Silent short write of the ${kind} cannot replace the only readable Cloud Sync key`, async t => {
    const f = await fixture(t);
    const original = await f.saved();
    const open = fs.open;
    let hit = false;
    fs.open = async (file, flags, ...args) => {
      const handle = await open(file, flags, ...args);
      const match = kind === 'session' ? file.startsWith(f.session + '.') : file.startsWith(path.join(f.root, 'premium-keys'));
      if (flags === 'wx' && match) {
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async data => { hit = true; await write(Buffer.from(data).subarray(0, 8)); };
      }
      return handle;
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(kind === 'session' ? f.client.setAutoSyncOnStop(true) : f.client.signOut());
    } finally { fs.open = open; syncBuiltinESMExports(); }
    assert.equal(hit, true);
    assert.equal(await f.saved(), original);
    if (kind !== 'session') {
      assert.equal((await f.client.getSessionInfo()).signedIn, false);
      await f.client.signOut(); // now the healthy drive can save the old key first
      await f.signIn();
    }
    assert.deepEqual(await f.open().getOrCreateSyncKey(), f.key);
  });
}
