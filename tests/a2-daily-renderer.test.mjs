import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { readServerProperties } from '../dist/src/core/server-properties.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';

// Real renderer; disposable in-page bridge, not Electron or gameplay.
let browser;
before(async () => {
  browser = await chromium.launch({
    headless: true,
    executablePath: existsSync(chromium.executablePath()) ? chromium.executablePath() : '/usr/bin/chromium',
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
});
after(async () => browser?.close());
async function openWorld(t, { running = false, properties = 'hardcore=false\ndifficulty=easy\ngamemode=creative\n' } = {}) {
  const page = await browser.newPage({ viewport: { width: 960, height: 660 }, offline: true, reducedMotion: 'reduce' });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.route(/^https?:/, r => r.abort());
  await page.addInitScript(({ running, settings }) => {
    const deviceId = 'f'.repeat(64);
    const server = {
      id: 'a'.repeat(32), name: 'Aurora • Family and friends', state: running ? 'running' : 'offline',
      serverDir: '/fixture/A', storeDir: '/fixture/store', snapshotId: '1'.repeat(64),
      ownership: { state: running ? 'hosting' : 'owned', owner: deviceId },
      profile: { executable: '/fixture/java', args: ['@args.txt', 'nogui'] }, mods: { server: [], client: [] },
    };
    const state = {
      version: 'test', deviceId, server, peers: [], logs: [], settings: {}, relay: null,
      servers: [{ id: server.id, name: server.name, active: true, configured: true, state: server.state }],
      onboarding: { version: 1, step: 'server', completed: true, dismissed: true, skipped: [], draft: {}, error: null },
      gateway: { enabled: false, state: 'off', detail: '' },
    };
    const fixture = window.fixture = { state, settings, calls: [] };
    window.seedhost = { async call(method, payload) {
      fixture.calls.push({ method, payload });
      if (method === 'getState') return structuredClone(state);
      if (method === 'notifySettings') return {windows:true, sound:false};
      if (method === 'listSnapshots') return [];
      if (method === 'getServerDashboard') return { serverId: state.server.id, settings: { ...settings }, players: [], schedules: [], logs: [] };
      if (method === 'saveServerSettings') Object.assign(settings, payload.settings);
    } };
  }, { running, settings: readServerProperties(properties + 'max-players=20\nwhite-list=false\n') });
  await page.goto(pathToFileURL(path.resolve('apps/desktop/index.html')).href);
  await page.locator('#server-list .server-row').first().click();
  await page.waitForFunction(() => document.querySelector('#property-max-players').value === '20');
  return page;
}
const actions = page => page.evaluate(() => fixture.calls.filter(c => ['saveServerSettings', 'createSnapshot', 'startServer'].includes(c.method)));

for (const running of [true, false]) {
  test(`rendering imported Hardcore defaults is not a pending edit (${running ? 'live' : 'stopped'} backup)`, async t => {
    const p = await openWorld(t, { running, properties: 'hardcore=true\ndifficulty=normal\n' });
    await p.click('#world-settings-tab');
    assert.equal(await p.inputValue('#property-difficulty'), 'hard');
    assert.equal(await p.inputValue('#property-gamemode'), 'survival');
    await p.evaluate(() => window.seedDashboard.refresh());
    await p.click('#backups-tab');
    await p.click('#create-snapshot');
    await p.waitForFunction(() => fixture.calls.some(c => c.method === 'createSnapshot') || !document.querySelector('#error-banner').hidden);
    assert.deepEqual((await actions(p)).map(c => c.method), ['createSnapshot']);
  });
}

test('turning Hardcore on still saves both locks; an invalid manual edit still blocks Start', async t => {
  const p = await openWorld(t);
  await p.click('#world-settings-tab');
  await p.check('#property-hardcore');
  await p.waitForFunction(() => document.querySelector('#properties-status').textContent === 'Saved');
  assert.deepEqual((await actions(p))[0].payload.settings, { hardcore: true, difficulty: 'hard', gamemode: 'survival' });
  await p.fill('#property-max-players', '');
  await p.click('#start-server');
  await p.locator('#error-banner').waitFor({ state: 'visible' });
  assert.deepEqual((await actions(p)).map(c => c.method), ['saveServerSettings']);
});

test('Back from Home returns to the selected Automation subtab; Forward and Back work again', async t => {
  const p = await openWorld(t);
  await p.click('#world-settings-tab');
  await p.click('#scheduler-tab');
  await p.keyboard.press('Control+1');
  const current = () => p.evaluate(() => window.seedNav.current());
  assert.equal(await current(), 'home');
  for (let i = 0; i < 2; i++) {
    await p.keyboard.press('Alt+ArrowLeft');
    assert.equal(await current(), 'scheduler');
    assert.equal(await p.locator('#scheduler-tab').isVisible(), true);
    await p.keyboard.press('Alt+ArrowRight');
    assert.equal(await current(), 'home');
  }
  assert.deepEqual(await actions(p), []);
});

test('mouse Back, like keyboard Back, cannot change the workspace under the palette', async t => {
  const p = await openWorld(t);
  await p.click('#world-settings-tab');
  await p.keyboard.press('Control+k');
  await p.locator('#command-palette').waitFor({ state: 'visible' });
  const back = () => p.evaluate(() => window.dispatchEvent(new MouseEvent('mouseup', { button: 3, cancelable: true })));
  await back();
  assert.equal(await p.evaluate(() => window.seedNav.current()), 'server-settings');
  await p.keyboard.press('Escape');
  await p.locator('#command-palette').waitFor({ state: 'hidden' });
  await back();
  assert.equal(await p.evaluate(() => window.seedNav.current()), 'operate');
});

async function secondWorld(p) {
  await p.evaluate(() => {
    const state = fixture.state, first = state.server;
    const second = { ...first, id: 'b'.repeat(32), state: 'offline', ownership: { ...first.ownership, state: 'owned' }, serverDir: '/fixture/B', name: 'Boreal', snapshotId: '2'.repeat(64) };
    state.servers.push({ id: second.id, name: second.name, active: false, configured: true, state: 'offline' });
    const call = seedhost.call;
    seedhost.call = async (method, payload) => {
      if (method === 'selectServer') {
        state.server = payload.id === first.id ? first : second;
        for (const s of state.servers) s.active = s.id === payload.id;
      }
      return call(method, payload);
    };
    window.dispatchEvent(new Event('seedhost-request-refresh'));
  });
  await p.waitForFunction(() => document.querySelectorAll('.rail-server').length === 2);
}

test('Back after switching worlds restores the actual page, then Forward reopens the other world', async t => {
  const p = await openWorld(t);
  await secondWorld(p);
  await p.click('#console-tab');
  await p.click('#worlds-toggle');
  await p.locator('.rail-server').last().click();
  await p.waitForFunction(() => seedNav.current() === 'operate' && fixture.state.server.name === 'Boreal');
  await p.keyboard.press('Alt+ArrowLeft');
  await p.waitForFunction(() => fixture.state.server.name.startsWith('Aurora') && !document.querySelector('.rail-server').disabled);
  assert.equal(await p.evaluate(() => window.seedNav.current()), 'console');
  await p.keyboard.press('Alt+ArrowRight');
  await p.waitForFunction(() => seedNav.current() === 'operate' && fixture.state.server.name === 'Boreal');
  assert.deepEqual(await actions(p), []);
});

test('two different Overview pages occupy two history entries', async t => {
  const p = await openWorld(t);
  await secondWorld(p);
  await p.keyboard.press('Alt+ArrowDown');
  await p.waitForFunction(() => fixture.state.server.name === 'Boreal' && !document.querySelector('.rail-server').disabled);
  await p.keyboard.press('Alt+ArrowLeft');
  await p.waitForFunction(() => seedNav.current() !== 'operate' || fixture.state.server.name.startsWith('Aurora'));
  assert.equal(await p.evaluate(() => window.seedNav.current()), 'operate');
  assert.equal(await p.evaluate(() => fixture.state.server.id), 'a'.repeat(32));
});

test('an older save cannot claim Saved over newer invalid edits; correction saves both changes', async t => {
  const p = await openWorld(t);
  await p.click('#world-settings-tab');
  await p.evaluate(() => {
    const call = seedhost.call;
    seedhost.call = async (method, payload) => {
      if (method === 'saveServerSettings' && !fixture.release) await new Promise(resolve => { fixture.release = resolve; });
      return call(method, payload);
    };
  });
  await p.check('#property-white-list');
  await p.waitForFunction(() => fixture.release);
  await p.fill('#property-max-players', '');
  await p.evaluate(() => fixture.release());
  await p.waitForFunction(() => fixture.settings['white-list'] === true);
  await p.evaluate(() => window.seedDashboard.refresh());
  assert.match(await p.innerText('#properties-dirty'), /Fix/);
  assert.equal(await p.isVisible('#properties-status'), false);
  await p.fill('#property-max-players', '35');
  await p.waitForFunction(() => document.querySelector('#properties-status').textContent === 'Saved');
  assert.deepEqual((await actions(p)).map(c => c.payload.settings), [{ 'white-list': true }, { 'max-players': 35 }]);
});

for (const recovery of ['revert', 'switch world']) {
  test(`a failed autosave only warns about a pending change on its own world (${recovery})`, async t => {
    const p = await openWorld(t);
    await secondWorld(p);
    await p.click('#world-settings-tab');
    await p.evaluate(() => {
      const call = seedhost.call;
      seedhost.call = async (method, payload) => {
        if (method === 'saveServerSettings') throw new Error('Aurora write failed');
        return call(method, payload);
      };
    });
    await p.fill('#property-max-players', '30');
    await p.waitForFunction(() => document.querySelector('#properties-status').textContent === 'Not saved');
    assert.match(await p.innerText('#properties-feedback'), /Aurora write failed/);
    if (recovery === 'revert') {
      await p.fill('#property-max-players', '20');
      assert.equal(await p.evaluate(() => window.seedDashboard.flushProperties()), true);
    } else {
      await p.click('#worlds-toggle');
      await p.locator('.rail-server').last().click();
      await p.waitForFunction(() => seedNav.current() === 'operate' && fixture.state.server.name === 'Boreal');
      await p.click('#world-settings-tab');
    }
    assert.equal(await p.textContent('#properties-feedback'), '');
  });
}

test('a long world and long backup failure still reach the bell, banner and notify IPC', async t => {
  const p = await openWorld(t);
  const result = await p.evaluate(async () => {
    const n = seedNotifications, id = fixture.state.server.id;
    n.setAccount({ signedIn: true, username: 'fixturehost' });
    n.servers({ servers: [{ id, name: 'Aurora Summer Expedition '.repeat(3), state: 'running' }] });
    n.backupFailed(id, 'Cannot save this backup because the storage drive is no longer connected. Check the drive before retrying.');
    await Promise.resolve();
    return {
      count: document.querySelector('#notifications-count').textContent,
      title: document.querySelector('#notifications-list button')?.textContent,
      banner: document.querySelector('#notify-banner-text').textContent,
      calls: fixture.calls.filter(c => c.method === 'notify'),
    };
  });
  assert.equal(result.count, '1');
  assert.match(result.title, /^Aurora.*backup failed/i);
  assert.equal(result.banner, result.title);
  assert.equal(result.calls.length, 1);
  const event = validateCall('notify', result.calls[0].payload, 'file:///index.html', 'file:///index.html',
    { senderId: 1, expectedSenderId: 1, isMainFrame: true });
  assert.equal(event.title, result.title);
  assert.equal(event.kind, 'backup-failed');
});

test('a new bell entry does not replace the focused action, and clearing removes it', async t => {
  const p = await openWorld(t);
  await p.evaluate(() => seedNotifications.missed('First message'));
  await p.click('#notifications-open');
  await p.locator('#notifications-list button').focus();
  const kept = await p.evaluate(() => {
    const first = document.activeElement;
    seedNotifications.missed('New message');
    return first.isConnected && document.activeElement === first;
  });
  assert.equal(kept, true);
  assert.deepEqual(await p.locator('#notifications-list button').allTextContents(), ['New message', 'First message']);
  await p.keyboard.press('Enter');
  await p.locator('#notifications-dialog').waitFor({ state: 'hidden' });
  assert.deepEqual(await p.locator('.notification-unread button').allTextContents(), ['New message']);
  await p.click('#notifications-open');
  await p.click('#notifications-clear');
  assert.equal(await p.locator('#notifications-list button').count(), 0);
});

test('Enter retries a failed numeric autosave without requiring another edit', async t => {
  const p = await openWorld(t);
  await p.click('#world-settings-tab');
  await p.evaluate(() => {
    const call = seedhost.call;
    fixture.attempts = 0;
    seedhost.call = async (method, payload) => {
      if (method === 'saveServerSettings' && ++fixture.attempts === 1) throw new Error('Temporarily locked');
      return call(method, payload);
    };
  });
  await p.fill('#property-max-players', '42');
  await p.waitForFunction(() => document.querySelector('#properties-status').textContent === 'Not saved');
  assert.match(await p.textContent('#properties-feedback'), /Enter/);
  await p.press('#property-max-players', 'Enter');
  assert.equal(await p.evaluate(() => fixture.attempts), 2);
  await p.waitForFunction(() => document.querySelector('#properties-status').textContent === 'Saved');
  assert.equal(await p.evaluate(() => fixture.settings['max-players']), 42);
  assert.deepEqual((await actions(p)).map(c => c.method), ['saveServerSettings']);
});

test('a notification ID reused by another account gets a fresh action and clears on sign-out', async t => {
  const p = await openWorld(t);
  const results = await p.evaluate(() => {
    const n = seedNotifications;
    const enter = (username, from) => {
      n.setAccount({ signedIn: true, username });
      n.requests([{ id: 'shared-event', from }], []);
      return document.querySelector('#notifications-list button');
    };
    const first = enter('alice', 'summer');
    const next = enter('bob', 'autumn');
    const previousDetached = !first.isConnected;
    n.setAccount({ signedIn: false });
    return [previousDetached, next.textContent, next.isConnected, document.querySelector('#notifications-list').textContent];
  });
  assert.deepEqual(results, [true, '@autumn sent a friend request', false, 'Sign in to see your notification history.']);
});

test('a refused Back to the other world does not consume history; retry opens the requested page', async t => {
  const p = await openWorld(t);
  await secondWorld(p);
  await p.click('#console-tab');
  await p.keyboard.press('Alt+ArrowDown');
  await p.waitForFunction(() => seedNav.current() === 'operate' && fixture.state.server.name === 'Boreal');
  await p.evaluate(() => {
    const call = seedhost.call;
    seedhost.call = async (method, payload) => {
      if (method === 'selectServer') { seedhost.call = call; throw new Error('Temporary switch failure'); }
      return call(method, payload);
    };
  });
  await p.keyboard.press('Alt+ArrowLeft');
  await p.locator('#error-banner').waitFor({ state: 'visible' });
  assert.equal(await p.evaluate(() => fixture.state.server.name), 'Boreal');
  assert.equal(await p.evaluate(() => seedNav.current()), 'operate');
  await p.keyboard.press('Alt+ArrowLeft');
  await p.waitForFunction(() => seedNav.current() === 'console' && fixture.state.server.name.startsWith('Aurora'));
  assert.equal(await p.evaluate(() => document.activeElement.id), 'console-tab');
});

for (const action of ['draft', 'history', 'down']) {
 test(`Console stays scoped and preserves unsent input (${action})`, async t=>{
  const p = await openWorld(t, { running: true });
  await secondWorld(p);
  await p.evaluate(()=>{
    const call=seedhost.call;
    seedhost.call=async(method,payload)=>{
      const s=fixture.state.server;
      if (method==='stopServer'||method==='startServer') {
        const running=method==='startServer';
        s.state=running?'running':'offline';
        s.ownership={...s.ownership,state:running?'hosting':'owned'};
        fixture.state.servers.find(e=>e.id===s.id).state=s.state;
      }
      if(method==='sendCommand') (fixture.sent??=[]).push({world:s.name,command:payload.command});
      return call(method,payload);
    };
  });
  await p.click('#console-tab');
  const input=p.locator('#server-command');
  await input.fill('say Aurora only');await input.press('Enter');
  await p.waitForFunction(()=>document.querySelector('#server-command').value==='');
  if(action==='down'){
    await input.fill('say Important draft');await input.press('ArrowDown');

    assert.equal(await input.inputValue(),'say Important draft');
    return;
  }
  if(action==='draft')await input.fill('say Unsent for Aurora');
  await p.click('#stop-server');
  await p.click('#worlds-toggle');await p.locator('.rail-server').last().click();
  await p.waitForFunction(()=>seedNav.current()==='operate'&&fixture.state.server.name==='Boreal');
  await p.click('#start-server');await p.click('#console-tab');
  await p.waitForFunction(()=>!document.querySelector('#server-command').disabled);
  if(action==='history')await input.press('ArrowUp');
  const next=await input.inputValue();
  if(next)await input.press('Enter');
  assert.deepEqual(await p.evaluate(() => fixture.sent.map(s => s.command)), ['say Aurora only']);
  assert.equal(next,'');
 });
}

for (const value of ['say ' + 'x'.repeat(1020), 'say ' + 'x'.repeat(1021), 'say ' + '🍃'.repeat(256)]) {
  const bytes = Buffer.byteLength(value);
  test(`Console validates ${bytes} UTF-8 bytes before sending and names the intended world`, async t => {
    const p = await openWorld(t, { running:true });
    await p.click('#console-tab');
    const command = p.locator('#server-command');
    await command.fill(value);
    await command.press('Enter');
    if (bytes <= 1024) {
      await p.waitForFunction(() => fixture.calls.some(c => c.method === 'sendCommand'));
      const payload = await p.evaluate(() => fixture.calls.find(c => c.method === 'sendCommand').payload);
      assert.deepEqual(payload, { id: 'a'.repeat(32), command: value });
    } else {
      assert.ok(!(await p.evaluate(() => fixture.calls.some(c => c.method === 'sendCommand'))));
      assert.equal(await command.inputValue(), value);
      assert.equal(await command.getAttribute('aria-invalid'), 'true');
      assert.match(await p.locator('#error-banner').innerText(), /1024.*byte/i);
    }
  });
}

test('a running but empty console never tells the host to start again', async t => {
  const p = await openWorld(t, { running: true });
  await p.click('#console-tab');
  const empty = p.locator('#console-empty');
  assert.equal(await empty.isVisible(), true);
  assert.doesNotMatch(await empty.innerText(), /start your server/i);
  assert.match(await empty.innerText(), /waiting|new output/i);
});

test('Advanced settings point other computers to hosting groups before opening local-only tools', async t => {
  const p = await openWorld(t);
  await p.keyboard.press('Control+,');
  await p.click('#settings-cat-advanced');
  const description = p.locator('.settings-advanced-lead');
  assert.match(await description.innerText(), /hosting group/i);
  assert.doesNotMatch(await description.getAttribute('data-hint'), /between your own PCs/i);
});

async function showPendingOffer(p, phase, offerId) {
  await p.evaluate(({phase, offerId}) => {
    const {state} = fixture;
    const target = 'c'.repeat(64);
    state.peers = [{fingerprint:target, host:'127.0.0.1', port:12345, name:'Cabin'}];
    const ownership = {state:'offered', owner:state.deviceId, offer:{target, id:offerId}};
    if (phase !== 'older') Object.assign(ownership, {checkoutPhase:phase, checkoutCompletions:phase === 'streaming' ? 0 : 1});
    state.server.ownership = ownership;
    state.server.name = `Pending ${offerId}`;
    state.servers[0].name = state.server.name;
    window.dispatchEvent(new Event('seedhost-request-refresh'));
  }, {phase, offerId});
  await p.waitForFunction(id => document.querySelector('#server-list').textContent.includes(`Pending ${id}`), offerId);
}

for (const phase of ['acceptance-possible', 'older', 'streaming']) {
  test(`Direct handoff recovery reflects the actual receipt, not just the peer: ${phase}`, async t => {
    const p = await openWorld(t);
    await showPendingOffer(p, phase, 'first');
    const hint = p.locator('#server-action-hint');
    assert.equal(await hint.isVisible(), true);
    assert.match(await hint.innerText(), /settings.*advanced.*retry handoff/i);
    await p.keyboard.press('Control+,');
    await p.click('#settings-cat-advanced');
    await p.click('#advanced-peers > summary');
    const withdraw = p.locator('#peer-list [data-method=withdraw]');
    const retry = p.locator('#peer-list [data-method=handoff]');
    const note = p.locator('#peer-offer-note');
    await retry.scrollIntoViewIfNeeded();
    assert.equal(await retry.isEnabled(), true);
    if (phase !== 'streaming') {
      assert.equal(await withdraw.isVisible(), false);
      assert.equal(await note.isVisible(), true);
      assert.match(await note.innerText(), /may already have.*retry/i);
      assert.match(await note.innerText(), /accept.*hand.*back/i);
      assert.match(await retry.getAttribute('aria-label'), /retry.*Cabin/i);
      await retry.focus(); await p.keyboard.press('Enter');
      await p.waitForFunction(() => fixture.calls.some(c => c.method === 'handoff'));
      assert.deepEqual(await p.evaluate(() => fixture.calls.filter(c => c.method === 'handoff').map(c => c.payload.fingerprint)), ['c'.repeat(64)]);
    } else {
      await withdraw.click();
      assert.match(await withdraw.innerText(), /confirm/i);
      await showPendingOffer(p, phase, 'replacement');
      // An earlier confirmation cannot silently apply to a different handoff to the same peer.
      await withdraw.click();
      assert.equal(await p.evaluate(() => fixture.calls.some(c => c.method === 'withdrawDirectHandoff')), false);
      assert.match(await withdraw.innerText(), /confirm/i);
      await withdraw.click();
      await p.waitForFunction(() => fixture.calls.some(c => c.method === 'withdrawDirectHandoff'));
      assert.equal(await p.evaluate(() => fixture.calls.filter(c => c.method === 'withdrawDirectHandoff').length), 1);
    }
  });
}
