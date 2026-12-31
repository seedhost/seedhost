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
  assert.match(await page.innerText('[data-launcher=modrinth]'), /unpublished/i);
  assert.doesNotMatch(await page.innerText('[data-launcher=prism]'), /unpublished/i);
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

test('Modrinth handoff explains the warning and identifies the exact local file', async t => {
  const { qa, page } = await setup(t, [960, 660], 'dark');
  await qa.reset(f => {
    f.serverMap.alpha.mods = f.state.server.mods = { server: [], client: [{ name: 'sodium.jar', size: 1250000 }] };
    f.responses = { listLaunchers: { value: [{ id: 'modrinth', name: 'Modrinth App', installed: true, reason: null }] },
      addPackToLauncher: { value: { launcher: 'modrinth', launcherName: 'Modrinth App', instance: 'Mossy Hollow (SeedHost)', state: 'handed', opened: true } } };
  });
  await qa.open(); await qa.tab('mods-tab'); await page.click('#installed-mods-toggle'); await page.click('#add-to-launcher');
  await page.click('[data-launcher=modrinth]'); await page.waitForSelector('#launcher-done');
  const text = await page.innerText('#launcher-done');
  assert.match(text, /Unknown file/i);
  assert.ok(text.includes('Mossy Hollow (SeedHost).mrpack'));
  assert.match(text, /trust/i);
  if (process.env.SEED_SHOTS) await page.locator('#launcher-dialog').screenshot({ path: path.join(process.env.SEED_SHOTS, 'modrinth-done.png') });
});

/** Banners run 15 times faster. */
const quick = page => page.addInitScript(() => { new MutationObserver((_, obs) => { if (document.documentElement) { document.documentElement.dataset.noticeSpeed = '15'; obs.disconnect(); } }).observe(document, { childList: true }); });
const gone = (page, id) => page.waitForFunction(id => document.getElementById(id).dataset.notice === 'done', id);
/** Fill a banner in the way renderer.js does. */
const show = (page, id, textId, text) => page.evaluate(([id, textId, text]) => { document.getElementById(textId).textContent = text; document.getElementById(id).hidden = false; }, [id, textId, text]);

/** A real failed action: copying with the clipboard blocked. */
const failCopy = page => page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('blocked'); } } }); const b = document.getElementById('copy-fingerprint'); b.disabled = false; b.click(); });

test('An error that left makes room for the update; an update nobody could see is still there afterwards', async t => {
  const { qa, page } = await setup(t, [1000, 700], 'dark');
  await quick(page); await qa.reset();
  const update = page.locator('#update-banner');
  await show(page, 'update-banner', 'update-banner-title', 'SeedHost 9.9.9 is available'); await update.waitFor(); await failCopy(page);
  await page.locator('#error-banner').waitFor(); await update.waitFor({ state: 'hidden', timeout: 700 });
  await gone(page, 'error-banner'); await update.waitFor();
  await page.evaluate(() => { document.getElementById('update-banner').hidden = true; });
  await page.evaluate(() => { document.getElementById('incoming-handoff').hidden = false; });
  await show(page, 'update-banner', 'update-banner-title', 'SeedHost 9.9.9 is available');
  await page.waitForTimeout(1300); // Longer than its reading time.
  await page.evaluate(() => { document.getElementById('incoming-handoff').hidden = true; });
  await update.waitFor(); await gone(page, 'update-banner');
});

test('Signed out too, a missed error is in the bell, and the same failure again shows again', async t => {
  const { qa, page } = await setup(t, [1000, 700], 'dark');
  await quick(page); await qa.reset();
  await failCopy(page); await page.locator('#error-banner').waitFor(); await gone(page, 'error-banner');
  assert.match(await page.locator('#notifications-list').textContent(), /Copy failed: blocked/);
  await failCopy(page); await page.locator('#error-banner').waitFor({ timeout: 700 });
});

test('A missed address warning is in the bell, and opening it there brings the banner back', async t => {
  const { qa, page } = await setup(t, [1000, 700], 'dark');
  await quick(page); await qa.reset(f => { f.accountStatus = { configured: true, signedIn: true, online: true, username: 'pugsy' }; f.state.addressHealth = { deleted: [{ serverId: 'alpha', name: 'Mossy Hollow', kind: 'own', what: 'tunnel' }], offers: [] }; });
  await page.waitForFunction(() => document.querySelector('#account-heading').textContent === '@pugsy');
  await gone(page, 'address-health-banner');
  const entry = page.locator('#notifications-list button', { hasText: 'was deleted on playit.gg' });
  assert.equal(await entry.count(), 1);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('seedhost-notification-open', { detail: { destination: 'server', serverId: 'alpha' } })));
  assert.equal(await page.evaluate(() => 'notice' in document.getElementById('address-health-banner').dataset), false);
});

test('The launcher result shows even when reading the world again fails', async t => {
  const { qa, page } = await setup(t, [1000, 700], 'dark');
  await qa.reset(f => {
    f.serverMap.alpha.mods = f.state.server.mods = { server: [], client: [{ name: 'sodium.jar', size: 1250000 }] };
    f.responses = { listLaunchers: { value: [{ id: 'curseforge', name: 'CurseForge', installed: true, reason: null }] }, addPackToLauncher: { failNextRead: true, value: { launcher: 'curseforge', launcherName: 'CurseForge', instance: 'Mossy Hollow (SeedHost)', state: 'pick', opened: true, file: 'C:/Downloads/pack.zip' } } };
  });
  await qa.open(); await qa.tab('mods-tab'); await page.click('#installed-mods-toggle'); await page.click('#add-to-launcher');
  await page.waitForSelector('#launcher-list button');
  // Fail the read after the launcher answers, not a background poll before the click.
  await page.click('[data-launcher=curseforge]'); await page.waitForSelector('#launcher-done');
  assert.match(await page.innerText('#launcher-done'), /pack\.zip/);
});

test('Timers survive polling and hovering; expired requests stay unread and do not return', async t => {
  const { qa, page } = await setup(t, [1000, 700], 'dark');
  await quick(page);
  await qa.reset(f => { f.accountStatus = { configured: true, signedIn: true, online: true, username: 'pugsy' }; });
  await page.waitForFunction(() => document.querySelector('#account-heading').textContent === '@pugsy');
  await page.evaluate(() => window.seedNotifications.crash('alpha', { category: 'memory', headline: 'Mossy Hollow needs memory' }));
  // This fixture's banners last about a second. A plain hover() first waits for the entry animation and can miss it.
  const banner = page.locator('#notify-banner'); await banner.hover({ force: true }); await page.waitForTimeout(1050);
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

test('launcher keeps the graphics choice and conflicting mod names visible', async t=>{
  const {qa,page}=await setup(t,[960,660],'dark');
  await qa.reset(f=>{
    f.serverMap.alpha.terrain=f.state.server.terrain={enabled:true,playersMissing:[]};
    f.serverMap.alpha.mods=f.state.server.mods={server:[],client:[{name:'iris.jar',size:1234}]};
    f.responses={listLaunchers:{value:[{id:'prism',name:'Prism Launcher',installed:true}]},addPackToLauncher:{error:'Client pack not ready: Voxy doesn’t work together with Iris. Choose a compatible version.'}};
  });
  await qa.open();await qa.tab('mods-tab');await page.click('#installed-mods-toggle');await page.click('#add-to-launcher');
  assert.match(await page.innerText('#launcher-choose'),/Voxy.*Photon/);
  await page.click('#launcher-list button');await page.waitForSelector('#launcher-error');
  assert.match(await page.innerText('#launcher-error'),/Voxy.*Iris/);
});
