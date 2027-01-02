// A saved login this PC can't read must never lock someone out of signing up or logging in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AccountService } from '../dist/src/core/accounts.js';
import { AccountIntegration } from '../dist/src/core/account-integration.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';

const vault = { encrypt: v => Buffer.from('ok:' + v), decrypt: v => { const s = v.toString(); if (!s.startsWith('ok:')) throw new Error('bad key'); return s.slice(3); } };
const password = 'test-only-long-secret';
async function setup(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'unreadable-'));
  const identity = await createIdentity(), directory = await createIdentity(), service = new AccountService(path.join(root, 'dir'), directory);
  await service.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const endpoint = { ...service.endpoint, fingerprint: directory.fingerprint };
  return { file: path.join(root, 'account.enc'), open: () => new AccountIntegration(root, identity, vault, undefined, endpoint) };
}

for (const [name, bytes] of [['damaged', Buffer.alloc(300)], ['empty', Buffer.alloc(0)], ['from an older account directory', vault.encrypt(JSON.stringify({ username: 'alice', token: 'a'.repeat(64), expiresAt: Date.now() + 1e9, service: { host: 'old.example', port: 1, fingerprint: 'b'.repeat(64) } }))]]) {
  test(`a saved login that is ${name} reads as signed out, and sign-up replaces it`, async t => {
    const f = await setup(t); await writeFile(f.file, bytes);
    const app = f.open(), status = await app.status();
    assert.deepEqual([status.configured, status.signedIn, status.username, status.savedLoginUnreadable], [true, false, null, true]);
    assert.match(status.detail, /couldn’t be read/);
    assert.deepEqual(await readFile(f.file), bytes, 'looking never changes the file');
    assert.equal((await app.authenticate('register', { username: 'alice', password })).signedIn, true);
    const reopened = await f.open().status();
    assert.deepEqual([reopened.signedIn, reopened.username, 'savedLoginUnreadable' in reopened], [true, 'alice', false]);
  });
}
