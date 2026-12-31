// Renderer-level tests only. No Electron, account directory, native file picker or real image/clipboard.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

let browser;
before(async () => { browser = await chromium.launch({ headless: true, args: ['--disable-background-networking'] }); });
after(async () => { await browser?.close(); });
async function shot(page, name) {
  if (!process.env.R3A1_SHOTS) return;
  await mkdir(process.env.R3A1_SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(process.env.R3A1_SHOTS, name + '.png'), animations: 'disabled' });
}
async function open(t, initial = 'pine_a', blank = false) {
  const page = await browser.newPage({ viewport: { width: 960, height: 660 }, reducedMotion: 'reduce', offline: true });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.route(/^https?:/, route => route.abort());
  await page.addInitScript(({ username, blank }) => {
    Object.defineProperty(navigator, 'clipboard', { value: {} });
    const f = window.fx = {
      user: username, holds: {}, resume: {}, calls: [], friends: [{ username: 'fern_friend', since: 1720000000000 }],
      profiles: { pine_a: { username: 'pine_a', color: 'ocean', bio: 'First profile' }, lake_b: { username: 'lake_b', color: 'berry', bio: 'Second profile' } },
      async stop(event) {
        if (!f.holds[event]) return;
        delete f.holds[event];
        await new Promise(resolve => { f.resume[event] = () => { delete f.resume[event]; resolve(); }; });
      },
      status: () => ({ configured: true, signedIn: Boolean(f.user), online: true, username: f.user, directoryFingerprint: 'a'.repeat(64), detail: f.user ? 'Signed in' : 'Signed out' }),
      switchTo(name) { f.user = name; window.dispatchEvent(new Event('seedhost-account-changed')); },
    };
    const server = { id: 'a'.repeat(32), name: 'Green Vale', state: 'offline', profile: { executable: '/fixture/java', args: ['server.jar'] }, ownership: { state: 'owned', owner: 'a'.repeat(64) }, mods: { server: [], client: [] } };
    const state = { version: 'test', deviceId: 'a'.repeat(64), server, servers: [{ id: server.id, name: server.name, active: true, state: 'offline', configured: true }], peers: [], logs: [], settings: {}, relay: null, onboarding: { version: 1, step: 'ready', dismissed: true, completed: true, skipped: [], draft: {} }, gateway: { enabled: false } };
    if (blank) {
      state.server = null; state.servers = [];
      state.onboarding = { ...state.onboarding, step: 'server', completed: false, dismissed: false };
    }
    window.seedhost = { onEvent: () => () => {}, call: async (method, p) => {
      f.calls.push({ method, user: f.user });
      if (method === 'getState') {
        if (f.breakRefresh) { f.breakRefresh = false; throw Error('Synthetic state read interrupted'); }
        return structuredClone(state);
      }
      if (method === 'accountStatus') { const value = f.status(); await f.stop(method); return value; }
      if (method === 'accountProfiles') {
        const reply = { supported: true, profiles: structuredClone(p.usernames.map(n => f.profiles[n]).filter(Boolean)) };
        await f.stop(method);
        return reply;
      }
      if (method === 'accountProfileSave' || method === 'accountProfilePhoto') {
        const owner = f.user;
        const profile = f.profiles[owner] = { ...f.profiles[owner], ...(method === 'accountProfileSave' ? p : { photo: p.data ? 'data:image/webp;base64,' + p.data : null }) };
        await f.stop(method);
        return { supported: true, profile: structuredClone(profile) };
      }
      if (method === 'accountFriends') { if (f.failedFriends) throw Error('Connection interrupted'); return structuredClone(f.friends); }
      if (['listHostingGroups', 'accountFriendRequests', 'accountRequests', 'listSnapshots'].includes(method)) return [];
      if (method === 'listFriends') return { members: [], custody: 'unknown', holder: null };
      if (method === 'accountLogout') { f.user = null; return f.status(); }
      if (['accountLogin', 'accountRegister', 'accountRecover'].includes(method)) {
        await f.stop(method);
        if (f.interrupt) { f.interrupt = false; throw Error('Account may have been created. Log in instead.'); }
        f.user = p.username;
        return { ...f.status(), recoveryCode: method === 'accountLogin' ? undefined : 'SIMULATED-ONLY' };
      }
      if (method === 'accountRecoveryCode') { await f.stop(method); return { recoveryCode: 'SIMULATED-ONLY' }; }
    } };
    window.createImageBitmap = async file => {
      const bitmap = document.createElement('canvas'); bitmap.width = bitmap.height = 30;
      bitmap.getContext('2d').fillStyle = file.name === 'second.png' ? 'blue' : 'red';
      bitmap.getContext('2d').fillRect(0, 0, 30, 30);
      bitmap.close = () => { f.closed = (f.closed || 0) + 1; };
      await f.stop('decode'); return bitmap;
    };
    HTMLCanvasElement.prototype.toBlob = async function (cb, type) {
      await f.stop('encode'); cb(new Blob(['synthetic'], { type }));
    };
  }, { username: initial, blank });
  await page.goto(new URL('../apps/desktop/index.html', import.meta.url).href);
  await page.locator('#splash').waitFor({ state: 'hidden' });
  if (initial) {
    await page.waitForFunction(() => window.fx.calls.filter(c => c.method === 'accountFriends').length >= 2 && document.querySelector('#profile-avatar').dataset.profileColor === 'ocean');
  } else await page.locator('#account-dialog').waitFor();
  return page;
}
const hold = (page, event) => page.evaluate(k => { window.fx.holds[k] = true; }, event);
const held = (page, event) => page.waitForFunction(k => Boolean(window.fx.resume[k]), event);
const release = (page, event) => page.evaluate(k => window.fx.resume[k](), event);
const calls = (page, event) => page.evaluate(k => window.fx.calls.filter(c => c.method === k).map(c => c.user), event);
async function swap(page, user) {
  await page.evaluate(name => window.fx.switchTo(name), user);
  await page.waitForFunction(name => window.seedProfiles.me() === name, user);
}
async function profile(page) {
  await page.locator('#profile-open').click();
  await page.locator('#profile-dialog').waitFor();
  await page.locator('#profile-bio:enabled').waitFor();
}
const choose = (page, name) => page.locator('#profile-photo-file').setInputFiles({ name, mimeType: 'image/png', buffer: Buffer.from('test-only') });

