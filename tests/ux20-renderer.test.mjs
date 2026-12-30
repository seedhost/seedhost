import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

// Renderer/real Chromium DOM tests with a TEST-ONLY bridge. Not backend or Minecraft verification.
let browser;
before(async () => {
  browser = await chromium.launch({
    executablePath: existsSync(chromium.executablePath()) ? chromium.executablePath() : '/usr/bin/chromium',
    headless: true,
  });
});
after(async () => {
  await browser?.close();
});
const progress = () => ({
  version: 1,
  step: 'server',
  dismissed: false,
  completed: false,
  skipped: [],
  draft: { name: 'My server', loader: 'vanilla', gameVersion: '', memoryMiB: 2048 },
  error: null,
});
function appState(server = null) {
  return {
    version: 'test',
    deviceId: 'a'.repeat(64),
    server,
    servers: server ? [{ id: server.id, name: server.name, active: true, state: server.state, configured: true }] : [],
    peers: [],
    logs: [],
    settings: {},
    relay: null,
    onboarding: progress(),
    gateway: { enabled: false, localPort: 25565, state: 'off', detail: '' },
  };
}
function server() {
  return {
    id: 'a'.repeat(32),
    name: 'Existing world',
    state: 'offline',
    serverDir: '/fixture/server',
    storeDir: '/fixture/store',
    snapshotId: 's1',
    ownership: { state: 'owned', owner: 'a'.repeat(64) },
    profile: { executable: '/fixture/java', args: ['@args.txt', 'nogui'] },
    mods: { server: [], client: [] },
  };
}
async function renderer(t, state = appState()) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, [], 'no renderer exceptions'));
  await page.route('https://**/*', (route) => route.abort());
  await page.addInitScript(
    ({ state }) => {
      window.fixture = {
        state,
        calls: [],
        failure: null,
        snapshots: [
          { id: 's1', parentId: null, fileCount: 2, bytes: 32, current: true },
          { id: 's0', parentId: null, fileCount: 1, bytes: 16, current: false },
        ],
      };
      window.seedhost = {
        call: async (method, payload) => {
          const f = window.fixture;
          f.calls.push({ method, payload });
          if (f.failure === method) throw Error('Fixture refusal: ' + method);
          if (method === 'getRustInfo') return state.server.info;
          if (method === 'wipeRustServer') throw Error('Fixture stops at IPC');
          if (method === 'premiumStatus') {
            const username = f.user || 'First';
            return {
              signedIn: true,
              account: { signedIn: true, username },
              autoSyncOnStop: false,
              subscription: {
                username,
                entitlements: { active: true, cloudSyncTier: 'sync_15gb' },
                formattedMonthly: 'Test',
              },
            };
          }
          if (method === 'cloudSyncList')
            return {
              entitled: true,
              quotaBytes: 2048,
              snapshots: [{ serverName: f.user || 'First', id: 'one', game: 'minecraft', sizeBytes: 10, createdAt: 1 }],
            };
          if (method === 'premiumSetAutoSync') throw Error('Save failed');
          if (method === 'getServerDashboard')
            return {
              serverId: state.server.id,
              resetLevelName: 'saves/Adventure',
              settings: {
                'spawn-protection': '0',
                'max-players': '20',
                motd: 'Start',
                'white-list': 'false',
                difficulty: 'normal',
                gamemode: 'survival',
              },
              schedules: [],
              logs: [],
              players: [],
            };
          if (method === 'getState') return f.state;
          if (method === 'saveOnboarding') {
            const { serverId, ...input } = payload;
            const saved = { ...input, version: 1, error: null };
            if (serverId === null) {
              f.state.newServerOnboarding = saved;
              if (!f.state.server) f.state.onboarding = saved;
            } else f.state.onboarding = saved;
          }
          if (method === 'createServer') return null; // Native Cancel is null, never a successful void result.
          if (method === 'listServerVersions')
            return { latest: '1.21.1', versions: [{ id: '1.21.1' }, { id: '1.20.1' }] };
          if (method === 'discoverJava') return [{ executable: '/fixture/java', major: 21, version: '21.0.1' }];
          if (method === 'pickJava') return f.pickedJava ?? null;
          if (method === 'listSnapshots') return f.snapshots;
          if (method === 'accountStatus') return f.state.account?.status;
          if (method === 'accountRequests') return f.state.account?.requests ?? [];
          // TEST-ONLY friendship seam: the merged IPC returns arrays; tests may seed state.account.friends.
          if (method === 'accountFriendRequests') return f.state.account?.friendRequests ?? [];
          if (method === 'accountFriends') return f.state.account?.friends ?? [];
          return undefined; // Successful void seam; explicit native cancellations above retain their null contract.
        },
      };
    },
    { state },
  );
  await page.goto(pathToFileURL(path.resolve('apps/desktop/index.html')).href);
  await page.waitForFunction(() => document.querySelector('#activity-message').textContent.startsWith('Ready'));
  return page;
}
export { renderer, appState, server, settled };
async function settled(page) {
  await page.waitForFunction(() => document.querySelector('#activity-message').textContent.startsWith('Ready'));
}
async function init(t) {
  const st = appState(server());
  st.onboarding.completed = true;
  st.onboarding.dismissed = true;
  const p = await renderer(t, st);
  p.setDefaultTimeout(3000);
  await p.setViewportSize({ width: 960, height: 660 });
  await p.locator('#server-list .server-row').first().click();
  await p.locator('#world-settings-tab').click();
  await p.locator('#server-settings-tab').click();
  await p.waitForFunction(() => !document.querySelector('#property-max-players').disabled);
  return p;
}
test('Rust full wipe UI', async (t) => {
  const rustSrv = {
    id: 'a'.repeat(32),
    name: 'Rust Squad',
    game: 'rust',
    state: 'offline',
    playerPort: 28015,
    serverDir: '/fixture/rust',
    storeDir: '/fixture/store',
    snapshotId: 'a'.repeat(64),
    ownership: { state: 'owned', owner: 'a'.repeat(64) },
    profile: { executable: '/fixture/rust/RustDedicated.exe', args: ['-batchmode'] },
    mods: { server: [], client: [] },
    rust: { runtimeInstalled: true, pluginCount: 1, rconConnected: true, config: { modFramework: 'oxide' } },
  };
  const rustInfo = {
    serverId: rustSrv.id,
    runtimeInstalled: true,
    runtime: {
      appId: '258550',
      installedAt: Date.now(),
      platform: 'win32',
      executable: '/fixture/rust/RustDedicated.exe',
    },
    oxide: { version: '2.0.7000', installedAt: Date.now(), assetName: 'Oxide.Rust.zip' },
    rconConnected: true,
    liveStatus: {
      hostname: 'Rust Squad',
      version: '2540',
      map: 'Procedural Map',
      playersOnline: 1,
      maxPlayers: 60,
      fps: 30,
      entities: 95000,
      raw: '',
    },
    livePlayers: [
      {
        steamId: '76561198000000099',
        displayName: 'Rusty',
        address: '1.2.3.4:1234',
        ping: 24,
        connectedSeconds: 300,
        violationLevel: 0,
        health: 100,
      },
    ],
    plugins: [
      {
        name: 'GatherRate',
        filename: 'GatherRate.cs',
        enabled: true,
        sizeBytes: 2048,
        modifiedAt: Date.now(),
        hasConfig: true,
        configPath: '/fixture/rust/oxide/config/GatherRate.json',
      },
    ],
    config: {
      identity: 'seedhost',
      hostname: 'Rust Squad',
      description: 'Weekly wipe',
      headerImage: '',
      url: '',
      level: 'Procedural Map',
      worldSize: 3500,
      seed: 424242,
      maxPlayers: 60,
      port: 28015,
      queryPort: 28017,
      rconPort: 28016,
      saveInterval: 300,
      tickrate: 30,
      modFramework: 'oxide',
      pve: false,
      tags: 'weekly,modded',
      hasRconPassword: true,
    },
  };
  rustInfo.rconConnected = false;
  rustInfo.liveStatus = null;
  rustInfo.livePlayers = [];
  rustSrv.rust.rconConnected = false;
  rustSrv.info = rustInfo;
  const st = appState(rustSrv);
  st.onboarding.completed = true;
  st.onboarding.dismissed = true;
  const p = await renderer(t, st);
  p.setDefaultTimeout(3500);
  await p.evaluate(() => window.seedNav.select('operate'));
  await p.waitForTimeout(450);
  const inp = p.locator('#rust-wipe-worldsize');
  await p.getByText('Pick a custom seed or map size for next wipe').click();
  await inp.fill('6500');
  assert.ok(await inp.evaluate((e) => !e.checkValidity()));
  await p.click('#rust-wipe-full-btn');
  await p.waitForTimeout(120);
  assert.equal(await p.evaluate(() => fixture.calls.some((c) => c.method === 'wipeRustServer')), false);
});
test('invalid number + valid whitelist then Start', async (t) => {
  const p = await init(t);
  await p.fill('#property-max-players', '');
  await p.locator('#property-white-list').click();
  await p.locator('#property-white-list').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await p.waitForTimeout(450);
  assert.equal(await p.isChecked('#property-white-list'), true);
  await p.click('#start-server');
  await p.waitForTimeout(300);
  assert.equal(await p.evaluate(() => fixture.calls.some((c) => c.method === 'startServer')), false);
});
async function cloudPage(t) {
  const p = await init(t);
  await p.evaluate(() => window.seedPremium.openTab('sync'));
  await p.waitForSelector('#cloud-sync-list li button');
  await p.waitForTimeout(240);
  return p;
}
test('Restore keeps keyboard focus across polls', async (t) => {
  const p = await cloudPage(t);
  const b = p.locator('#cloud-sync-list button').first();
  await b.focus();
  await p.evaluate(() => window.dispatchEvent(new CustomEvent('seedhost-state-read', { detail: fixture.state })));
  assert.ok(await b.evaluate((el) => document.activeElement === el));
});
test('closing cancels cloud deletion', async (t) => {
  const p = await cloudPage(t);
  const b = p.locator('#cloud-sync-list button').last();
  await b.click();
  await p.click('#cloud-backups-close');
  await p.evaluate(() => window.seedPremium.openTab('sync'));
  await p.waitForTimeout(250);
  assert.equal(await b.textContent(), 'Delete');
});
test('account change clears cloud drafts', async (t) => {
  const p = await cloudPage(t);
  await p.evaluate(() => {
    document.querySelector('#cloud-sync-passphrase').value = 'fixture';
    document.querySelector('#cloud-sync-note').value = 'A draft';
    document.querySelector('#cloud-backups-dialog').close();
    fixture.user = 'Second';
    window.dispatchEvent(new Event('seedhost-account-changed'));
  });
  await p.waitForTimeout(300);
  await p.evaluate(() => window.seedPremium.openTab('sync'));
  await p.waitForTimeout(350);
  assert.equal((await p.locator('#cloud-sync-list strong').first().textContent()).trim(), 'Second');
  assert.equal(await p.locator('#cloud-sync-passphrase').inputValue(), '');
  assert.equal(await p.locator('#cloud-sync-note').inputValue(), '');
});
test('running server manual Cloud Sync', async (t) => {
  const srv = server();
  srv.state = 'running';
  srv.ownership.state = 'hosting';
  const st = appState(srv);
  st.onboarding.completed = true;
  st.onboarding.dismissed = true;
  const p = await renderer(t, st);
  p.setDefaultTimeout(4500);
  await p.locator('#server-list .server-row').first().click();
  await p.evaluate(() => window.seedPremium.openTab('sync'));
  await p.waitForSelector('#cloud-sync-list li button');
  await p.waitForTimeout(450);
  await p.evaluate(() => window.dispatchEvent(new CustomEvent('seedhost-state-read', { detail: fixture.state })));
  const btn = p.locator('#cloud-sync-upload-btn');
  assert.equal(await btn.isEnabled(), false);
  assert.match(await btn.innerText(), /stop/i);
});

