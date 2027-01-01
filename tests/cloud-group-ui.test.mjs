import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { _electron as electron } from 'playwright';

// "Keep in SeedHost Cloud" on Sharing → Group (docs/cloud-groups.md): owner only, one button, plain status, the
// group's fixed address with Copy. Real Electron renderer with the TEST-ONLY fixture bridge; no backend or network.
let app, page;
const errors = [];
const pin = 'c'.repeat(64), cloudDevice = 'f'.repeat(64);
before(async () => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'seed-cloud-group-ui-'));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: [path.resolve('tools/dashboard-fixture-main.cjs'), '--profile-root=' + root], env });
  page = await app.firstWindow(); page.setDefaultTimeout(5000);
  page.on('pageerror', e => errors.push(e.message));
});
after(async () => { if (app) { app.process().kill(); await app.close().catch(() => {}); } assert.deepEqual(errors, []); });
const read = () => page.evaluate(() => window.dashboardFixture.read());
const text = id => page.locator(id).textContent();
const keep = { fingerprint: pin, mode: 'off', keptBy: null, keptByThisPc: false, waitingForOwner: false, request: null, youOwn: true, address: null, addressState: null, addressDetail: null, problem: null, migrated: false };
const serving = { group: pin, label: 'moss-island', address: 'moss-island.play.seedhost.org', state: 'serving', error: null, custody: 'owned', cloudBytes: 300 * 1024 ** 2, revisions: 2, pendingUpload: false, problem: null, since: 1 };

async function open(cloud, { youOwn = true, hold = null, keepResult = null, keptOn = {} } = {}) {
  await page.evaluate(() => window.dashboardFixture.reset()); await page.reload();
  await page.waitForFunction(() => document.querySelector('#splash').hidden);
  await page.evaluate(({ pin, cloud, keep, youOwn, hold, keepResult, keptOn }) => {
    const f = window.dashboardFixture.read();
    f.state.relay = { name: 'Group', fingerprint: pin, parkOnStop: true };
    f.state.server.group = { name: 'Group', fingerprint: pin, parkOnStop: true };
    f.state.servers[0].group = { fingerprint: pin, parkOnStop: true };
    f.state.server.ownership = { state: 'transferred', owner: pin }; f.state.pendingGroups = [];
    const responses = { keepOnlineStatus: { value: { ...keep, youOwn, ...keptOn } }, cloudGroupStatus: { value: cloud },
      cloudKeepGroup: keepResult ?? { value: { state: 'serving' } },
      groupHostingOverview: { value: [{ serverId: 'alpha', hosting: false, holder: null, holderName: null, holderIsThisPc: false }] } };
    window.dashboardFixture.set({ state: f.state, friends: { members: [{ name: 'Angel', fingerprint: f.state.deviceId, you: true }], canManage: true, owner: f.state.deviceId, custody: 'parked', holder: null },
      responses, ...(hold ? { holdCalls: [hold] } : {}) });
    document.dispatchEvent(new Event('visibilitychange'));
  }, { pin, cloud, keep, youOwn, hold, keepResult, keptOn });
  await page.locator('#server-list [data-action="open"][data-id="alpha"]').click(); await page.locator('#sharing-tab').click(); await page.locator('#peers-tab').click();
  await page.waitForFunction(() => !document.getElementById('keep-online-card').hidden && !/Checking/.test(document.getElementById('keep-online-status').textContent));
}
const visible = () => page.locator('#cloud-group-card').isVisible();

test('signed out or without Cloud Sync: the owner sees what it does and one button to get it', async () => {
  await open({ signedIn: false, entitled: false, group: null });
  await page.waitForFunction(() => !document.getElementById('cloud-group-card').hidden);
  assert.equal(await text('#cloud-group-on'), 'Sign in to Premium');
  assert.match(await text('#cloud-group-status'), /Cloud Sync in SeedHost Premium/);
  await open({ signedIn: true, entitled: false, quotaBytes: 0, usedBytes: 0, group: null });
  await page.waitForFunction(() => document.getElementById('cloud-group-on').textContent === 'Get Cloud Sync');
  await page.locator('#cloud-group-on').click();
  assert.equal((await read()).calls.some(c => c.method === 'cloudKeepGroup'), false, 'no takeover without the plan');
});