test('a refresh started on opening Profile cannot undo a confirmed new look', async t => {
  const page = await open(t);
  await hold(page, 'accountProfiles');
  await profile(page);
  await held(page, 'accountProfiles');
  await page.locator('#profile-bio').fill('New in the hills');
  await page.locator('#profile-look-save').click();
  await page.waitForFunction(() => document.querySelector('#profile-look-feedback').textContent.startsWith('Saved'));
  await release(page, 'accountProfiles');
  await shot(page, 'stale-bio');
  assert.equal(await page.locator('#profile-bio').inputValue(), 'New in the hills');
  assert.deepEqual(await calls(page, 'accountProfileSave'), ['pine_a']);
});

test('photo decoding for a previous account cannot open a crop on the next one', async t => {
  const page = await open(t);
  await profile(page);
  await hold(page, 'decode');
  await choose(page, 'first.png');
  await held(page, 'decode');
  await swap(page, 'lake_b');
  await page.locator('#profile-bio:enabled').waitFor();
  await release(page, 'decode');
  await shot(page, 'old-photo');
  assert.equal(await page.locator('#profile-cropper').isVisible(), false);
  assert.equal(await page.evaluate(() => window.fx.closed), 1);
});

for (const back of [false, true]) {
  test(`do not upload A’s photo after switching to B${back ? ' and back to A' : ''} during compression`, async t => {
    const page = await open(t);
    await profile(page);
    await choose(page, 'first.png');
    await hold(page, 'encode');
    await page.locator('#profile-crop-save').click();
    await held(page, 'encode');
    await swap(page, 'lake_b');
    if (back) await swap(page, 'pine_a');
    await release(page, 'encode');
    await page.locator('#profile-bio:enabled').waitFor();
    assert.deepEqual(await calls(page, 'accountProfilePhoto'), []);
    assert.deepEqual(await page.evaluate(() => Object.values(window.fx.profiles).map(p => Boolean(p.photo))), [false, false]);
  });
}

