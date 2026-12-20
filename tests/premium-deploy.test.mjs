import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('Premium runs independently of the account directory on the shared VPS', async () => {
  const file = name => readFile('packaging/premium/' + name, 'utf8');
  const unit = await file('seedhost-premium.service');
  assert.match(unit, /^User=seedhost-premium$/m);
  assert.match(unit, /^WorkingDirectory=\/opt\/seedhost-premium$/m);
  assert.match(unit, /^ExecStart=\/usr\/local\/bin\/node \/opt\/seedhost-premium\/dist\/src\/premium\/cli.js$/m);
  assert.match(unit, /^UMask=0077$/m);
  const example = await file('.env.example');
  assert.match(example, /^SEEDHOST_ACCOUNT_CONFIG=\/opt\/seedhost-premium\/apps\/desktop\/public-account-service.json$/m);
  assert.match(example, /^STRIPE_PORTAL_CONFIGURATION=/m);
  const proxy = await file('haproxy-shared.cfg');
  assert.match(proxy, /req\.ssl_sni -i premium\.seedhost\.org/);
  assert.match(proxy, /default_backend accounts_tls/);
  assert.match(proxy, /127\.0\.0\.1:47641 send-proxy\b/);
  assert.match(proxy, /127\.0\.0\.1:47650/);
});