test('sign-out immediately hides the previous cloud list while the new identity is pending', async (t) => {
  const p = await cloudPage(t);
  const old = await p.locator('#cloud-sync-list strong').first().textContent();
  assert.equal(old.trim(), 'First');
  const stale = await p.evaluate(() => {
    const call = seedhost.call;
    seedhost.call = async (method, payload) =>
      method === 'premiumStatus' ? new Promise(() => {}) : call(method, payload);
    window.dispatchEvent(new Event('seedhost-account-changed'));
    return {
      rows: document.querySelectorAll('#cloud-sync-list strong').length,
      enabled: !document.querySelector('#cloud-sync-upload-btn').disabled,
    };
  });
  assert.deepEqual(stale, { rows: 0, enabled: false });
});

test('an account switch during the settings flush must not submit the first account’s upload draft', async (t) => {
  const p = await cloudPage(t);
  await p.evaluate(() => {
    document.querySelector('#cloud-sync-note').value = 'First draft';
    document.querySelector('#cloud-sync-passphrase').value = 'dummy input';
    window.seedDashboard = {
      ...seedDashboard,
      flushProperties: () =>
        new Promise((resolve) => {
          fixture.unlock = resolve;
        }),
    };
  });
  await p.click('#cloud-sync-upload-btn');
  await p.waitForFunction(() => typeof fixture.unlock === 'function');
  await p.evaluate(() => {
    fixture.user = 'Second';
    window.dispatchEvent(new Event('seedhost-account-changed'));
    fixture.unlock(true);
  });
  await p.waitForFunction(() => document.querySelector('#cloud-sync-list strong')?.textContent.trim() === 'Second');
  assert.equal(await p.evaluate(() => fixture.calls.filter((c) => c.method === 'cloudSyncUpload').length), 0);
});