test('the latest photo choice wins even if the first one decodes last', async t => {
  const page = await open(t);
  await profile(page);
  await hold(page, 'decode');
  await choose(page, 'first.png');
  await held(page, 'decode');
  await choose(page, 'second.png');
  await page.locator('#profile-crop-save').waitFor();
  await release(page, 'decode');
  const pixel = await page.evaluate(() => [...document.querySelector('#profile-crop-canvas').getContext('2d').getImageData(10,10,1,1).data]);
  assert.deepEqual(pixel, [0, 0, 255, 255]);
  await page.locator('#profile-crop-save').click();
  await page.locator('#profile-cropper').waitFor({ state: 'hidden' });
  assert.deepEqual(await calls(page, 'accountProfilePhoto'), ['pine_a']);
});

test('a profile switch while settings are open clears the previous identity and private drafts', async t => {
  const page = await open(t);
  await page.locator('#friends-tab').click();
  await page.locator('#friend-add-username').fill('former_contact');
  await profile(page);
  await page.locator('#profile-username').fill('draft_for_pine');
  await page.locator('#profile-current-password').fill('one-time synthetic marker');
  await page.locator('#profile-new-password').fill('not a real passphrase');
  await page.locator('#profile-confirm-password').fill('not a real passphrase');
  await swap(page, 'lake_b');
  await page.locator('#profile-bio:enabled').waitFor();
  await shot(page, 'identity-settings');
  const view = await page.evaluate(() => ({
    username: document.querySelector('#profile-username').value,
    hasDraft: Boolean(document.querySelector('#friend-add-username').value),
    hasPassword: [...document.querySelectorAll('#account-profile-form input[type=password]')].some(n => Boolean(n.value)),
  }));
  assert.deepEqual(view, { username: 'lake_b', hasDraft: false, hasPassword: false });
});

test('a recovery code requested before a remote identity change never appears on the second profile', async t => {
  const page = await open(t);
  await profile(page);
  await hold(page, 'accountRecoveryCode');
  await page.locator('#profile-current-password').fill('synthetic text for this fixture only');
  await page.locator('#profile-recovery').click();
  await held(page, 'accountRecoveryCode');
  await swap(page, 'lake_b');
  await release(page, 'accountRecoveryCode');
  await page.locator('#profile-recovery:enabled').waitFor();
  await shot(page, 'identity-recovery');
  assert.equal(await page.locator('#account-recovery').isVisible(), false);
  assert.equal(await page.locator('#account-recovery-code').textContent(), '');
});

test('a recovery code already displayed is not left open after the session ends', async t => {
  const page = await open(t);
  await profile(page);
  await page.locator('#profile-current-password').fill('synthetic marker');
  await page.locator('#profile-recovery').click();
  await page.locator('#account-recovery').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#account-recovery').isVisible(), true);
  await swap(page, null);
  assert.equal(await page.locator('#account-recovery').isVisible(), false);
  assert.equal(await page.locator('#account-recovery-code').textContent(), '');
});