test('members who do not own the group, and servers without SeedHost Cloud, never see the switch', async () => {
  await open({ signedIn: true, entitled: true, quotaBytes: 15 * 1024 ** 3, usedBytes: 0, group: null }, { youOwn: false });
  await page.waitForFunction(() => window.dashboardFixture.read().calls.some(c => c.method === 'cloudGroupStatus'));
  assert.equal(await visible(), false);
  await open({ signedIn: true, entitled: false, unavailable: true, group: null });
  await page.waitForFunction(() => window.dashboardFixture.read().calls.some(c => c.method === 'cloudGroupStatus'));
  assert.equal(await visible(), false);
});

test('one click: Turn on sends the world name, says it is moving, then shows the address with Copy', async () => {
  await open({ signedIn: true, entitled: true, quotaBytes: 15 * 1024 ** 3, usedBytes: 0, group: null }, { hold: 'cloudKeepGroup' });
  await page.waitForFunction(() => document.getElementById('cloud-group-on').textContent === 'Turn on');
  assert.match(await text('#cloud-group-status'), /^Off\./);
  await page.locator('#cloud-group-on').click();
  await page.waitForFunction(() => window.dashboardFixture.read().heldCalls?.cloudKeepGroup);
  const call = (await read()).calls.find(c => c.method === 'cloudKeepGroup');
  assert.equal(call.payload.fingerprint, pin);
  assert.equal(call.payload.serverId, 'alpha');
  assert.equal(typeof call.payload.name, 'string');
  assert.ok(call.payload.name.length > 0);
  assert.equal(await text('#cloud-group-on'), 'Turning on…');
  assert.equal(await page.locator('#cloud-group-on').isDisabled(), true);
  assert.match(await text('#cloud-group-status'), /Moving the group to SeedHost Cloud/);
  await page.evaluate(({ serving }) => { const f = window.dashboardFixture.read(); window.dashboardFixture.set({ responses: { ...f.responses, cloudGroupStatus: { value: { signedIn: true, entitled: true, quotaBytes: 15 * 1024 ** 3, usedBytes: 300 * 1024 ** 2, group: serving } } } }); }, { serving });
  await page.evaluate(() => window.dashboardFixture.releaseCall('cloudKeepGroup'));
  await page.waitForFunction(() => !document.getElementById('cloud-group-address-row').hidden);
  assert.equal(await text('#cloud-group-address'), 'moss-island.play.seedhost.org');
  assert.equal(await page.locator('#cloud-group-on').isVisible(), false);
  assert.match(await text('#cloud-group-status'), /^On\. .*0\.29 GB of 15\.0 GB used/);
});

test('a failed takeover says why and that the world is still on this PC', async () => {
  await open({ signedIn: true, entitled: true, quotaBytes: 15 * 1024 ** 3, usedBytes: 0, group: null }, { keepResult: { error: 'The group owner didn’t approve SeedHost Cloud in time. Nothing was moved.' } });
  await page.waitForFunction(() => document.getElementById('cloud-group-on').textContent === 'Turn on');
  await page.locator('#cloud-group-on').click();
  await page.waitForFunction(() => /still on your PC/.test(document.getElementById('cloud-group-status').textContent));
  assert.match(await text('#cloud-group-status'), /didn’t approve/);
  assert.equal(await page.locator('#cloud-group-on').isEnabled(), true, 'can try again');
});

test('on: Move back to my PC uses the existing verified move; when Cloud Sync ended it says so and asks for it', async () => {
  await open({ signedIn: true, entitled: true, quotaBytes: 15 * 1024 ** 3, usedBytes: 0, group: serving });
  await page.waitForFunction(() => !document.getElementById('cloud-group-address-row').hidden);
  assert.equal(await page.locator('#cloud-group-off').isVisible(), true);
  await page.locator('#cloud-group-off').click();
  await page.waitForFunction(() => window.dashboardFixture.read().calls.some(c => c.method === 'keepOnlineSet'));
  assert.deepEqual((await read()).calls.find(c => c.method === 'keepOnlineSet').payload, { fingerprint: pin, mode: 'address' });
  await open({ signedIn: true, entitled: false, quotaBytes: 0, usedBytes: 0, group: { ...serving, problem: 'Cloud Sync is not active for the group owner, so the world stays on the host\'s PC.' } });
  await page.waitForFunction(() => /Cloud Sync ended/.test(document.getElementById('cloud-group-status').textContent));
  assert.equal(await page.locator('#cloud-group-off').isVisible(), true);
  assert.match(await page.locator('#cloud-group-off').getAttribute('class'), /button-primary/);
  assert.equal(await page.locator('#cloud-group-on').isVisible(), false);
});