test('cloud rows refreshed while Delete was armed require a new confirmation and keep focus', async (t) => {
  const p = await cloudPage(t);
  await p.locator('#cloud-sync-list li button').last().click();
  const b = p.locator('#cloud-sync-list li').first().locator('button').last();
  assert.equal(await b.innerText(), 'Delete for good?');
  await b.focus();
  await p.evaluate(() => {
    const call = window.seedhost.call;
    window.seedhost.call = async (method, payload) => {
      const res = await call(method, payload);
      if (method === 'cloudSyncList')
        res.snapshots.unshift({ ...res.snapshots[0], id: 'two', serverName: 'New Arrival' });
      return res;
    };
    window.seedPremium.refresh();
  });
  await p.waitForFunction(() => document.querySelectorAll('#cloud-sync-list li').length === 2);
  const old = p.locator('#cloud-sync-list li').last().locator('button').last();
  assert.deepEqual(await old.evaluate((btn) => [btn.textContent, btn === document.activeElement]), ['Delete', true]);
  await old.click();
  assert.equal(await p.evaluate(() => fixture.calls.filter((c) => c.method === 'cloudSyncDelete').length), 0);
});

test('Reset world cannot silently change targets when selection changes with the dialog open', async (t) => {
  const p = await init(t);
  await p.click('#reset-world-btn');
  await p.waitForSelector('#reset-world-dialog[open]');
  await p.evaluate(() => {
    const b = { ...fixture.state.server, id: 'b'.repeat(32), name: 'Second' };
    fixture.state.server = b;
    fixture.state.servers = [{ id: b.id, name: b.name, active: true, configured: true, state: b.state }];
    window.seedDashboard.update(fixture.state, false);
  });
  if (await p.isVisible('#reset-world-dialog')) await p.click('#reset-world-confirm');
  await p.waitForTimeout(50);
  assert.deepEqual(
    await p.evaluate(() => fixture.calls.filter((c) => c.method === 'resetWorld').map((c) => c.payload.id)),
    [],
  );
});
test('closing Cloud backups with Escape requests no deletion on the first click after reopening', async (t) => {
  const p = await cloudPage(t),
    del = p.locator('#cloud-sync-list button').last();
  await del.click();
  await p.keyboard.press('Escape');
  await p.waitForSelector('#cloud-backups-dialog', { state: 'hidden' });
  await p.evaluate(() => window.seedPremium.openTab('sync'));
  await del.click();
  assert.equal(await del.textContent(), 'Delete for good?');
  assert.equal(await p.evaluate(() => fixture.calls.some((c) => c.method === 'cloudSyncDelete')), false);
});

