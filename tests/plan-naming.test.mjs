// The paid AI plan has one customer-facing name everywhere: "Agentic Server Engineer" (app UI, server messages,
// Stripe products created by tools/setup-stripe-products.mjs, and docs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const FILES = [
  'apps/desktop/index.html',
  'apps/desktop/premium.js',
  'apps/desktop/nav.js',
  'apps/desktop/renderer.js',
  'src/premium/server.ts',
  'src/premium/plans.ts',
  'src/core/agentic-helper.ts',
  'tools/setup-stripe-products.mjs',
  'docs/premium-deploy.md',
];

test('the AI plan is called "Agentic Server Engineer" everywhere a customer can see it', async () => {
  for (const file of FILES) {
    const text = await readFile(file, 'utf8');
    assert.doesNotMatch(text, /AI Server Helper/, `${file} still says "AI Server Helper"`);
    assert.doesNotMatch(text, /Agentic Helper/i, `${file} still says "Agentic Helper"`);
    assert.doesNotMatch(text, /\bAI Helper\b/, `${file} still says "AI Helper"`);
  }
});

test('Stripe product names match the plan names shown in the app', async () => {
  const tool = await readFile('tools/setup-stripe-products.mjs', 'utf8');
  const plans = await readFile('src/premium/plans.ts', 'utf8');
  for (const name of ['Agentic Server Engineer Standard', 'Agentic Server Engineer Pro', 'Cloud Sync 15 GB', 'Cloud Sync 50 GB']) {
    assert.match(plans, new RegExp(`name: '${name}'`), `plans.ts lacks ${name}`);
    assert.match(tool, new RegExp(`name: 'SeedHost Premium — ${name}'`), `Stripe product for ${name}`);
  }
});

// Personal Cloud Sync backups are encrypted on the PC, but group worlds kept in SeedHost Cloud are encrypted with a
// key the server holds, so the Cloud Sync plan as a whole must never be advertised as end-to-end encrypted.
test('Cloud Sync is never advertised as end-to-end encrypted', async () => {
  for (const file of ['apps/desktop/index.html', 'apps/desktop/premium.js', 'src/premium/plans.ts', 'tools/setup-stripe-products.mjs']) {
    assert.doesNotMatch(await readFile(file, 'utf8'), /end-to-end encrypted/i, `${file} claims end-to-end encryption`);
  }
});
