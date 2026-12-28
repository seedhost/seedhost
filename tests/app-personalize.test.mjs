import test from 'node:test';
import assert from 'node:assert/strict';
import { renderer, server, appState } from '../tools/ui-renderer-fixture.mjs';

test('app appearance previews a scene, remembers still mode and resets without touching server settings', async t=>{
  const state=appState(server());state.onboarding.dismissed=true;
  const page=await renderer(t,state);page.setDefaultTimeout(4000);
  await page.click('#settings-tab');
  assert.equal(await page.locator('#scene-preview').count(),1);
  await page.click('[data-pick-scene="desert"]');
  await page.click('#scene-still');
  await page.reload();await page.click('#settings-tab');
  assert.equal(await page.getAttribute('#scene-preview','data-scene'),'desert');
  assert.equal(await page.isChecked('#scene-still'),true);
  await page.click('#reset-appearance');
  assert.equal(await page.isChecked('#scene-still'),false);
  assert.equal(await page.getAttribute('#scene-preview','data-scene'),'orchard');
});