test('a group that a PC already keeps online shows no Cloud Sync card; one that rests in the cloud still does', async () => {
  const free = { signedIn: true, entitled: false, quotaBytes: 0, usedBytes: 0, group: null };
  for (const keptOn of [{ mode: 'address', keptBy: 'omarchy' }, { mode: 'server', keptBy: 'This PC', keptByThisPc: true }]) {
    await open(free, { keptOn });
    await page.waitForFunction(() => window.dashboardFixture.read().calls.some(c => c.method === 'cloudGroupStatus'));
    await page.waitForTimeout(300);
    assert.equal(await visible(), false, JSON.stringify(keptOn));
  }
  await open({ signedIn: true, entitled: true, quotaBytes: 15 * 1024 ** 3, usedBytes: 0, group: serving }, { keptOn: { mode: 'address', keptBy: 'SeedHost Cloud' } });
  await page.waitForFunction(() => !document.getElementById('cloud-group-card').hidden);
});

test('Cloud move interrupted after approval: the current owner is unknown', async () => {
  await open({signedIn:true, entitled:true, quotaBytes:1000, usedBytes:0, group:null},
    {keepResult:{error:'Connection lost while confirming the move.'}});
  await page.locator('#cloud-group-on').click();
  await page.waitForFunction(() => /connection lost/i.test(document.getElementById('cloud-group-status').textContent));
  const status = await text('#cloud-group-status');
  assert.doesNotMatch(status, /still on your PC|nothing moved/i);
  assert.match(status, /check|confirm the group/i);
  assert.equal(await page.locator('#cloud-group-address-row').isVisible(), false);
});

test('Cloud move interrupted during service startup: show recovery, not endless movement', async () => {
  const problem = 'SeedHost Cloud could not start this group. Keep your copy and contact support.';
  await open({signedIn:true, entitled:true, quotaBytes:1000, usedBytes:0, group:{...serving, state:'moving', problem}});
  await page.waitForFunction(() => !document.getElementById('cloud-group-card').hidden);
  assert.equal(await text('#cloud-group-status'), problem);
  assert.equal(await page.locator('#cloud-group-address-row').isVisible(), false);
  assert.equal(await page.locator('#cloud-group-on').isVisible(), false);
  assert.equal(await page.locator('#cloud-group-off').isVisible(), false);
});

for (const operation of ['delayed reply', 'lost reply']) {
  test(`A Cloud move belongs to its group after switching from Home: ${operation}`, async () => {
    const other = 'e'.repeat(64);
    const cloud = {signedIn:true, entitled:true, quotaBytes:1000, usedBytes:0, group:null};
    await open(cloud, {hold:'cloudKeepGroup', keepResult:operation === 'lost reply' ? {error:'Mossy Hollow reply lost.'} : {value:serving}});
    await page.locator('#cloud-group-on').click();
    await page.waitForFunction(() => window.dashboardFixture.read().heldCalls?.cloudKeepGroup);
    await page.click('#home-tab');
    await page.evaluate(other => {
      const f = window.dashboardFixture.read();
      const group = {fingerprint:other, name:'Second group', parkOnStop:true};
      f.serverMap.bravo.group = group;
      f.serverMap.bravo.ownership = {state:'transferred', owner:other};
      f.state.servers[1].group = group;
      f.state.relay = group;
      f.responses.keepOnlineStatus.value.fingerprint = other;
      f.responses.groupHostingOverview.value[0].serverId = 'bravo';
      window.dashboardFixture.set({state:f.state, serverMap:f.serverMap, responses:f.responses});
    }, other);
    await page.click('#server-list [data-action="open"][data-id="bravo"]');
    await page.click('#sharing-tab');
    await page.click('#peers-tab');
    await page.waitForFunction(id => window.dashboardFixture.read().calls.some(c => c.method === 'cloudGroupStatus' && c.payload.fingerprint === id) &&
      !document.getElementById('cloud-group-card').hidden, other);
    const before = await text('#cloud-group-status');
    const reads = () => page.evaluate(id => window.dashboardFixture.read().calls.filter(c => c.method === 'cloudGroupStatus' && c.payload.fingerprint === id).length, other);
    const seen = await reads();
    await page.evaluate(() => window.dashboardFixture.releaseCall('cloudKeepGroup'));
    await page.waitForFunction(({id,seen}) => window.dashboardFixture.read().calls.filter(c => c.method === 'cloudGroupStatus' && c.payload.fingerprint === id).length > seen, {id:other,seen});
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const after = await text('#cloud-group-status');
    assert.equal((await read()).state.server.id, 'bravo');
    assert.equal((await text('#toast-stack')).match(/Mossy Hollow/g)?.length, 1, 'name the original world exactly once');
    assert.match(before, /^Off\./);
    assert.match(after, /^Off\./);
    assert.doesNotMatch(after, /Mossy Hollow|Moving/i);
    assert.equal((await read()).calls.filter(c => c.method === 'cloudKeepGroup').length, 1);
  });
}

