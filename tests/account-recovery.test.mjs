// Getting back into an account: a forgotten password with a recovery code, and a ninth PC when an old one is gone.
// A real directory service on loopback; throwaway identities.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { AccountClient, AccountService } from '../dist/src/core/accounts.js';
import { AccountIntegration } from '../dist/src/core/account-integration.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';
import { renderer, appState, server } from '../tools/ui-renderer-fixture.mjs';

const OLD = 'the first long password', NEXT = 'another long password 2';
const vault = { encrypt: v => Buffer.from([...Buffer.from(v)].map(b => b ^ 0x5a)), decrypt: v => Buffer.from([...v].map(b => b ^ 0x5a)).toString() };
async function directory(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'sh-recovery-')), identity = await createIdentity(), service = new AccountService(path.join(root, 'directory'), identity); await service.listen();
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const endpoint = { ...service.endpoint, fingerprint: identity.fingerprint }, pc = async () => new AccountClient(await createIdentity(), endpoint);
  return { root, service, endpoint, pc, fresh: () => service.rates.clear() };
}

test('a ninth PC can sign in: the PC that signed in longest ago is signed out', async t => {
  const f = await directory(t), pcs = [], tokens = [];
  for (let i = 0; i < 9; i++) {
    const pc = await f.pc(); f.fresh(); pcs.push(pc);
    tokens.push((await pc.call(i ? 'login' : 'register', { username: 'alice', password: OLD })).token); await new Promise(resolve => setTimeout(resolve, 3));
  }
  await assert.rejects(pcs[0].call('me', { token: tokens[0] }), /Sign in again/);
  for (let i = 1; i < 9; i++) assert.equal((await pcs[i].call('me', { token: tokens[i] })).username, 'alice');
});

test('a recovery code sets a new password once, signs every PC out, and keeps friends and the account id', async t => {
  const f = await directory(t), home = await f.pc(), friend = await f.pc();
  const { token } = await home.call('register', { username: 'alice', password: OLD }), bob = await friend.call('register', { username: 'bob', password: OLD });
  assert.ok((await home.call('capabilities', {})).features.includes('recovery-codes'));
  await home.call('friend-send', { token, username: 'bob' }); const [ask] = (await friend.call('friend-inbox', { token: bob.token })).requests; await friend.call('friend-accept', { token: bob.token, id: ask.id });
  await assert.rejects(home.call('recovery-code', { token, password: 'not the password' }), /Current password is incorrect/);
  const first = (await home.call('recovery-code', { token, password: OLD })).code, { code } = await home.call('recovery-code', { token, password: OLD });
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/); assert.notEqual(code, first);
  assert.equal((await readFile(path.join(f.root, 'directory', 'accounts.sqlite'))).includes(Buffer.from(code.replaceAll('-', ''))), false, 'the directory keeps only a digest');
  const lost = await f.pc(), wrong = /Username or recovery code is incorrect/;
  await assert.rejects(lost.call('recover', { username: 'alice', code: first, password: NEXT }), wrong, 'a newer code replaces it');
  await assert.rejects(lost.call('recover', { username: 'nobody', code, password: NEXT }), wrong, 'a missing name reads the same'); await assert.rejects(lost.call('recover', { username: 'bob', code, password: NEXT }), wrong);
  await assert.rejects(lost.call('recover', { username: 'alice', code, password: 'short' }), /12–128/);
  // Renaming keeps the code: it belongs to the account, not to the name.
  f.fresh(); await home.call('update-profile', { token, username: 'alicia', currentPassword: OLD });
  const back = await lost.call('recover', { username: 'Alicia', code: code.toLowerCase().replaceAll('-', ' '), password: NEXT });
  assert.equal(back.username, 'alicia'); assert.deepEqual((await lost.call('friend-list', { token: back.token })).friends.map(r => r.username), ['bob']);
  await assert.rejects(home.call('me', { token }), /Sign in again/); await assert.rejects(home.call('login', { username: 'alicia', password: OLD }), /incorrect/);
  await assert.rejects(lost.call('recover', { username: 'alicia', code, password: OLD }), wrong, 'a code works once');
});

test('guessing codes is limited per account, whatever PC it comes from', async t => {
  const f = await directory(t); await (await f.pc()).call('register', { username: 'alice', password: OLD }); f.fresh();
  let refused; for (let i = 0; i < 12 && !refused; i++) await (await f.pc()).call('recover', { username: 'alice', code: '00000-00000-00000-00000', password: NEXT }).catch(e => { if (/Too many/.test(e.message)) refused = i; });
  assert.ok(refused >= 5 && refused <= 10, String(refused));
});

test('the app gets a code with sign-up and after recovering, and works with a directory that has none yet', async t => {
  const f = await directory(t), app = async name => new AccountIntegration(path.join(f.root, name), await createIdentity(), vault, {}, f.endpoint);
  const one = await app('one'), made = await one.authenticate('register', { username: 'alice', password: OLD }); assert.equal(made.signedIn, true); assert.match(made.recoveryCode, /^.{5}-/);
  assert.equal('recoveryCode' in await one.authenticate('login', { username: 'alice', password: OLD }), false, 'signing in never replaces it');
  const two = await app('two'), back = await two.recover({ username: 'alice', code: made.recoveryCode, password: NEXT }); assert.equal(back.username, 'alice'); assert.notEqual(back.recoveryCode, made.recoveryCode);
  assert.match((await two.newRecoveryCode(NEXT)).recoveryCode, /^.{5}-/);
  const old = await app('old'), call = old.client.call.bind(old.client); old.client.call = async (op, p) => { if (/recover/.test(op)) throw new Error('Unsupported account operation'); return op === 'capabilities' ? { protocol: 2, features: ['profiles'] } : call(op, p); };
  f.fresh(); const plain = await old.authenticate('register', { username: 'carol', password: OLD }); assert.equal(plain.signedIn, true); assert.equal('recoveryCode' in plain, false);
  await assert.rejects(old.recover({ username: 'carol', code: made.recoveryCode, password: NEXT }), /not available yet/);
});

