// The dismiss button of a notice tells the app, so the notice stays away.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderer, appState, server } from '../tools/ui-renderer-fixture.mjs';

test('the dismiss button tells the app', async t => {
  const page = await renderer(t, { ...appState(server()), appNotice: 'Server started, but its public address could not be set up: x' });
  if (await page.locator('#setup-dialog').isVisible()) await page.locator('#setup-later').click();
  await page.locator('#app-notice-dismiss').click();
  assert.deepEqual(await page.evaluate(() => window.fixture.calls.filter(c => c.method === 'dismissAppNotice').map(c => c.payload)), [{ text: 'Server started, but its public address could not be set up: x' }]);
  await page.locator('#app-notice').waitFor({ state: 'hidden' }); // It fades out.
});