test('closing password recovery erases both secrets, not just the password', async t => {
  const page = await open(t, null);
  await page.locator('#account-mode').click();
  await page.locator('#account-forgot').click();
  await page.locator('#account-username').fill('pine_a');
  await page.locator('#account-code').fill('SYNTHETIC-ONLY');
  await page.locator('#account-password').fill('no real credentials');
  await page.keyboard.press('Escape');
  await page.locator('#account-dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => ['account-code','account-password'].some(id => Boolean(document.getElementById(id).value))), false);
});

test('the sign-up form does not ask for a second registration after successful sign-up and a failed state refresh', async t => {
  const page = await open(t, null);
  await page.locator('#account-username').fill('pine_a');
  await page.locator('#account-password').fill('synthetic test marker');
  await page.locator('#account-submit').click();
  await page.locator('#account-recovery').waitFor();
  await page.evaluate(() => document.querySelector('#account-recovery-done').addEventListener('click', () => { window.fx.breakRefresh = true; }, { once: true }));
  await page.locator('#account-recovery-done').click();
  await page.waitForFunction(() => !document.querySelector('#account-dialog').open || !document.querySelector('#account-error').hidden);
  await shot(page, 'signed-up');
  assert.equal(await page.locator('#account-dialog').isVisible(), false);
  assert.deepEqual(await calls(page, 'accountRegister'), [null]);
  await page.waitForFunction(() => document.querySelector('#profile-name').textContent === '@pine_a');
});

test('a slow interrupted signup keeps the name, offers login, and never resubmits by itself', async t => {
  const page = await open(t, null);
  await page.evaluate(() => { window.fx.interrupt = true; });
  await hold(page, 'accountRegister');
  await page.locator('#account-username').fill('pine_a');
  await page.locator('#account-password').fill('synthetic test marker');
  await page.keyboard.press('Enter');
  await held(page, 'accountRegister');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#account-dialog').isVisible(), true);
  await release(page, 'accountRegister');
  await page.locator('#account-error').waitFor();
  assert.match(await page.locator('#account-error').textContent(), /log in/i);
  assert.equal(await page.locator('#account-password').inputValue(), '');
  await page.locator('#account-mode').click();
  assert.equal(await page.locator('#account-username').inputValue(), 'pine_a');
  await page.locator('#account-password').fill('synthetic test marker');
  await page.locator('#account-submit').click();
  await page.locator('#account-dialog').waitFor({ state: 'hidden' });
  assert.deepEqual(await calls(page, 'accountRegister'), [null]);
  assert.deepEqual(await calls(page, 'accountLogin'), [null]);
});

test('a transient friend-list outage is not an unsupported build; verified rows remain and Refresh can recover', async t => {
  const page = await open(t);
  await page.locator('#friends-tab').click();
  await page.locator('[data-friend-username="fern_friend"]').waitFor();
  await page.evaluate(() => { window.fx.failedFriends = true; });
  await page.locator('#friend-requests-refresh').click();
  await page.waitForFunction(() => window.fx.calls.filter(c => c.method === 'accountFriends').length >= 3);
  await page.locator('#account-friends-list').scrollIntoViewIfNeeded();
  await shot(page, 'friends-failure');
  const facts = await page.evaluate(() => ({
    rows: [...document.querySelectorAll('[data-friend-username]')].map(n => n.dataset.friendUsername),
    text: document.querySelector('#account-friends-list').textContent,
    feedback: document.querySelector('#account-friends-feedback').textContent,
    retryable: !document.querySelector('#friend-requests-refresh').disabled,
  }));
  console.log('after failed read:', facts);
  assert.deepEqual(facts.rows, ['fern_friend']);
  assert.doesNotMatch(facts.text, /update|this build/i);
  assert.match(facts.feedback, /retry|refresh|try again/i);
  assert.equal(facts.retryable, true);
  await page.evaluate(() => { window.fx.failedFriends = false; window.fx.friends = [{ username: 'fresh_friend', since: 1720000000000 }]; });
  await page.locator('#friend-requests-refresh').click();
  await page.locator('[data-friend-username="fresh_friend"]').waitFor();
  assert.equal(await page.locator('[data-friend-username="fern_friend"]').count(), 0);
  assert.equal(await page.locator('#account-friends-feedback').textContent(), '');
  await shot(page, 'friends-recovered');
});

for (const order of ['refresh interrupted', 'status observed first']) {
  test(`logout clears the friends list and triggers Premium refresh: ${order}`, async t => {
    const page = await open(t);
    await profile(page);
    await page.evaluate(order => {
      window.fx.premiumEvents = 0;
      window.addEventListener('seedhost-premium-account', () => window.fx.premiumEvents++);
      const orig = window.seedhost.call;
      window.seedhost.call = async (m,p) => {
        const result = await orig(m,p);
        if (m === 'accountLogout') {
          if (order === 'refresh interrupted') window.fx.breakRefresh = true;
          else await window.fx.stop('logout');
        }
        return result;
      };
    }, order);
    if (order === 'status observed first') await hold(page, 'logout');
    await page.locator('#account-signout').click();
    if (order === 'status observed first') {
      await held(page, 'logout');
      await swap(page, null);
      await release(page, 'logout');
    }
    await page.waitForFunction(() => !window.seedProfiles.me() && !document.querySelector('#profile-close').disabled);
    const result = await page.evaluate(() => ({ events: window.fx.premiumEvents, oldRows: document.querySelectorAll('[data-friend-username]').length }));
    assert.deepEqual(result, { events: 1, oldRows: 0 });
  });
}

test('a hosting inbox outage cannot suppress a newly verified friend list', async t => {
  const page = await open(t);
  await page.locator('#friends-tab').click();
  await page.evaluate(() => {
    window.fx.friends = [{ username: 'newcomer', since: 1720000000000 }];
    const orig = window.seedhost.call;
    window.seedhost.call = async (m,p) => {
      if (m === 'accountRequests') { window.fx.hostingFailed = true; throw Error('Hosting invitation refresh failed'); }
      return orig(m,p);
    };
  });
  await page.locator('#friend-requests-refresh').click();
  await page.waitForFunction(() => window.fx.hostingFailed);
  assert.deepEqual(await page.locator('[data-friend-username]').evaluateAll(rows => rows.map(n => n.dataset.friendUsername)), ['newcomer']);
});

test('offline profile can still sign out of this PC; editing remains disabled', async t => {
  const page = await open(t);
  await page.evaluate(() => {
    const orig = window.fx.status;
    window.fx.status = () => window.fx.user ? { ...orig(), online: false, detail: 'Directory unavailable' } : { ...orig(), detail: 'Signed out on this PC.' };
    window.dispatchEvent(new Event('seedhost-account-changed'));
  });
  await page.waitForFunction(() => document.querySelector('#profile-status').textContent === 'Directory unavailable');
  await page.locator('#profile-open').click();
  await page.locator('[data-profile-jump="account"]').click();
  await shot(page, 'offline-logout');
  assert.equal(await page.locator('#profile-save').isEnabled(), false);
  assert.equal(await page.locator('#profile-recovery').isEnabled(), false);
  assert.equal(await page.locator('#account-signout').isEnabled(), true);
  await page.locator('#account-signout').click();
  await page.locator('#account-signout').waitFor({ state: 'hidden' });
  assert.deepEqual(await calls(page, 'accountLogout'), ['pine_a']);
  assert.match(await page.locator('#profile-status').textContent(), /signed out on this PC/i);
});

test('after choosing Sign out a routine poll does not push Create an account over Profile', async t => {
  const page = await open(t);
  await profile(page);
  await page.locator('#account-signout').click();
  await page.locator('#account-signout').waitFor({ state: 'hidden' });
  await page.evaluate(() => window.fx.switchTo(null));
  await shot(page, 'signed-out');
  assert.equal(await page.locator('#account-dialog').isVisible(), false);
  await page.locator('#profile-signin').click();
  assert.equal(await page.locator('#account-submit').textContent(), 'Log in');
});

for (const mode of ['register','recover']) {
  test(`successful ${mode} without a recovery code explains how to get one later`, async t => {
    const page = await open(t, null);
    await page.evaluate(() => {
      const original = window.seedhost.call;
      window.seedhost.call = async (m,p) => {
        const result = await original(m,p);
        if (m === 'accountRegister' || m === 'accountRecover') delete result.recoveryCode;
        return result;
      };
    });
    if (mode === 'recover') {
      await page.locator('#account-mode').click();
      await page.locator('#account-forgot').click();
      await page.locator('#account-code').fill('SYNTHETIC-ONLY');
    }
    await page.locator('#account-username').fill('pine_a');
    await page.locator('#account-password').fill('synthetic marker');
    await page.locator('#account-submit').click();
    await page.locator('#account-dialog').waitFor({ state: 'hidden' });
    await shot(page, 'code-missing-' + mode);
    assert.match(await page.locator('#toast-stack').textContent(), /recovery code.*Profile.*Account/i);
    await profile(page);
    assert.match(await page.locator('#profile-status').textContent(), /recovery code/i);
    await page.locator('#profile-current-password').fill('synthetic marker');
    await page.locator('#profile-recovery').click();
    await page.locator('#account-recovery').waitFor();
    await page.locator('#account-recovery-done').click();
    assert.doesNotMatch(await page.locator('#profile-status').textContent(), /recovery code/i);
    assert.deepEqual(await calls(page, 'accountRecoveryCode'), ['pine_a']);
  });
}

test('partial directory reply can still reveal a new request without deleting the old friend list', async t => {
  const page = await open(t);
  await page.locator('#friends-tab').click();
  await page.evaluate(() => {
    const orig = window.seedhost.call;
    window.fx.failedFriends = true;
    window.seedhost.call = async (m,p) => m === 'accountFriendRequests'
      ? [{ id: '77777777-ffee-aaaa-bbbb-ffffffffffff', from: 'new_forest' }] : orig(m,p);
  });
  await page.locator('#friend-requests-refresh').click();
  await page.waitForFunction(() => window.fx.calls.filter(c => c.method === 'accountFriends').length >= 3);
  await shot(page, 'friends-partial');
  assert.match(await page.locator('#friend-request-list').textContent(), /new_forest/);
  assert.match(await page.locator('#account-friends-list').textContent(), /fern_friend/);
});

test('a new account can load its own look before a stalled previous refresh completes', async t => {
  const page = await open(t);
  await hold(page, 'accountProfiles');
  await profile(page);
  await held(page, 'accountProfiles');
  await swap(page, 'lake_b');
  try {
    await page.waitForFunction(() => window.fx.calls.some(c => c.method === 'accountProfiles' && c.user === 'lake_b'), undefined, { timeout: 2500 });
    assert.equal(await page.locator('#profile-bio').inputValue(), 'Second profile');
  } finally {
    await shot(page, 'profile-stalled');
    await release(page, 'accountProfiles');
  }
  assert.equal(await page.locator('#profile-bio').inputValue(), 'Second profile');
});

test('blank profile: signup interrupted, retry via login and return to setup without a duplicate account or world', async t => {
  const page = await open(t, null, true);
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; window.fx.interrupt = true; });
  await page.locator('#account-username').fill('pine_a');
  await page.locator('#account-password').fill('synthetic test marker');
  await page.locator('#account-submit').click();
  await page.locator('#account-error').waitFor();
  await shot(page, 'blank-interrupted');
  await page.locator('#account-mode').click();
  await page.locator('#account-password').fill('synthetic test marker');
  await page.keyboard.press('Enter');
  await page.locator('#account-dialog').waitFor({ state:'hidden' });
  await page.locator('#setup-dialog').waitFor();
  await shot(page, 'blank-recovered');
  assert.deepEqual(await calls(page, 'accountRegister'), [null]);
  assert.deepEqual(await calls(page, 'accountLogin'), [null]);
  assert.deepEqual(await calls(page, 'createServer'), []);
});

