import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Exercise the actual installer CLI with disposable credentials and a loopback Stripe contract fixture.
async function setup(t, tax = 'active') {
  const root = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), 'stripe-cli-'));
  const key = 'sk_test_' + randomUUID();
  const secret = 'whsec_' + randomUUID();
  const calls = [], portals = [], endpoints = [], prices = [];
  const api = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let body = '';
    for await (const chunk of req) body += chunk;
    const form = Object.fromEntries(new URLSearchParams(body));
    const route = `${req.method} ${url.pathname}`;
    calls.push({ route, form, version: req.headers['stripe-version'] });
    let result;
    switch (route) {
      case 'GET /v1/tax/settings': result = { status: tax }; break;
      case 'GET /v1/prices': result = { data: prices.filter(p => p.lookup_key === url.searchParams.get('lookup_keys[]')) }; break;
      case 'POST /v1/products': result = { id: `prod_${prices.length}` }; break;
      case 'POST /v1/prices':
        result = { id: `price_${prices.length}`, ...form, unit_amount: Number(form.unit_amount), recurring: { interval: 'month', interval_count: 1 } };
        prices.push(result); break;
      case 'GET /v1/billing_portal/configurations': result = { data: portals }; break;
      case 'POST /v1/billing_portal/configurations':
        result = { id: 'bpc_1', active: true, metadata: { seedhost: form['metadata[seedhost]'] } };
        portals.push(result); break;
      case 'POST /v1/billing_portal/configurations/bpc_1': result = portals[0]; break;
      case 'GET /v1/webhook_endpoints': result = { data: endpoints }; break;
      case 'POST /v1/webhook_endpoints': {
        const endpoint = { id: 'we_1', url: form.url, status: 'enabled', enabled_events: Object.keys(form).filter(k => k.startsWith('enabled_events')).map(k => form[k]) };
        endpoints.push(endpoint); result = { ...endpoint, secret }; break;
      }
      default:
        if (/^POST \/v1\/products\/prod_\d+$/.test(route)) { result = { id: url.pathname.split('/').pop(), ...form }; break; }
        res.statusCode = 400; result = { error: { message: 'Unexpected request: ' + route } };
    }
    res.end(JSON.stringify(result));
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => { api.closeAllConnections(); api.close(); await rm(root, { recursive: true, force: true }); });
  const file = path.join(root, '.premium.test.env');
  const invoke = (auth = key, out = file) => promisify(execFile)(process.execPath, ['tools/setup-stripe-products.mjs', '--api-base',
    `http://127.0.0.1:${api.address().port}`, '--webhook-url', 'https://premium.example.org/v1/webhooks/stripe', '--write-env', out],
    { env: { ...process.env, STRIPE_SECRET_KEY: auth } });
  return { invoke, file, calls, key, secret, prices, portals, endpoints };
}

test('Stripe setup writes secrets only to a private env file and never logs them', async t => {
  const f = await setup(t);
  const { stdout, stderr } = await f.invoke();
  const text = await readFile(f.file, 'utf8');
  for (const value of [f.key, f.secret]) {
    assert.ok(text.includes(value));
    assert.equal((stdout + stderr).includes(value), false, 'leaked a secret in CLI output');
  }
});

test('Stripe bootstrap checks tax before creating anything and refuses a live key without explicit opt-in', async t => {
  const f = await setup(t, 'pending');
  await assert.rejects(f.invoke(), /Stripe Tax/);
  assert.deepEqual(f.calls.map(c => c.route), ['GET /v1/tax/settings']);
  await assert.rejects(f.invoke('sk_live_' + randomUUID()), /--live/);
  assert.equal(f.calls.length, 1);
});

test('Stripe bootstrap accepts least-privilege restricted keys and keeps the live opt-in', async t => {
  const f = await setup(t);
  await f.invoke('rk_test_' + randomUUID());
  assert.ok((await readFile(f.file, 'utf8')).includes('STRIPE_PRICE_SYNC_50GB=price_'));
  await assert.rejects(f.invoke('rk_live_' + randomUUID(), f.file + '.live'), /--live/);
});

test('Stripe bootstrap reuses monthly prices, webhook and the named portal; protects an existing env', async t => {
  const f = await setup(t);
  await f.invoke();
  const first = await readFile(f.file, 'utf8');
  const n = f.calls.length;
  await assert.rejects(f.invoke(), /already exists/);
  assert.equal(f.calls.length, n);
  assert.ok((await readFile(f.file, 'utf8')) === first);
  await f.invoke(f.key, f.file + '.other.env');
  assert.equal(f.prices.length, 4);
  assert.deepEqual(f.prices.map(p => p.unit_amount), [250, 500, 250, 500]);
  assert.ok(f.prices.every(p => p.tax_behavior === 'exclusive' && p['recurring[interval]'] === 'month'));
  assert.equal(f.portals.length, 1);
  assert.equal(f.endpoints.length, 1);
  assert.ok(first.includes('STRIPE_PORTAL_CONFIGURATION=bpc_1'));
  assert.ok(f.endpoints[0].enabled_events.includes('checkout.session.async_payment_succeeded'));
  assert.ok(f.endpoints[0].enabled_events.includes('checkout.session.async_payment_failed'));
  for (const evt of ['charge.refunded', 'charge.dispute.created', 'charge.dispute.closed']) assert.ok(f.endpoints[0].enabled_events.includes(evt), evt);
});

test('the bootstrap pins the same Stripe API version as the service', async t => {
  const { STRIPE_API_VERSION } = await import('../dist/src/premium/stripe.js');
  assert.equal(STRIPE_API_VERSION, '2026-12-16.endive');
  const f = await setup(t);
  await f.invoke();
  assert.ok(f.calls.length > 0);
  for (const call of f.calls) assert.equal(call.version, STRIPE_API_VERSION, call.route);
});

test('a new webhook endpoint receives events in the pinned API version', async t => {
  const { STRIPE_API_VERSION } = await import('../dist/src/premium/stripe.js');
  const f = await setup(t);
  await f.invoke();
  const created = f.calls.find(c => c.route === 'POST /v1/webhook_endpoints');
  assert.ok(created, 'endpoint created');
  assert.equal(created.form.api_version, STRIPE_API_VERSION);
});

test('reused prices get their product name, description and tax code brought up to date', async t => {
  const f = await setup(t);
  await f.invoke();
  const created = f.calls.filter(c => c.route === 'POST /v1/products').map(c => c.form);
  assert.equal(created.length, 4);
  await f.invoke(f.key, f.file + '.again.env');
  const synced = f.calls.filter(c => /^POST \/v1\/products\/prod_\d+$/.test(c.route));
  assert.deepEqual(synced.map(c => c.route), f.prices.map(p => `POST /v1/products/${p.product}`));
  for (const [i, call] of synced.entries()) {
    for (const field of ['name', 'description', 'tax_code']) assert.equal(call.form[field], created[i][field], field);
  }
  assert.equal(f.calls.filter(c => c.route === 'POST /v1/products').length, 4, 'no duplicate products');
  assert.ok(created.every(p => !/end-to-end/i.test(p.description)), 'Cloud Sync wording must not promise end-to-end encryption');
});
