// The first hour, in the window: the end of the setup guide, and a plain Vanilla world’s version.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderer, appState, server } from '../tools/ui-renderer-fixture.mjs';

test('“Go to my server” opens the server, where Start is', async t => {
  const page = await renderer(t, { ...appState(server()), onboarding: { version: 1, step: 'ready', dismissed: false, completed: false, skipped: [], draft: { name: 'Weekend world', loader: 'vanilla', gameVersion: '1.21.1', memoryMiB: 2048 }, error: null } });
  if (!await page.locator('#setup-dialog').isVisible()) await page.locator('#nav-setup').click();
  await page.locator('#setup-next').click();
  await page.waitForFunction(() => !document.querySelector('#setup-dialog').open);
  await page.locator('#start-server').waitFor({ state: 'visible', timeout: 3000 });
});

test('a Vanilla world shows its version in its header', async t => {
  const page = await renderer(t, appState({ ...server(), modTarget: { loader: null, gameVersion: null, detected: true }, kind: { loader: 'vanilla', gameVersion: '1.21.1' } }));
  assert.match(await page.locator('body').textContent(), /Java server · Vanilla 1\.21\.1/);
});