const on = { signedIn: true, entitled: true, group: serving, usedBytes: 100, quotaBytes: 15 * 1024 ** 3 };
const signedOut = { signedIn: false, entitled: false, group: null };
const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
async function switchCloud(value, event = 'seedhost-account-changed', release = null) {
  return page.evaluate(({ value, event, release }) => {
    const f = window.dashboardFixture.read();
    window.dashboardFixture.set({ holdCalls: [], responses: { ...f.responses, cloudGroupStatus: { value } } });
    if (event) window.dispatchEvent(new Event(event));
    if (release) window.dashboardFixture.releaseCall(release);
    return ['cloud-group-address', 'cloud-group-status'].map(id => document.getElementById(id).textContent);
  }, { value, event, release });
}

test('Signing out clears the address and owner details immediately, even if the group stays selected', async () => {
  await open(on);
  await page.waitForSelector('#cloud-group-address');
  assert.deepEqual(await switchCloud(signedOut, 'seedhost-premium-account'), ['', '']);
  await page.waitForFunction(() => document.getElementById('cloud-group-on').textContent === 'Sign in to Premium');
  assert.equal(await text('#cloud-group-address'), '');
  assert.equal(await page.locator('#cloud-group-address-row').isVisible(), false);
});

test('The next account can read the same group immediately; an older reply cannot replace the new answer', async () => {
  await open(on, { hold: 'cloudGroupStatus' });
  await page.waitForFunction(() => window.dashboardFixture.read().heldCalls?.cloudGroupStatus);
  const reads = () => read().then(f => f.calls.filter(c => c.method === 'cloudGroupStatus').length);
  const before = await reads();
  await switchCloud({ ...on, group: null, entitled: false });
  await frames();
  assert.ok(await reads() > before, 'new account must not wait for an old request');
  await page.waitForFunction(() => document.getElementById('cloud-group-on').textContent === 'Get Cloud Sync');
  await switchCloud(on, null, 'cloudGroupStatus');
  await frames();
  assert.equal(await text('#cloud-group-on'), 'Get Cloud Sync');
  assert.equal(await text('#cloud-group-address'), '');
});

for (const failed of [true, false]) {
  test(`A Cloud move cannot announce another account’s world after sign-out (failed=${failed})`, async () => {
    await open({ ...on, group: null }, { hold: 'cloudKeepGroup', keepResult: failed ? { error: 'Mossy Hollow unavailable' } : { value: serving } });
    await page.click('#cloud-group-on');
    await page.waitForFunction(() => window.dashboardFixture.read().heldCalls?.cloudKeepGroup);
    await switchCloud(signedOut, 'seedhost-premium-account', 'cloudKeepGroup');
    await frames();
    assert.doesNotMatch(await text('#toast-stack') + await text('#cloud-group-status'), /Mossy Hollow|Moving the group|now stays online/i);
    assert.equal(await text('#cloud-group-address'), '');
    assert.equal((await read()).calls.filter(c => c.method === 'cloudKeepGroup').length, 1);
  });
}

test('An unavailable owner or a stale group receipt never enables a move, even from a hidden control', async () => {
  for (const [group, options] of [[null, { youOwn: false }], [null, { keptOn: { online: false } }],
    [{ ...serving, group: 'f'.repeat(64) }, {}], [{ ...serving, address: 'another.play.seedhost.org' }, {}],
    [{ ...serving, state: 'unknown' }, {}], [serving, { keptOn: { keptByThisPc: true, mode: 'address', keptBy: 'My PC' } }]]) {
    await open({ ...on, group }, options);
    await frames();
    await page.evaluate(() => { for (const id of ['cloud-group-off', 'cloud-group-on']) document.getElementById(id).dispatchEvent(new Event('click')); });
    await frames();
    assert.equal((await read()).calls.some(c => ['keepOnlineSet', 'cloudKeepGroup'].includes(c.method)), false, JSON.stringify({ group, options }));
    assert.equal(await text('#cloud-group-address'), '');
  }
});

