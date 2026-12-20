import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

async function launch(t, secrets) {
  const root = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'premium-cli-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(STRIPE_|SEEDHOST_|DEEPSEEK_|S3_)/.test(k)));
  const path = fileURLToPath(new URL('../dist/src/premium/cli.js', import.meta.url));
  const child = spawn(process.execPath, [path, '--root', root, '--host', '127.0.0.1', '--port', '0'], { env: { ...env, ...secrets } });
  const closed = once(child, 'close');
  t.after(async () => { if (child.exitCode === null) child.kill(); await closed; await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  let stderr = '';
  child.stderr.on('data', b => stderr += b);
  const line = await Promise.race([once(child.stdout, 'data').then(([b]) => String(b)), closed.then(() => '')]);
  return { stderr, info: line ? JSON.parse(line.split('PREMIUM_SERVICE=')[1]) : null };
}

test('Stripe test returns cannot open the installed app from an isolated desktop test', async t => {
  const { info } = await launch(t, { STRIPE_SECRET_KEY: 'sk_test_' + randomUUID() });
  assert.equal(info.stripeMode, 'test');
  for (const route of ['cancel', 'billing-return', 'success']) {
    const page = await (await fetch(info.baseUrl + '/premium/' + route)).text();
    assert.ok(!page.includes('seedhost://'), route);
  }
});

test('live Stripe cannot start with demo authentication or a placeholder signing secret', async t => {
  const key = 'sk_live_' + randomUUID();
  for (const config of [{ SEEDHOST_PREMIUM_DEV_MOCK: '1' }, { STRIPE_WEBHOOK_SECRET: 'whsec_replace_me' }]) {
    const { info, stderr } = await launch(t, { ...config, STRIPE_SECRET_KEY: key });
    assert.equal(info, null);
    assert.match(stderr, /Live Stripe/);
    assert.ok(!stderr.includes(key));
  }
});

test('live Stripe does not sell missing add-ons or fall back to the account VPS disk', async t => {
  const config = {
    STRIPE_SECRET_KEY: 'sk_live_' + randomUUID(), STRIPE_WEBHOOK_SECRET: 'whsec_' + randomUUID(),
    SEEDHOST_PREMIUM_PUBLIC_URL: 'https://premium.seedhost.org',
    SEEDHOST_ACCOUNT_CONFIG: 'apps/desktop/public-account-service.json',
    STRIPE_PORTAL_CONFIGURATION: 'bpc_fixture', STRIPE_PRICE_AGENT_STARTER: 'price_a', STRIPE_PRICE_AGENT_PRO: 'price_b',
    STRIPE_PRICE_SYNC_15GB: 'price_c', STRIPE_PRICE_SYNC_50GB: 'price_d', DEEPSEEK_API_KEY: randomUUID(),
    S3_ENDPOINT: 'https://example.org', S3_BUCKET: 'fixture', S3_ACCESS_KEY_ID: randomUUID(), S3_SECRET_ACCESS_KEY: randomUUID(),
    SEEDHOST_BACKUP_KEY: randomBytes(32).toString('hex'),
  };
  // SEEDHOST_BACKUP_KEY: live service records (Stripe customer links, cloud group keys) must be backed up off-server.
  for (const key of ['S3_ENDPOINT','DEEPSEEK_API_KEY','STRIPE_PRICE_AGENT_PRO','STRIPE_PORTAL_CONFIGURATION','SEEDHOST_PREMIUM_PUBLIC_URL','SEEDHOST_BACKUP_KEY']) {
    const result = await launch(t, { ...config, [key]: '' });
    assert.deepEqual(result.info, null, key);
    assert.match(result.stderr, /Live Stripe/);
  }
  const valid = await launch(t, config);
  assert.equal(valid.info?.stripeMode, 'live');
  assert.equal(valid.info.baseUrl, 'https://premium.seedhost.org');
});


test('restricted live keys get the same live guardrails; restricted test keys stay in test mode', async t => {
  const live = await launch(t, { STRIPE_SECRET_KEY: 'rk_live_' + randomUUID(), SEEDHOST_PREMIUM_DEV_MOCK: '1' });
  assert.equal(live.info, null);
  assert.match(live.stderr, /Live Stripe/);
  const sandbox = await launch(t, { STRIPE_SECRET_KEY: 'rk_test_' + randomUUID() });
  assert.equal(sandbox.info.stripeMode, 'test');
});
