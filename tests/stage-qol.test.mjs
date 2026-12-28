import test from 'node:test';
import assert from 'node:assert/strict';
import { renderer, server, appState } from '../tools/ui-renderer-fixture.mjs';

test('the six game types have six symbols, and the guide grows all the way on its first screen', async t => {
  const page = await renderer(t);
  const symbols = await page.locator('.option-tiles-loaders .loader-icon img').evaluateAll(nodes => nodes.filter(n => n.complete && n.naturalWidth === 192).map(n => n.getAttribute('src')));
  assert.equal(new Set(symbols).size, 6);
  await page.waitForFunction(() => document.querySelector('#setup-dialog').open);
  await page.evaluate(() => Promise.all(document.querySelector('.setup-art .sprout img').getAnimations().map(a => a.finished)));
  assert.equal(await page.locator('.setup-art .sprout img').evaluate(n => new DOMMatrix(getComputedStyle(n).transform).m41), 0);
});

test('setup offers a launcher only for a client pack; the world menu closes with Escape', async t => {
  const world = server(); world.modTarget = { loader:'fabric', gameVersion:'26.3' };
  world.mods.server.push({ name:'server.jar' });
  const page = await renderer(t, appState(world));
  assert.equal(await page.locator('#setup-extras [role=switch]').count(), 2);
  assert.equal(await page.locator('#setup-launcher').evaluate(el => el.hidden), true);
  await page.evaluate(() => window.fixture.state.server.mods.client.push({name:'client.jar'}));
  await page.waitForFunction(() => !document.querySelector('#setup-launcher').hidden, null, { timeout: 7000 });
  await page.keyboard.press('Escape');
  await page.click('#worlds-toggle', { timeout: 4000 });
  assert.ok(await page.locator('.rail-server').first().isVisible());
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#worlds-toggle').getAttribute('aria-expanded'), 'false');
});

import { openSelectedServer } from '../tools/desktop-test-setup.mjs';
test('another plugin queues while the first install is pending and the grid pages by 24', async t => {
  const world = server(); world.modTarget = { loader:'paper', gameVersion:'1.21.1' };
  const state = appState(world); state.onboarding.dismissed = true;
  const page = await renderer(t, state);
  page.setDefaultTimeout(5000);
  await page.evaluate(() => {
    const call = window.seedhost.call;
    window.seedhost.call = async (method,payload) => {
      if (method === 'searchMods') {
        window.fixture.offset = payload.offset;
        return { hits:Array.from({length:24},(_,i) => ({projectId:'project'+i,title:'Plugin '+i,slug:'plugin-'+i,author:'Test',description:'Test'})),total:48 };
      }
      if (method === 'installMod') {
        await call(method,payload);
        if (payload.projectId === 'project0') await new Promise(resolve => { window.releasePlugin = resolve; });
        return {};
      }
      return call(method,payload);
    };
  });
  await openSelectedServer(page); await page.click('#mods-tab');
  await page.click('[data-install="project0"]');
  await page.waitForFunction(() => window.releasePlugin !== undefined);
  assert.ok(await page.isEnabled('[data-install="project1"]'));
  await page.click('[data-install="project1"]');
  assert.match(await page.textContent('[data-install="project1"]'), /Queued/);
  await page.click('#mod-next');
  await page.waitForFunction(() => window.fixture.offset === 24);
  await page.evaluate(() => window.releasePlugin());
  await page.waitForFunction(() => window.fixture.calls.filter(c=>c.method==='installMod').length === 2);
  assert.deepEqual(await page.evaluate(() => window.fixture.calls.filter(c=>c.method==='installMod').map(c=>c.payload.projectId)), ['project0','project1']);
});

test('rejected backup rename restores its previous name and Escape makes no write', async t => {
  const state = appState(server()); state.onboarding.dismissed = true;
  const page = await renderer(t, state); page.setDefaultTimeout(6000);
  await openSelectedServer(page); await page.click('#backups-tab'); await page.click('#refresh-snapshots');
  const title = page.locator('#snapshot-list .snapshot-title').first();
  const before = await title.textContent();
  const input = page.locator('.snapshot-rename');
  await title.click(); await input.fill('ignore'); await input.press('Escape');
  assert.equal(await title.textContent(), before);
  await page.evaluate(() => { window.fixture.failure = 'renameSnapshot'; });
  await title.click(); await input.fill('not saved'); await input.press('Enter');
  await page.waitForFunction(() => window.fixture.calls.some(c => c.method === 'renameSnapshot'));
  assert.equal(await page.evaluate(() => window.fixture.calls.filter(c => c.method === 'renameSnapshot').length), 1);
  assert.equal(await title.textContent(), before);
});