test('a Rust reset describes only a Rust map wipe and identifies the selected world', async (t) => {
  const rust = { ...server(), name: 'My Rust group', game: 'rust', rust: { config: {}, runtimeInstalled: false } };
  const st = appState(rust);
  st.onboarding.completed = true;
  st.onboarding.dismissed = true;
  const p = await renderer(t, st);
  p.setDefaultTimeout(4000);
  await p.evaluate(() => window.seedNav.select('operate'));
  await p.click('#reset-world-btn');
  const text = await p.locator('#reset-world-dialog').innerText();
  assert.match(text, /My Rust group/);
  assert.match(text, /blueprints/i);
  assert.doesNotMatch(text, /Nether|whitelist/i);
  await p.click('#reset-world-cancel');
  assert.equal(await p.evaluate(() => fixture.calls.some((c) => c.method === 'resetWorld')), false);
});

for (const change of ['keep', 'switch', 'switch back']) {
  test(`Start waits for settings and does not follow a changed selection (${change})`, async (t) => {
    const p = await init(t);
    await p.evaluate(() => {
      const call = window.seedhost.call;
      window.seedhost.call = async (method, payload) => {
        const result = await call(method, payload);
        if (method === 'saveServerSettings')
          await new Promise((resolve) => {
            fixture.finishSave = resolve;
          });
        return result;
      };
    });
    await p.fill('#property-max-players', '24');
    await p.click('#start-server');
    await p.waitForFunction(() => typeof fixture.finishSave === 'function');
    assert.equal(await p.evaluate(() => fixture.calls.some((c) => c.method === 'startServer')), false);
    await p.evaluate((change) => {
      const original = fixture.state.server;
      const select = (s) => {
        fixture.state.server = s;
        fixture.state.servers = [{ id: s.id, name: s.name, active: true, configured: true, state: s.state }];
        window.seedDashboard.update(fixture.state, false);
      };
      if (change !== 'keep') select({ ...original, id: 'b'.repeat(32), name: 'Second' });
      if (change === 'switch back') select(original);
      fixture.finishSave();
    }, change);
    await p.waitForFunction(
      () => fixture.calls.some((c) => c.method === 'startServer') || !document.querySelector('#error-banner').hidden,
    );
    const actions = await p.evaluate(() =>
      fixture.calls.filter((c) => ['saveServerSettings', 'startServer'].includes(c.method)),
    );
    assert.deepEqual(
      actions.map((c) => c.method),
      change === 'keep' ? ['saveServerSettings', 'startServer'] : ['saveServerSettings'],
    );
    assert.equal(actions[0].payload.id, 'a'.repeat(32));
    assert.equal(String(actions[0].payload.settings['max-players']), '24');
  });
}