test('A lapsed group has a verified return option and a separate plan link; grace starts only after return', async () => {
  await open({ ...on, entitled: false, releaseGraceMs: 3600000 }, { keptOn: { mode: 'address', keptBy: 'SeedHost Cloud' } });
  await page.waitForSelector('#cloud-group-address');
  assert.match(await text('#cloud-group-status'), /after.*return.*1 hour/i);
  assert.match(await text('#cloud-group-help'), /member|one PC|friend.*host/i);
  assert.doesNotMatch(await text('#cloud-group-card'), /play even when every PC is off/);
  assert.equal(await page.locator('#cloud-group-off').isEnabled(), true);
  await page.click('#cloud-group-plan');
  await page.waitForFunction(() => window.seedNav.current() === 'premium');
  assert.equal((await read()).calls.some(c => ['premiumCheckout', 'keepOnlineSet', 'cloudKeepGroup'].includes(c.method)), false);
});

test('Returning from Premium rechecks group access instead of showing the previous plan for 20 seconds', async () => {
  await open({ ...on, group: null, entitled: false });
  await page.waitForFunction(() => document.getElementById('cloud-group-on').textContent === 'Get Cloud Sync');
  await page.click('#cloud-group-on');
  await page.waitForFunction(() => window.seedNav.current() === 'premium');
  await switchCloud({ ...on, group: null }, null);
  await page.evaluate(() => window.seedNav.select('peers'));
  await frames();
  assert.equal(await text('#cloud-group-on'), 'Turn on');
  assert.equal((await read()).calls.some(c => c.method === 'cloudKeepGroup'), false);
});

const managed = { mode: 'address', keptBy: 'Group home', addressSource: 'cloud', address: serving.address,
  online: true, addressState: 'reachable', addressPhase: 'online' };

test('An owner moves a managed home back rather than disabling it in place; a member can copy the right address', async () => {
  await open(on, { keptOn: managed });
  await page.waitForSelector('#cloud-group-address');
  assert.equal(await page.locator('#keep-online-owner-off').isVisible(), false);
  assert.equal(await page.locator('#keep-online-owner-off').isDisabled(), true);
  assert.equal(await page.locator('#cloud-group-off').isEnabled(), true);
  await page.evaluate(() => document.getElementById('keep-online-owner-off').dispatchEvent(new Event('click')));
  await frames();
  assert.equal((await read()).calls.some(c => c.method === 'keepOnlineSet'), false);
  assert.equal(await page.locator('#header-address-bubble').getAttribute('data-address'), serving.address);
  await open(signedOut, { youOwn: false, keptOn: managed });
  assert.equal(await visible(), false);
  assert.equal(await page.locator('#header-address-bubble').getAttribute('data-address'), serving.address);
  assert.equal(await page.locator('#keep-online-address code').textContent(), serving.address);
  assert.equal(await page.locator('#keep-online-address-copy').isEnabled(), true);
});

test('The owner can start a verified PC return from Sharing even when Premium is unreachable', async () => {
  await open({ ...signedOut, unavailable: true }, { keptOn: managed });
  assert.equal(await visible(), false);
  assert.equal(await page.locator('#keep-online-owner-off').isVisible(), false);
  await page.click('#keep-online-owner-move');
  await page.click('#keep-online-move-here');
  await page.waitForFunction(() => window.dashboardFixture.read().calls.some(c => c.method === 'keepOnlineSet'));
  assert.deepEqual((await read()).calls.filter(c => c.method === 'keepOnlineSet').map(c => c.payload), [{ fingerprint: pin, mode: 'address' }]);
});

test('A current Cloud receipt also protects an older keeper, and a mismatched address never offers Copy', async () => {
  await open(on, { keptOn: { mode: 'address', keptBy: 'SeedHost Cloud' } });
  await page.waitForSelector('#cloud-group-address');
  assert.equal(await page.locator('#keep-online-owner-off').isVisible(), false);
  await open(on, { keptOn: { ...managed, address: 'other.play.seedhost.org' } });
  await frames();
  assert.equal(await page.locator('#cloud-group-copy').isVisible(), false);
  assert.equal(await text('#cloud-group-address'), '');
});