test('Friends makes a refresh failure visible beside Refresh without scrolling a long list', async t => {
  const page = await open(t);
  await page.locator('#friends-tab').click();
  await page.evaluate(() => { window.fx.friends = Array.from({length: 50}, (_,i) => ({ username: `friend_${i}`, since: 1720000000000 })); });
  await page.locator('#friend-requests-refresh').click();
  await page.locator('[data-friend-username="friend_49"]').waitFor({state:'attached'});
  await page.evaluate(() => { window.fx.failedFriends = true; });
  await page.locator('#friend-requests-refresh').click();
  await page.waitForFunction(() => window.fx.calls.filter(c => c.method === 'accountFriends').length >= 4);
  const visible = await page.evaluate(() => ['account-status','account-friends-feedback'].map(id => {
    const el = document.getElementById(id), box = el.getBoundingClientRect();
    return { visible: box.height > 0 && box.top >= 0 && box.bottom <= innerHeight, text: el.textContent };
  }));
  await shot(page, 'long-list');
  assert.ok(visible.some(item => item.visible && /try refresh/i.test(item.text)), JSON.stringify(visible));
  await page.evaluate(() => { window.fx.failedFriends = false; });
  await page.locator('#friend-requests-refresh').click();
  await page.waitForFunction(() => !document.querySelector('#account-friends-feedback').textContent);
  assert.equal(await page.locator('#account-status').textContent(), 'Signed in');
});
