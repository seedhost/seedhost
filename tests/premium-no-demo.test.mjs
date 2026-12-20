import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Premium is live: the desktop app must only ever talk to the real SeedHost Premium service.
// A "Local Demo Mode" let anyone switch on every add-on for free against a mock server running inside the app.
const FILES = [
  'apps/desktop/index.html',
  'apps/desktop/premium.js',
  'apps/desktop/main.ts',
  'apps/desktop/preload.cts',
  'apps/desktop/renderer.js',
  'apps/desktop/nav.js',
  'src/core/ipc-policy.ts',
];

test('the desktop app has no Premium demo mode', async () => {
  for (const file of FILES) {
    const text = await readFile(file, 'utf8');
    assert.doesNotMatch(text, /premiumStartDevMock/, `${file} still exposes premiumStartDevMock`);
    assert.doesNotMatch(text, /devMock/i, `${file} still references devMock`);
    assert.doesNotMatch(text, /Demo Mode|premium-demo-btn|premium-receipt-demo-btn|\(Demo\)/, `${file} still shows a Premium demo`);
  }
});

test('the desktop app never starts its own Premium service', async () => {
  const main = await readFile('apps/desktop/main.ts', 'utf8');
  assert.doesNotMatch(main, /new PremiumService\(/, 'main.ts must not run a Premium server inside the app');
  assert.doesNotMatch(main, /premium\/server\.js/, 'main.ts must not import the Premium server');
});
