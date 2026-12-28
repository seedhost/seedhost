import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { launch, context } from '../tools/desktop-feature-qa-check.mjs';

async function setup(t, size, theme) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'launcher-ui-'));
  const { app, page, errors } = await launch(root);
  page.setDefaultTimeout(6000);
  t.after(async () => { await app.close(); assert.deepEqual(errors, []); });
  const qa = context({ app, page, root, size, theme });
  return { qa, page };
}
for (const [size, theme] of [[[960, 660], 'dark'], [[1280, 820], 'light']]) test(`Launcher picker, install result and save-for-friends (${theme})`, async t => {
  const { qa, page } = await setup(t, size, theme);
  await qa.reset(f => {
    f.serverMap.alpha.mods = f.state.server.mods = { server: [], client: [{ name: 'sodium.jar', size: 1250000 }] };
    f.responses = { listLaunchers: { value: ['Modrinth App', 'Prism Launcher', 'Minecraft Launcher', 'CurseForge'].map((name, i) => ({ id: ['modrinth', 'prism', 'minecraft', 'curseforge'][i], name, installed: i < 2, reason: i < 2 ? null : 'Not on this PC' })) },
      addPackToLauncher: { value: { launcher: 'prism', launcherName: 'Prism Launcher', instance: 'Mossy Hollow (SeedHost)', state: 'done', opened: true } }, exportClientMrpack: { value: {} } };
  });
  await qa.open(); await qa.tab('mods-tab'); await page.click('#installed-mods-toggle'); await page.click('#add-to-launcher');
  await page.waitForSelector('#launcher-list button');
  assert.equal(await page.locator('#launcher-list button:disabled').count(), 2);
  const icons = await page.locator('#launcher-list button img').evaluateAll(async images => Promise.all(images.map(async img => {
    await img.decode();
    return [img.closest('button').dataset.launcher, img.getAttribute('src'), img.naturalWidth >= 36, img.alt];
  })));
  assert.deepEqual(icons, ['modrinth', 'prism', 'minecraft', 'curseforge'].map(id => [id, `launcher-icons/${id}.png`, true, '']));
  await page.waitForTimeout(250);
  if (process.env.SEED_SHOTS) await page.screenshot({ path: path.join(process.env.SEED_SHOTS, `launcher-${theme}.png`) });
  assert.equal(await page.locator('#launcher-dialog').evaluate(n => n.scrollWidth <= n.clientWidth && n.getBoundingClientRect().bottom <= innerHeight), true);
  await page.click('[data-launcher=prism]'); await page.waitForSelector('#launcher-done');
  assert.match(await page.innerText('#launcher-done'), /Mossy Hollow/);
  await page.click('#launcher-again'); await page.click('#export-client-mrpack'); await page.waitForSelector('#launcher-dialog', { state: 'hidden' });
  const calls = await page.evaluate(() => window.dashboardFixture.read().calls);
  assert.deepEqual(calls.filter(c => c.method === 'addPackToLauncher').map(c => c.payload), [{ launcher: 'prism' }]);
  assert.ok(calls.some(c => c.method === 'exportClientMrpack'));
});

test('Timers survive polling and hovering; expired requests stay unread and do not return', async t => {
  const { qa, page } = await setup(t, [1000, 700], 'dark');
  await page.addInitScript(() => { new MutationObserver((_, obs) => { if (document.documentElement) { document.documentElement.dataset.noticeSpeed = '15'; obs.disconnect(); } }).observe(document, { childList: true }); });
  await qa.reset(f => { f.accountStatus = { configured: true, signedIn: true, online: true, username: 'pugsy' }; });
  await page.waitForFunction(() => document.querySelector('#account-heading').textContent === '@pugsy');
  await page.evaluate(() => window.seedNotifications.crash('alpha', { category: 'memory', headline: 'Mossy Hollow needs memory' }));
  const banner = page.locator('#notify-banner'); await banner.hover(); await page.waitForTimeout(1050);
  assert.ok(await banner.isVisible()); await page.mouse.move(4, 4);
  await page.evaluate(() => { const f = window.dashboardFixture.read(); f.state.appNotice = 'A background warning'; window.dashboardFixture.set(f); document.dispatchEvent(new Event('visibilitychange')); });
  const notice = page.locator('#app-notice'); await notice.waitFor();
  for (let i = 0; i < 9; i++) { await page.evaluate(() => window.seedDashboard.refresh()); await page.waitForTimeout(165); }
  assert.equal(await banner.isVisible(), false);
  assert.equal(await page.textContent('#notifications-count'), '1');
  assert.equal(await notice.isVisible(), false);
  await page.evaluate(() => { const f = window.dashboardFixture.read(); f.state.appNotice = 'Different warning'; window.dashboardFixture.set(f); document.dispatchEvent(new Event('visibilitychange')); });
  await notice.waitFor(); assert.equal(await notice.innerText(), 'Different warning');
});