test('Reset names the configured map and binds confirmation to the folders shown', async (t) => {
  const p = await init(t);
  await p.click('#reset-world-btn');
  const dialog = p.locator('#reset-world-dialog');
  for (const name of ['saves/Adventure', 'saves/Adventure_nether', 'saves/Adventure_the_end'])
    assert.ok((await dialog.innerText()).includes(name));
  await p.click('#reset-world-confirm');
  await p.waitForFunction(() => fixture.calls.some((c) => c.method === 'resetWorld'));
  const payload = await p.evaluate(() => fixture.calls.find((c) => c.method === 'resetWorld').payload);
  assert.equal(payload.expectedLevelName, 'saves/Adventure');
});

for (const how of ['a held Enter key', 'a double-click']) {
  test(`${how} cannot both ask for and confirm deleting a cloud backup`, async (t) => {
    const p = await cloudPage(t);
    const del = p.locator('#cloud-sync-list li button').last();
    const deleted = () => p.evaluate(() => fixture.calls.filter((c) => c.method === 'cloudSyncDelete').length);
    if (how === 'a double-click') await del.dblclick();
    else {
      await del.focus();
      // Playwright sends every further down() as a key repeat.
      for (let i = 0; i < 4; i++) await p.keyboard.down('Enter');
      await p.keyboard.up('Enter');
    }
    assert.equal(await del.textContent(), 'Delete for good?');
    assert.equal(await deleted(), 0);
    await p.waitForTimeout(600); // a new click, not the third of a series
    if (how === 'a double-click') await del.click();
    else await p.keyboard.press('Enter');
    await p.waitForFunction(() => fixture.calls.some((c) => c.method === 'cloudSyncDelete'));
    assert.equal(await deleted(), 1);
  });
}
