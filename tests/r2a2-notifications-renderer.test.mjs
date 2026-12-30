import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';

let browser;
before(async () => {
  browser = await chromium.launch({ headless: true,
    executablePath: existsSync(chromium.executablePath()) ? chromium.executablePath() : '/usr/bin/chromium',
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--mute-audio'] });
});
after(async () => browser?.close());

// Real DOM, disposable offline context, local in-page bridge only.
async function open(t, options = {}) {
  const p = await browser.newPage({ viewport: { width: 960, height: 660 }, offline: true, reducedMotion: 'reduce' });
  p.setDefaultTimeout(6000);
  const errors = [];
  p.on('pageerror', e => errors.push(e.message));
  t.after(async () => { await p.close(); assert.deepEqual(errors, []); });
  await p.route(/^https?:/, r => r.abort());
  await p.addInitScript(options => {
    if (options.quick) new MutationObserver((_, obs) => {
      if (document.documentElement) { document.documentElement.dataset.noticeSpeed = '20'; obs.disconnect(); }
    }).observe(document, { childList: true });
    const deviceId = 'f'.repeat(64);
    const worlds = ['Aurora', 'Boreal', 'Cedar', 'Dawn', 'Elm', 'Forest', 'Grove', 'Hills', 'Island', 'Juniper',
      'Keystone', 'Lakeside – the last long-name family world with a distinctive marker'].map((name, i) => ({
      id: (i + 1).toString(16).repeat(32), name, state: 'offline', serverDir: '/fixture/' + i,
      storeDir: '/fixture/store', snapshotId: (i + 1).toString(16).repeat(64),
      ownership: { state: 'owned', owner: deviceId }, profile: { executable: '/fixture/java', args: ['nogui'] },
      mods: { server: [], client: [] },
    }));
    const state = {
      version: 'test', deviceId, server: worlds[0], peers: [], logs: [], settings: {}, relay: null,
      servers: worlds.map(({ id, name, state }, i) => ({ id, name, state, active: i === 0, configured: true })),
      onboarding: { version: 1, step: 'server', completed: true, dismissed: true, skipped: [], draft: {}, error: null },
      gateway: { enabled: false, state: 'off', detail: '' },
    };
    const fixture = window.fixture = { state, worlds, calls: [], opens: [], requests: options.requests || [],
      settings: { windows: true, sound: false }, holds: {}, fail: null };
    fixture.hold = method => { fixture.holds[method] = Promise.withResolvers(); };
    if (options.delayLoad) fixture.hold('notifySettings');
    fixture.select = id => {
      state.server = worlds.find(s => s.id === id);
      for (const s of state.servers) s.active = s.id === id;
    };
    fixture.alert = (index, title) => seedNotifications.crash(worlds[index].id, { headline: title });
    window.addEventListener('seedhost-notification-open', e => fixture.opens.push(e.detail));
    window.seedhost = { async call(method, payload) {
      fixture.calls.push({ method, payload });
      const response = method === 'getState' ? structuredClone(state) : method === 'notifySettings' ? { ...fixture.settings } : null;
      const held = fixture.holds[method];
      if (held) { delete fixture.holds[method]; fixture.release = held.resolve; await held.promise; }
      if (fixture.fail === method) throw Error('Test refusal: ' + method);
      if (response) return response;
      if (method === 'selectServer') fixture.select(payload.id);
      if (method === 'getServerDashboard') return { serverId: payload.id, settings: {}, players: [], schedules: [], logs: [] };
      if (method === 'saveNotifySettings') return fixture.settings = { ...payload };
      if (method === 'accountStatus') return { configured: true, signedIn: true, online: true, username: 'fixturehost' };
      if (method === 'accountFriendRequests') return fixture.requests;
      if (method === 'accountRequests') return options.invites || [];
      if (['listSnapshots', 'accountFriends', 'keepOnlineRequests'].includes(method)) return [];
    } };
  }, options);
  await p.goto(pathToFileURL(path.resolve('apps/desktop/index.html')).href);
  await p.waitForFunction(() => document.querySelectorAll('.rail-server').length === 12 && document.querySelector('#splash').hidden);
  return p;
}

test('a slow settings read cannot overwrite a saved choice or enable sound as a side effect', async t => {
  const p = await open(t, { delayLoad: true });
  await p.keyboard.press('Control+,');
  const windows = p.locator('#notify-windows');
  assert.equal(await windows.isDisabled(), true, 'do not edit fabricated defaults during the initial read');
  await p.evaluate(() => fixture.release());
  await windows.uncheck();
  assert.deepEqual(await p.evaluate(() => fixture.settings), { windows: false, sound: false });
});

test('two changes during a delayed write are saved in order without losing the latest input', async t => {
  const p = await open(t);
  await p.keyboard.press('Control+,');
  await p.evaluate(() => fixture.hold('saveNotifySettings'));
  await p.uncheck('#notify-windows');
  await p.waitForFunction(() => fixture.release);
  await p.check('#notify-sound');
  await p.evaluate(() => fixture.release());
  await p.waitForFunction(() => fixture.calls.filter(c => c.method === 'saveNotifySettings').length === 2);
  assert.deepEqual(await p.evaluate(() => fixture.settings), { windows: false, sound: true });
  assert.equal(await p.isChecked('#notify-sound'), true);
  assert.equal(await p.isChecked('#notify-windows'), false);
});

test('a failed Windows toggle is not silently retried as part of a queued Sound edit', async t => {
  const p = await open(t);
  await p.keyboard.press('Control+,');
  await p.evaluate(() => {
    const call = window.seedhost.call;
    window.seedhost.call = async (method, payload) => {
      if (method === 'saveNotifySettings' && !fixture.release) {
        await new Promise(resolve => { fixture.release = resolve; });
        throw Error('Test write failed');
      }
      return call(method, payload);
    };
  });
  await p.uncheck('#notify-windows');
  await p.waitForFunction(() => fixture.release);
  await p.check('#notify-sound');
  await p.evaluate(() => fixture.release());
  await p.locator('.toast-error').waitFor({ state: 'visible' });
  assert.deepEqual(await p.evaluate(() => fixture.settings), { windows: true, sound: true });
  assert.equal(await p.isChecked('#notify-windows'), true);
  await p.uncheck('#notify-windows');
  assert.deepEqual(await p.evaluate(() => fixture.settings), { windows: false, sound: true });
});

test('notification settings recover on returning to App settings after a rejected initial read', async t => {
  const p = await open(t, { delayLoad: true });
  await p.keyboard.press('Control+,');
  await p.evaluate(() => { fixture.fail = 'notifySettings'; fixture.release(); });
  assert.equal(await p.isDisabled('#notify-sound'), true);
  await p.evaluate(() => { fixture.fail = null; });
  await p.keyboard.press('Control+1');
  await p.keyboard.press('Control+,');
  await p.waitForFunction(() => !document.querySelector('#notify-sound').disabled);
  assert.equal(await p.isChecked('#notify-sound'), false);
  assert.equal(await p.evaluate(() => fixture.calls.filter(c => c.method === 'saveNotifySettings').length), 0);
});

const requests = [{ id: 'request-one', from: 'amber' }, { id: 'request-two', from: 'birch' }];
const invites = requests.map((r, i) => ({ ...r, group: 'World ' + i, sentAt: 10 - i }));
for (const kind of ['friend', 'hosting']) {
  test(`View from the bell focuses the named ${kind} request, not the first Accept button`, async t => {
    const p = await open(t, kind === 'friend' ? { requests } : { invites });
    await p.click('#notifications-open');
    await p.locator('#notifications-list button', { hasText: 'birch' }).click();
    const selector = kind === 'friend' ? 'friendAccept' : 'accountAccept';
    assert.equal(await p.evaluate(key => document.activeElement.dataset[key], selector), 'request-two');
    assert.equal(await p.evaluate(() => fixture.calls.filter(c => /Accept$/.test(c.method)).length), 0);
  });
}

test('holding Enter on View must not also accept an invitation', async t => {
  const p = await open(t, { requests: requests.slice(0, 1) });
  await p.focus('#notify-banner-view');
  await p.keyboard.down('Enter');
  await p.waitForFunction(() => document.activeElement.dataset.friendAccept === 'request-one');
  await p.keyboard.down('Enter'); // OS key repeat after the destination changed focus
  await p.keyboard.up('Enter');
  const accepts = () => p.evaluate(() => fixture.calls.filter(c => c.method === 'accountFriendAccept').map(c => c.payload.id));
  assert.deepEqual(await accepts(), []);
  await p.keyboard.press('Enter');
  assert.deepEqual(await accepts(), ['request-one']);
});

test('an old, withdrawn request must not focus a different person’s Accept', async t => {
  const p = await open(t, { requests });
  await p.evaluate(() => {
    fixture.requests = fixture.requests.slice(0, 1);
    window.dispatchEvent(new Event('seedhost-account-changed'));
  });
  await p.waitForFunction(() => document.querySelectorAll('#friend-request-list [data-friend-accept]').length === 1);
  await p.click('#notifications-open');
  await p.locator('#notifications-list button', { hasText: 'birch' }).click();
  assert.equal(await p.evaluate(() => document.activeElement.id), 'friends-tab');
  assert.equal(await p.evaluate(() => fixture.calls.some(c => c.method === 'accountFriendAccept')), false);
});

test('holding Enter after opening a group invitation does not send accountAccept', async t => {
  const p = await open(t, { invites: invites.slice(0, 1) });
  await p.click('#notifications-open');
  await p.locator('#notifications-list button').focus();
  await p.keyboard.down('Enter');
  await p.waitForFunction(() => document.activeElement.dataset.accountAccept === 'request-one');
  await p.keyboard.down('Enter');
  await p.keyboard.up('Enter');
  assert.equal(await p.evaluate(() => fixture.calls.some(c => c.method === 'accountAccept')), false);
  await p.keyboard.press('Enter');
  assert.deepEqual(await p.evaluate(() => fixture.calls.filter(c => c.method === 'accountAccept').map(c => c.payload.id)), ['request-one']);
});

test('server alert survives a refused world switch, then clears on successful View', async t => {
  const p = await open(t);
  await p.evaluate(() => { fixture.fail = 'selectServer'; fixture.alert(1, 'Boreal stopped unexpectedly'); });
  await p.click('#notify-banner-view');
  await p.locator('#error-banner').waitFor({ state: 'visible' });
  assert.equal(await p.evaluate(() => fixture.state.server.name), 'Aurora');
  assert.equal(await p.textContent('#notifications-count'), '1');
  assert.equal(await p.isVisible('#notify-banner-view'), true);
  await p.evaluate(() => { fixture.fail = null; });
  await p.click('#notify-banner-view');
  await p.waitForFunction(() => seedNav.current() === 'operate' && fixture.state.server.name === 'Boreal');
  assert.equal(await p.textContent('#notifications-count'), '0');
});

for (const action of ['view', 'dismiss']) {
  test(`a new alert arriving during pointer ${action} cannot redirect the click`, async t => {
    const p = await open(t);
    await p.evaluate(() => fixture.alert(1, 'Boreal stopped unexpectedly'));
    const button = p.locator('#notify-banner-' + action);
    await button.hover();
    await p.mouse.down();
    await p.evaluate(() => fixture.alert(2, 'Cedar stopped unexpectedly'));
    await p.mouse.up();
    if (action === 'view') {
      assert.deepEqual(await p.evaluate(() => fixture.opens.map(o => o.serverId)), ['2'.repeat(32)]);
      await p.waitForFunction(() => seedNav.current() === 'operate');
    }
    assert.equal(await p.innerText('#notify-banner-text'), 'Cedar stopped unexpectedly');
    assert.equal(await p.textContent('#notifications-count'), '1');
  });
}

test('a double click dismisses only one of two stacked alerts', async t => {
  const p = await open(t);
  await p.evaluate(() => { fixture.alert(1, 'Boreal stopped unexpectedly'); fixture.alert(2, 'Cedar stopped unexpectedly'); });
  await p.dblclick('#notify-banner-dismiss');
  assert.equal(await p.textContent('#notifications-count'), '1');
  assert.equal(await p.innerText('#notify-banner-text'), 'Boreal stopped unexpectedly');
});

test('View keeps its original target while a third alert arrives at the same coordinates', async t => {
  const p = await open(t);
  await p.evaluate(() => { fixture.alert(4, 'Other problem'); fixture.alert(1, 'Boreal offline'); });
  await p.hover('#notify-banner-view');
  await p.mouse.down();
  await p.evaluate(() => fixture.alert(2, 'Cedar offline'));
  await p.mouse.up();
  assert.deepEqual(await p.evaluate(() => fixture.opens.map(o => o.serverId)), ['2'.repeat(32)]);
});

test('a double click on a full alert stack cannot also dismiss the second item', async t => {
  const p = await open(t);
  await p.evaluate(() => { fixture.alert(4, 'Other problem'); fixture.alert(1, 'Boreal offline'); fixture.alert(2, 'Cedar offline'); });
  await p.dblclick('#notify-banner-dismiss');
  assert.equal(await p.textContent('#notifications-count'), '2');
  assert.equal(await p.innerText('#notify-banner-text'), 'Boreal offline');
});

test('a focused alert remains actionable by Space when another server fails', async t => {
  const p = await open(t);
  await p.evaluate(() => fixture.alert(1, 'Boreal offline'));
  await p.focus('#notify-banner-view');
  await p.keyboard.down('Space');
  await p.evaluate(() => fixture.alert(2, 'Cedar offline'));
  await p.keyboard.up('Space');
  assert.deepEqual(await p.evaluate(() => fixture.opens.map(o => o.serverId)), ['2'.repeat(32)]);
});

async function palette(p, query) {
  await p.keyboard.press('Control+k');
  await p.keyboard.type(query);
  await p.keyboard.press('Enter');
}

async function pickLakeside(p) {
  await palette(p, 'Lakeside');
  await p.waitForFunction(() => seedNav.current() === 'operate' && fixture.state.server.name.startsWith('Lakeside'));
}

test('keyboard: palette, delayed refresh, Escape and Back keep focus on the right world and tab', async t => {
  const p = await open(t);
  await pickLakeside(p);
  assert.equal(await p.evaluate(() => document.activeElement.id), 'operate-tab');
  await p.keyboard.press('Alt+2');
  await p.evaluate(() => { fixture.hold('getState'); window.dispatchEvent(new Event('seedhost-request-refresh')); });
  await p.waitForFunction(() => fixture.release);
  await p.keyboard.press('Control+k');
  await p.keyboard.type('Boreal');
  await p.evaluate(() => fixture.release());
  await p.keyboard.press('Escape');
  assert.equal(await p.evaluate(() => document.activeElement.id), 'console-tab');
  await palette(p, 'Boreal');
  await p.waitForFunction(() => seedNav.current() === 'operate' && fixture.state.server.name === 'Boreal');
  await p.keyboard.press('Alt+ArrowLeft');
  await p.waitForFunction(() => seedNav.current() === 'console' && fixture.state.server.name.startsWith('Lakeside'));
  assert.equal(await p.evaluate(() => document.activeElement.id), 'console-tab');
  await p.keyboard.press('Alt+ArrowRight');
  await p.waitForFunction(() => seedNav.current() === 'operate' && fixture.state.server.name === 'Boreal');
  assert.equal(await p.evaluate(() => document.activeElement.id), 'operate-tab');
});

test('keyboard: Ctrl+1, Ctrl+2 and Ctrl+, move focus from the old workspace to the selected tab', async t => {
  const p = await open(t);
  await pickLakeside(p);
  await p.keyboard.press('Alt+7');
  for (const [key, expected] of [['Control+1', 'home-tab'], ['Control+2', 'friends-tab'], ['Control+,', 'settings-tab']]) {
    await p.keyboard.press(key);
    assert.equal(await p.evaluate(() => document.activeElement.id), expected);
  }
});

test('keyboard: Alt+Down moves focus out of the prior page and onto the newly opened world', async t => {
  const p = await open(t);
  await pickLakeside(p);
  await p.keyboard.press('Alt+2');
  await p.evaluate(() => fixture.hold('selectServer'));
  await p.keyboard.press('Alt+ArrowDown');
  await p.waitForFunction(() => fixture.release);
  await p.evaluate(() => fixture.release());
  await p.waitForFunction(() => seedNav.current() === 'operate' && fixture.state.server.name === 'Aurora');
  assert.equal(await p.evaluate(() => document.activeElement.id), 'operate-tab');
});

for (const change of ['no switch', 'switch', 'switch back']) {
  test(`keyboard: a pending palette Start cannot follow a delayed selection (${change})`, async t => {
    const p = await open(t);
    await pickLakeside(p);
    await p.evaluate(() => {
      const call = seedhost.call;
      fixture.started = [];
      seedhost.call = async (method, payload) => {
        if (method === 'startServer') fixture.started.push(fixture.state.server.name);
        return call(method, payload);
      };
    });
    await p.keyboard.press('Control+k');
    await p.keyboard.type('Start world');
    assert.equal(await p.locator('.palette-item[aria-selected=true] .palette-label').innerText(), 'Start world');
    for (const target of change === 'no switch' ? [11] : change === 'switch' ? [1] : [1, 11]) {
      await p.evaluate(i => {
        fixture.select(fixture.worlds[i].id);
        window.dispatchEvent(new Event('seedhost-request-refresh'));
      }, target);
      await p.waitForFunction(i => document.querySelector('.rail-server[aria-current=page]')?.dataset.serverId === fixture.worlds[i].id, target);
    }
    await p.keyboard.press('Enter');
    if (change === 'no switch') await p.waitForFunction(() => fixture.started.length === 1);
    assert.deepEqual(await p.evaluate(() => fixture.started), change === 'no switch'
      ? ['Lakeside – the last long-name family world with a distinctive marker'] : []);
  });
}

test('keyboard: leaving during a delayed palette switch keeps the newer page and focus', async t => {
  const p = await open(t);
  await pickLakeside(p);
  await p.evaluate(() => fixture.hold('selectServer'));
  await palette(p, 'Boreal');
  await p.waitForFunction(() => fixture.release);
  await p.keyboard.press('Control+2');
  assert.equal(await p.evaluate(() => seedNav.current()), 'friends');
  await p.evaluate(() => fixture.release());
  await p.waitForFunction(() => fixture.state.server.name === 'Boreal' && !document.querySelector('.rail-server').disabled);
  assert.equal(await p.evaluate(() => seedNav.current()), 'friends');
  assert.equal(await p.evaluate(() => document.activeElement.id), 'friends-tab');
});

test('keyboard: Alt+Down while hosting does not leave the current tab for the same world', async t => {
  const p = await open(t);
  await pickLakeside(p);
  await p.keyboard.press('Alt+2');
  await p.evaluate(() => {
    fixture.state.server.state = 'running';
    fixture.state.servers.at(-1).state = 'running';
    window.dispatchEvent(new Event('seedhost-request-refresh'));
  });
  await p.waitForFunction(() => document.querySelector('.rail-server').disabled && !document.querySelector('.rail-server[aria-current=page]').disabled);
  await p.keyboard.press('Alt+ArrowDown');
  assert.equal(await p.evaluate(() => seedNav.current()), 'console');
  assert.equal(await p.evaluate(() => document.activeElement.id), 'console-tab');
  assert.match(await p.innerText('#toast-stack'), /Stop/);
});

// Refresh the backing state, not the banner DOM. Distinct targets deliberately have the same visible names.
async function setAddress(p, i) {
  await p.evaluate(i => {
    const serverId = fixture.worlds[i].id;
    fixture.state.addressHealth = { deleted: [], offers: [{ serverId, name: 'Valley', oldAddress: 'old.invalid', groupAddress: 'group.invalid' }] };
    window.dispatchEvent(new Event('seedhost-request-refresh'));
  }, i);
  await p.waitForFunction(i => document.querySelector('#address-health-banner').dataset.noticeKey?.startsWith(fixture.worlds[i].id), i);
}
async function setRequest(p, i) {
  await p.evaluate(i => {
    if (!fixture.clock) {
      const now = Date.now;
      fixture.clock = 0;
      Date.now = () => now() + fixture.clock;
      const call = seedhost.call;
      seedhost.call = async (method, payload) => {
        if (method !== 'keepOnlineRequests') return call(method, payload);
        fixture.polled = true;
        return [fixture.request];
      };
    }
    fixture.polled = false;
    fixture.clock += 11000; // advance only this page past the ten-second request poll gate
    const fingerprint = 'a'.repeat(64);
    fixture.state.servers[1].group = { fingerprint };
    fixture.request = { role: 'owner', fingerprint, serverId: fixture.worlds[1].id, world: 'Boreal',
      device: String(i).repeat(64), deviceName: 'Family PC', mode: 'address', at: 1000 + i };
    window.dispatchEvent(new Event('seedhost-request-refresh'));
  }, i);
  await p.waitForFunction(i => fixture.polled && document.querySelector('#keep-online-banner').dataset.device === String(i).repeat(64), i);
}
for (const [button, refresh, method, target] of [
  ['#address-health-primary', setAddress, 'oldAddressRemove', { id: '3'.repeat(32) }],
  ['#keep-online-banner-allow', setRequest, 'keepOnlineApprove', { fingerprint: 'a'.repeat(64), device: '2'.repeat(64), allow: true }],
]) {
  for (const key of ['pointer', 'Space']) {
    test(`a ${key} press cannot ${method} for a different target after refresh`, async t => {
      const p = await open(t);
      await refresh(p, 1);
      await p.focus(button);
      if (key === 'Space') await p.keyboard.down(key);
      else { await p.hover(button); await p.mouse.down(); }
      await refresh(p, 2);
      if (key === 'Space') await p.keyboard.up(key);
      else await p.mouse.up();
      const calls = () => p.evaluate(m => fixture.calls.filter(c => c.method === m).map(c => c.payload), method);
      assert.deepEqual(await calls(), []);
      await p.press(button, 'Enter');
      assert.deepEqual(await calls(), [target]);
    });
  }
}

const offerId = i => `${i}fffffff-1111-4111-8111-111111111111`;
async function setOffer(p, i) {
  await p.evaluate(id => {
    fixture.state.incomingHandoff = { id, source: 'Family PC', snapshotId: 'a'.repeat(64), expiresAt: Date.now() + 120000 };
    window.dispatchEvent(new Event('seedhost-request-refresh'));
  }, offerId(i));
  await p.waitForFunction(id => document.querySelector(`[data-notification="handoff:${id}"]`), offerId(i));
}

test('an incoming handoff replaced during Space cannot inherit the first consent', async t => {
  const p = await open(t);
  await setOffer(p, 1);
  await p.focus('#incoming-handoff-accept');
  await p.keyboard.down('Space');
  await setOffer(p, 2);
  await p.keyboard.up('Space');
  const calls = () => p.evaluate(() => fixture.calls.filter(c => c.method === 'respondIncomingHandoff').map(c => c.payload));
  assert.deepEqual(await calls(), []);
  await p.press('#incoming-handoff-decline', 'Enter');
  assert.deepEqual(await calls(), [{ id: offerId(2), accepted: false }]);
});

test('unchanged keep-online polls preserve a Space press; a different request gets a fresh timer', async t => {
  const p = await open(t, { quick: true });
  await setRequest(p, 1);
  await p.waitForFunction(() => document.querySelector('#keep-online-banner').dataset.notice === 'done');
  await setRequest(p, 2);
  assert.equal(await p.isVisible('#keep-online-banner-allow'), true);
  await p.focus('#keep-online-banner-allow');
  await p.keyboard.down('Space');
  await setRequest(p, 2);
  await p.keyboard.up('Space');
  assert.deepEqual(await p.evaluate(() => fixture.calls.filter(c => c.method === 'keepOnlineApprove').map(c => c.payload.device)), ['2'.repeat(64)]);
});

test('View on a pending requester banner cannot switch to a different group during Space', async t => {
  const p = await open(t);
  const refresh = async i => {
    await p.evaluate(i => {
      if (!fixture.clock) {
        const now = Date.now;
        fixture.clock = 0;
        Date.now = () => now() + fixture.clock;
        const call = seedhost.call;
        seedhost.call = async (m, v) => m === 'keepOnlineRequests' ? [fixture.pending] : call(m, v);
      }
      fixture.clock += 11000;
      const fingerprint = String(i).repeat(64);
      fixture.state.servers[i].group = { fingerprint };
      fixture.pending = { role: 'requester', fingerprint, serverId: fixture.worlds[i].id, world: 'Valley',
        ownerName: 'Family', mode: 'address', at: 1000 + i };
      window.dispatchEvent(new Event('seedhost-request-refresh'));
    }, i);
    await p.waitForFunction(i => document.querySelector('#keep-online-banner').dataset.serverId === fixture.worlds[i].id, i);
  };
  await refresh(1);
  await p.focus('#keep-online-banner-view');
  await p.keyboard.down('Space');
  await refresh(2);
  await p.keyboard.up('Space');
  const selects = () => p.evaluate(() => fixture.calls.filter(c => c.method === 'selectServer').map(c => c.payload.id));
  assert.deepEqual(await selects(), []);
  await p.press('#keep-online-banner-view', 'Enter');
  assert.deepEqual(await selects(), ['3'.repeat(32)]);
});

test('an alert blocked by the command palette gets its reading time after Escape', async t => {
  const p = await open(t, { quick: true });
  await p.keyboard.press('Control+k');
  await p.evaluate(() => fixture.alert(1, 'Boreal stopped unexpectedly'));
  await p.waitForTimeout(850); // accelerated banner budget: 500 ms
  assert.equal(await p.isVisible('#command-palette'), true);
  await p.keyboard.press('Escape');
  assert.equal(await p.isVisible('#notify-banner-view'), true);
  await p.locator('#notify-banner-view').waitFor({ state: 'hidden' });
  assert.equal(await p.innerText('#notifications-count'), '1');
});

async function offerUndo(p) {
  await p.evaluate(() => {
    const call = seedhost.call;
    fixture.undos = [];
    seedhost.call = async (method, payload) => {
      if (method === 'addMods') {
        fixture.state.server.modSafety = { undo: { available: true, savedAt: 100 } };
        return ['fixture.jar'];
      }
      if (method === 'undoModChange') fixture.undos.push(fixture.state.server.name);
      return call(method, payload);
    };
  });
  await p.keyboard.press('Control+k');
  await p.keyboard.type('Aurora');
  await p.keyboard.press('Enter');
  await p.click('#mods-tab');
  await p.click('#installed-mods-toggle');
  await p.click('#add-server-mods');
  await p.locator('.toast-action').waitFor();
}

for (const route of ['same', 'switch', 'switch back']) {
  test(`an Undo toast belongs to the world that offered it: ${route}`, async t => {
    const p = await open(t);
    await p.evaluate(() => fixture.worlds[1].modSafety = { undo: { available: true, savedAt: 999 } });
    await offerUndo(p);
    if (route !== 'same') {
      await p.keyboard.press('Alt+ArrowDown');
      await p.waitForFunction(() => seedNav.current() === 'operate' && fixture.state.server.name === 'Boreal');
    }
    if (route === 'switch back') {
      await p.keyboard.press('Alt+ArrowUp');
      await p.waitForFunction(() => seedNav.current() === 'operate' && fixture.state.server.name === 'Aurora');
    }
    if (await p.isVisible('.toast-action')) await p.click('.toast-action');
    assert.deepEqual(await p.evaluate(() => fixture.undos), route === 'same' ? ['Aurora'] : []);
    assert.equal(await p.isVisible('.toast-action'), false);
  });
}

test('a burst of informational toasts cannot evict a focused Undo before Space is released', async t => {
  const p = await open(t);
  await offerUndo(p);
  await p.focus('.toast-action');
  await p.keyboard.down('Space');
  await p.evaluate(() => { for (const name of ['First', 'Second', 'Third']) seedToast(name); });
  assert.equal(await p.locator('#toast-stack .toast').count(), 3);
  assert.equal(await p.isVisible('.toast-action:focus'), true);
  await p.keyboard.up('Space');
  assert.deepEqual(await p.evaluate(() => fixture.undos), ['Aurora']);
});