test('the compact top bar keeps every button on screen, apart and in one row', async t => {
  const state = appState(server()); state.onboarding.dismissed = true;
  const page = await renderer(t, state);
  await page.evaluate(() => { document.querySelector('#engineer-tab').hidden = false; });
  for (const compact of [false, true]) {
    if (compact) { await page.keyboard.press('Control+\\'); await page.waitForFunction(() => document.body.classList.contains('sidebar-collapsed')); }
    await page.waitForTimeout(400);
    const problems = await page.evaluate(() => {
      const boxes = ['home-tab', 'friends-tab', 'engineer-tab', 'worlds-toggle', 'command-open', 'nav-setup', 'settings-tab', 'premium-tab', 'notifications-open', 'quit-app', 'profile-open']
        .map(id => ({ id, r: document.getElementById(id).getBoundingClientRect() })), out = [];
      for (const [i, a] of boxes.entries()) {
        if (a.r.width < 24 || a.r.left < 0 || a.r.right > innerWidth || a.r.top < 0 || a.r.bottom > 60) out.push(a.id);
        for (const b of boxes.slice(i + 1)) if (a.r.left < b.r.right - 1 && b.r.left < a.r.right - 1) out.push(a.id + ' over ' + b.id);
      }
      return out;
    });
    assert.deepEqual(problems, [], compact ? 'compact' : 'full');
  }
});

test('worlds get different landscapes first, and each keeps its own when others come, go or move', async t => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'], entry = id => ({ ...appState(server()).servers[0], id: id.repeat(32), name: 'World ' + id, active: id === 'a' });
  const state = appState(server()); state.onboarding.dismissed = true; state.servers = names.map(entry);
  const page = await renderer(t, state);
  const scenes = () => page.locator('#server-list .server-row').evaluateAll(rows => Object.fromEntries(rows.map(row => [row.dataset.serverId[0], row.dataset.scene])));
  await page.waitForFunction(() => document.querySelectorAll('#server-list .server-row').length === 10);
  const first = await scenes();
  assert.equal(new Set(Object.values(first)).size, 10, 'ten worlds, ten landscapes');
  await page.evaluate(() => { window.fixture.state.servers = window.fixture.state.servers.filter(s => !'be'.includes(s.id[0])).reverse(); });
  await page.waitForFunction(() => document.querySelectorAll('#server-list .server-row').length === 8, null, { timeout: 8000 });
  for (const [id, scene] of Object.entries(await scenes())) assert.equal(scene, first[id], id);
});

test('a mod that was added drops into the chest of the side it landed on, and never blocks a click', async t => {
  const world = server(); world.modTarget = { loader: 'fabric', gameVersion: '1.21.1' };
  const state = appState(world); state.onboarding.dismissed = true;
  const page = await renderer(t, state); page.setDefaultTimeout(6000);
  await page.evaluate(() => {
    const call = window.seedhost.call;
    window.seedhost.call = async (method, payload) => {
      if (method === 'searchMods') return { hits: ['Sodium', 'Lithium'].map(title => ({ projectId: title, title, slug: title.toLowerCase(), author: 'Test', description: 'Test', placement: ['client'], sides: ['client'], clientSide: 'required', serverSide: 'unsupported' })), total: 2 };
      if (method === 'installMod') { window.fixture.state.server.mods.client.push({ name: payload.projectId.toLowerCase() + '-1.0.jar', size: 1, source: { projectId: payload.projectId } }); return {}; }
      return call(method, payload);
    };
  });
  await openSelectedServer(page); await page.click('#mods-tab');
  const add = async name => { await page.click(`[data-install="${name}"]`); const go = page.locator('.mod-placement-confirm'); await page.waitForTimeout(100); if (await go.count()) await go.first().click(); };
  const before = await page.evaluate(() => window.fixture.state.server.mods.client.length);
  await add('Sodium');
  await page.waitForFunction(() => document.querySelector('.drop-side[data-side="client"] .drop-name')?.textContent === 'Sodium');
  assert.equal(await page.textContent('.drop-side[data-side="client"] .drop-count'), String(before + 1));
  assert.equal(await page.locator('.drop-side[data-side="server"]').evaluate(n => n.classList.contains('is-target')), false);
  assert.equal(await page.evaluate(() => { const r = document.querySelector('.drop-tray').getBoundingClientRect(); return Boolean(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('#mod-drop')); }), false);
  await page.waitForFunction(() => !document.querySelector('#mod-drop'));
  // Reduced motion says the same without anything flying.
  await page.evaluate(() => { document.documentElement.dataset.motion = 'reduced'; });
  await add('Lithium');
  await page.waitForFunction(() => document.querySelector('.drop-name')?.textContent === 'Lithium');
  assert.equal(await page.locator('.drop-block').count(), 0);
});