test('IPC checks both requests', () => {
  const url = 'file:///x', ask = (method, p) => validateCall(method, p, url, url, { senderId: 1, expectedSenderId: 1, isMainFrame: true }), good = { username: 'Alice', code: '00000-aaaaa 00000-00000', password: NEXT };
  assert.deepEqual(ask('accountRecover', good), { username: 'alice', code: '00000AAAAA0000000000', password: NEXT }); assert.deepEqual(ask('accountRecoveryCode', { password: OLD }), { password: OLD });
  for (const bad of [{ ...good, code: 'x' }, { ...good, password: 'short' }, { ...good, token: 'x' }, { username: 'alice' }]) assert.throws(() => ask('accountRecover', bad));
  assert.throws(() => ask('accountRecoveryCode', {}));
});

const signedOut = { configured: true, signedIn: false, online: true, username: null, detail: 'x' }, signedIn = { ...signedOut, signedIn: true, username: 'alice' };
async function open(t, status, responses) {
  const page = await renderer(t, { ...appState(server()), account: { status } });
  await page.evaluate(replies => { const call = window.seedhost.call; window.seedhost = { ...window.seedhost, call: async (method, p) => { const real = await call(method, p); return replies[method] ? replies[method].value : real; } }; }, responses);
  if (await page.locator('#setup-dialog').isVisible()) await page.locator('#setup-later').click();
  return page;
}
const calls = (page, method) => page.evaluate(name => window.fixture.calls.filter(c => c.method === name).map(c => c.payload), method);

test('sign-up shows the code before anything else, and says what it is for', async t => {
  const page = await open(t, signedOut, { accountRegister: { value: { ...signedIn, recoveryCode: 'AAAAA-BBBBB-CCCCC-DDDDD' } } });
  await page.locator('#account-dialog').waitFor(); await page.locator('#splash').waitFor({ state: 'hidden' });
  if (await page.locator('#account-submit').textContent() !== 'Sign up') await page.locator('#account-mode').click();
  assert.match(await page.locator('#account-password-help').textContent(), /can’t be reset without your recovery code/); assert.equal(await page.locator('#account-forgot').isVisible(), false);
  await page.locator('#account-username').fill('alice'); await page.locator('#account-password').fill(OLD); await page.locator('#account-submit').click();
  await page.locator('#account-recovery').waitFor(); assert.equal(await page.locator('#account-recovery-code').textContent(), 'AAAAA-BBBBB-CCCCC-DDDDD');
  await page.keyboard.press('Escape'); assert.equal(await page.locator('#account-recovery').isVisible(), true, 'one key press can’t lose it');
  await page.locator('#account-recovery-done').click(); await page.locator('#account-dialog').waitFor({ state: 'hidden' }); assert.equal(await page.locator('#account-recovery-code').textContent(), '');
});

test('“Forgot password?” takes the code and a new password', async t => {
  const page = await open(t, signedOut, { accountRecover: { value: { ...signedIn, recoveryCode: 'EEEEE-FFFFF-GGGGG-HHHHH' } } });
  await page.locator('#account-dialog').waitFor(); await page.locator('#splash').waitFor({ state: 'hidden' });
  if (await page.locator('#account-submit').textContent() !== 'Log in') await page.locator('#account-mode').click();
  await page.locator('#account-forgot').click(); assert.equal(await page.locator('#account-title').textContent(), 'Set a new password');
  await page.locator('#account-username').fill('alice'); await page.locator('#account-code').fill('aaaaa-bbbbb-ccccc-ddddd'); await page.locator('#account-password').fill(NEXT); await page.locator('#account-submit').click();
  await page.locator('#account-recovery').waitFor(); assert.deepEqual(await calls(page, 'accountRecover'), [{ username: 'alice', code: 'aaaaa-bbbbb-ccccc-ddddd', password: NEXT }]);
  assert.equal(await page.locator('#account-recovery-code').textContent(), 'EEEEE-FFFFF-GGGGG-HHHHH', 'the used code is replaced');
});

test('someone already signed in can get a code in Account settings', async t => {
  const page = await open(t, signedIn, { accountRecoveryCode: { value: { recoveryCode: 'AAAAA-BBBBB-CCCCC-DDDDD' } } });
  await page.locator('#profile-open').click(); await page.locator('#profile-recovery').click(); assert.match(await page.locator('#account-profile-feedback').textContent(), /current password/i); assert.deepEqual(await calls(page, 'accountRecoveryCode'), []);
  await page.locator('#profile-current-password').fill(OLD); await page.locator('#profile-recovery').click();
  await page.locator('#account-recovery').waitFor(); assert.deepEqual(await calls(page, 'accountRecoveryCode'), [{ password: OLD }]); assert.equal(await page.locator('#profile-current-password').inputValue(), '');
});
