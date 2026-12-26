// The windows for a recovery code: after sign-up, for a forgotten password, and in Account settings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderer, appState, server } from '../tools/ui-renderer-fixture.mjs';

const OLD = 'the first long password', NEXT = 'another long password 2';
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
