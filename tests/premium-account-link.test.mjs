import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Premium follows the SeedHost account: there is no second sign-in form, the app links the account it is
// already signed in with, and signing out of SeedHost signs out of Premium.
test('the Premium tab has no username/password form of its own', async () => {
  const html = await readFile('apps/desktop/index.html', 'utf8');
  for (const id of ['premium-signin-form', 'premium-username', 'premium-password', 'premium-signout-btn']) {
    assert.doesNotMatch(html, new RegExp(`id="${id}"`), `index.html still has #${id}`);
  }
  const js = await readFile('apps/desktop/premium.js', 'utf8');
  assert.doesNotMatch(js, /'premiumSignIn'/, 'premium.js still signs in with a password');
  assert.match(js, /seedhost-open-account/, 'premium.js opens the SeedHost account sign-in when needed');
});

test('the app links Premium to the signed-in SeedHost account with a ticket', async () => {
  const main = await readFile('apps/desktop/main.ts', 'utf8');
  assert.match(main, /serviceTicket\('premium'\)/);
  assert.match(main, /signInWithTicket\(/);
  const policy = await readFile('src/core/ipc-policy.ts', 'utf8');
  assert.doesNotMatch(policy, /'premiumSignIn'/, 'the renderer can no longer send passwords to Premium');
  const accounts = await readFile('apps/desktop/accounts.js', 'utf8');
  assert.match(accounts, /seedhost-open-account/, 'accounts.js opens its sign-in dialog for Premium');
});

test('signing out of SeedHost tells the Premium tab to refresh', async () => {
  const accounts = await readFile('apps/desktop/accounts.js', 'utf8');
  const start = accounts.indexOf("$('account-signout').addEventListener");
  assert.ok(start > 0);
  const handler = accounts.slice(start, accounts.indexOf('});});', start));
  // Not seedhost-account-changed: that re-runs the account check, which would pop the login dialog right after sign-out.
  assert.doesNotMatch(handler, /changed\(\)/, 'sign-out must not re-run the account check');
  assert.match(handler, /seedhost-premium-account/, 'the sign-out handler must tell Premium');
  const premium = await readFile('apps/desktop/premium.js', 'utf8');
  assert.match(premium, /addEventListener\('seedhost-premium-account'/, 'the Premium tab refreshes on that event');
});
