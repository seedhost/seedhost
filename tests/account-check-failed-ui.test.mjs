// When the account check itself fails, the sign-in window says why and recovers without a restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderer, appState, server } from '../tools/ui-renderer-fixture.mjs';

test('a failed account check shows its reason, and the form opens up once it works', async t => {
  const status = { configured: true, signedIn: false, online: true, username: null, detail: 'x' };
  const page = await renderer(t, { ...appState(server()), account: { status } });
  await page.addInitScript(() => { window.fixture.failure = 'accountStatus'; });
  await page.reload(); await page.locator('#splash').waitFor({ state: 'hidden' });
  await page.evaluate(() => { for (const d of document.querySelectorAll('dialog[open]')) d.close(); document.getElementById('account-open').click(); });
  await page.waitForFunction(() => /Fixture refusal: accountStatus/.test(document.getElementById('account-unavailable').textContent));
  assert.equal(await page.locator('#account-submit').isDisabled(), true);
  await page.evaluate(() => { window.fixture.failure = null; document.getElementById('account-dialog').close(); document.getElementById('account-open').click(); });
  await page.waitForFunction(() => !document.getElementById('account-submit').disabled, null, { timeout: 5000 });
  assert.equal(await page.locator('#account-unavailable').isVisible(), false);
});
