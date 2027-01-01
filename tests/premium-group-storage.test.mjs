import test from 'node:test';
import assert from 'node:assert/strict';
import { calls, changeStatus, emit, gib, hold, openShop, plan, release, respond, tick } from './premium-dashboard-fixture.mjs';

const fingerprint = '1'.repeat(64);
const hour = 3600000;
const active = { group: fingerprint, label: 'moss-hollow', address: 'moss-hollow.play.seedhost.org', state: 'serving',
  bytes: 2 * gib, revisions: 3, reservedBytes: gib, pendingUpload: true };
const released = { ...active, label: 'earlier-stay', state: 'released', address: null, bytes: gib,
  reservedBytes: 0, pendingUpload: false, releasedAt: Date.now() - hour, purgeAfter: Date.now() + 6 * hour };
const moving = { ...active, group: '2'.repeat(64), label: 'willow', state: 'moving', address: null, bytes: null, revisions: null };
const unavailable = { ...moving, group: '3'.repeat(64), label: 'short-leaf', state: 'unavailable', reservedBytes: 0, pendingUpload: false };
const only = '#cloud-group-worlds', button = '#premium-cloud-backups-btn', summary = '#cloud-breakdown summary';
function listing(entries, patch = {}) {
  const groupBytes = entries.reduce((sum, r) => sum + (r.bytes ?? 0), 0);
  const reservedBytes = entries.reduce((sum, r) => sum + r.reservedBytes, 0);
  return { snapshots: [], worlds: [], entitled: true, quotaBytes: 15 * gib, snapshotCount: 0, soloBytes: 0,
    groupBytes, reservedBytes, usedBytes: groupBytes, availableBytes: 15 * gib - groupBytes - reservedBytes,
    groupStorage: { owner: 'river', entries, releaseGraceMs: 7 * hour }, ...patch };
}
async function show(t, data, options = {}) {
  const p = await openShop(t, options.status || plan(), { server: options.server, values: { cloudSyncList: data } });
  assert.ok(await p.locator(button).isVisible(), 'the plan must expose every stored copy, even without a solo backup');
  await p.click(button);
  await tick(p);
  return p;
}
const noWrites = async p => {
  for (const method of ['premiumCheckout', 'keepOnlineSet', 'cloudKeepGroup', 'cloudSyncRestore', 'cloudSyncDelete', 'cloudSyncUpload']) {
    assert.deepEqual(await calls(p, method), [], `unexpected ${method}`);
  }
};

test('Cloud Storage shows active and former homes separately, including holds, without creating fake solo backups', async t => {
  const data = listing([released, active, moving, unavailable]);
  const p = await show(t, data);
  assert.equal(await p.locator(summary).isVisible(), true);
  await p.click(summary);
  const text = await p.innerText(only);
  for (const re of [/moss-hollow\.play\.seedhost\.org/, /2\.00 GB/, /3 revisions/, /1\.00 GB pending/i, /saving/i,
    /willow/, /moving/i, /short-leaf/, /unavailable/i, /contact support/i, /earlier-stay/, /returned/i, /still counts|counts until/i]) {
    assert.match(text, re);
  }
  assert.doesNotMatch(text, /earlier-stay\.play|short-leaf\.play|willow\.play|0 revisions|\.\.\.|undefined|[a-f0-9]{64}/);
  assert.match(await p.innerText('#cloud-sync-quota-label'), /3\.00 GB.*10\.00 GB/);
  assert.equal(await p.locator(only + ' [data-action]').count(), 0);
  assert.equal(await p.locator('#cloud-sync-list [data-action]').count(), 0);
  assert.match(text, /Sharing|select.*world/i);
  await noWrites(p);
});

test('Former homes stay discoverable on a lapsed plan until verified removal; past deadlines never promise deletion', async t => {
  const data = listing([released], { entitled: false, quotaBytes: 0, availableBytes: 0 });
  const status = plan('none', 'none', { status: 'canceled', cloudSync: { groupCount: 1, groupBytes: 0, usedBytes: 0, snapshotCount: 0 } });
  const p = await show(t, data, { status });
  await p.click(summary);
  const row = await p.innerText(only);
  const when = await p.evaluate(at => new Date(at).toLocaleDateString(), released.purgeAfter);
  assert.ok(row.includes(when), row);
  assert.match(row, /cleanup|removal/i);
  assert.doesNotMatch(await p.innerText('#cloud-lapse-detail'), /move.*back to (?:my|your) PC/i);
  assert.equal(await p.locator(only + ' button').count(), 0);
  await respond(p, { cloudSyncList: listing([{ ...released, purgeAfter: Date.now() - 1000 }], { entitled: false, quotaBytes: 0 }) });
  await emit(p, { type: 'cloud-sync-updated' }); await tick(p);
  assert.match(await p.innerText(only), /awaiting cleanup|cleanup pending/i);
  assert.match(await p.innerText('#cloud-group-size'), /1\.00 GB/);
  await noWrites(p);
});

test('A lapsed group can open the selected world’s Sharing page without moving it or starting billing', async t => {
  const data = listing([active], { entitled: false, quotaBytes: 0 });
  const status = plan('none', 'none', { status: 'canceled', cloudSync: { groupBytes: active.bytes, groupCount: 1 } });
  const p = await show(t, data, { status, server: { group: { fingerprint, name: 'Group', parkOnStop: true } } });
  assert.match(await p.innerText('#cloud-lapse-detail'), /move back to my PC.*only after/i);
  assert.ok(await p.locator(summary).isVisible());
  await p.click(summary);
  await p.getByRole('button', { name: 'Open Sharing' }).click();
  assert.ok(await p.locator('#cloud-backups-dialog').isHidden());
  assert.ok(await p.locator('#peers-panel').isVisible());
  assert.equal(await p.evaluate(() => window.seedNav.current()), 'peers');
  await noWrites(p);
});

test('A group receipt for a different login is refused, even when there are no solo rows to check', async t => {
  const data = listing([active]); data.groupStorage.owner = 'other';
  const p = await show(t, data);
  assert.match(await p.innerText('#cloud-sync-feedback'), /confirm|account/i);
  assert.doesNotMatch(await p.textContent('#cloud-backups-dialog'), /moss-hollow\.play/);
  assert.ok(await p.locator('#cloud-sync-upload-btn').isDisabled());
  await noWrites(p);
});

test('Group rows drop a stale Sharing shortcut on selection change and disappear before an account refresh returns', async t => {
  const server = { group: { fingerprint, parkOnStop: true } };
  const p = await show(t, listing([active]), { server });
  assert.ok(await p.locator(summary).isVisible());
  await p.click(summary);
  assert.equal(await p.locator(only + ' button').count(), 1);
  await p.evaluate(() => {
    const state = structuredClone(window.premiumTest.values.getState);
    window.oldShortcut = document.querySelector('#cloud-group-worlds button');
    state.server.group.fingerprint = 'b'.repeat(64);
    window.dispatchEvent(new CustomEvent('seedhost-state-read', { detail: state }));
    window.oldShortcut.click();
  });
  assert.ok(await p.locator('#cloud-backups-dialog').isVisible());
  assert.equal(await p.locator(only + ' button').count(), 0);
  await hold(p, 'premiumStatus');
  await p.evaluate(() => window.dispatchEvent(new Event('seedhost-account-changed')));
  assert.doesNotMatch(await p.textContent('#cloud-breakdown'), /moss-hollow\.play/);
  assert.ok(await p.locator(summary).isHidden());
  await respond(p, { premiumStatus: plan('none', 'none', { username: 'new-account' }), cloudSyncList: { snapshots: [] } });
  await release(p, 'premiumStatus'); await tick(p);
  assert.doesNotMatch(await p.textContent('#cloud-breakdown'), /moss-hollow\.play/);
  await noWrites(p);
});

test('Pending solo cleanup explains held capacity without offering to remove a nonexistent backup', async t => {
  const data = listing([], { soloBytes: gib, pendingSoloBytes: gib, usedBytes: gib, availableBytes: 14 * gib });
  const p = await show(t, data);
  assert.match(await p.innerText('#cloud-backups-dialog'), /1\.00 GB.*(?:cleanup|verif).*counts/i);
  assert.ok(await p.locator(summary).isHidden());
  assert.equal(await p.locator('#cloud-sync-list [data-action]').count(), 0);
  await noWrites(p);
});

test('Two group homes and two solo worlds fit together in compact view, with one scroll surface at high zoom', async t => {
  const worlds = ['First', 'Second'].map((serverName, i) => ({ serverId: String(i).repeat(32), serverName,
    game: i ? 'rust' : 'minecraft', sizeBytes: gib, snapshotCount: 1, automaticCount: 0 }));
  const p = await show(t, listing([active, released], { worlds, soloBytes: 2 * gib, snapshotCount: 2,
    usedBytes: 5 * gib, availableBytes: 9 * gib }), { server: { group: { fingerprint, parkOnStop: true } } });
  await p.setViewportSize({ width: 960, height: 660 });
  await p.click(summary);
  for (const width of [960, 1440, 640]) {
    await p.setViewportSize({ width, height: width === 640 ? 440 : width === 960 ? 660 : 900 });
    await tick(p);
    const bounds = await p.evaluate(() => {
      const section = document.querySelector('.cloud-all-worlds'), dlg = document.getElementById('cloud-backups-dialog');
      return { inner: section.scrollHeight - section.clientHeight, across: section.scrollWidth - section.clientWidth,
        wide: dlg.scrollWidth - dlg.clientWidth, tall: dlg.scrollHeight - dlg.clientHeight };
    });
    assert.equal(bounds.inner, 0, `no clipped rows at ${width}: ${JSON.stringify(bounds)}`);
    assert.equal(bounds.across + bounds.wide, 0);
    if (width > 640) assert.equal(bounds.tall, 0, `compact receipt ${JSON.stringify(bounds)}`);
  }
});

test('Turning off Cloud Sync keeps the pending reservation visible without claiming a paused world is still saving', async t => {
  const p = await show(t, listing([active, unavailable]));
  await p.click(summary);
  assert.match(await p.innerText(only), /saving/i);
  await respond(p, { cloudSyncList: listing([active, unavailable], { entitled: false, quotaBytes: 0 }) });
  await emit(p, { type: 'cloud-sync-updated' }); await tick(p);
  assert.doesNotMatch(await p.innerText(only), /saving/i);
  assert.match(await p.innerText(only), /paused/i);
  assert.match(await p.innerText(only), /size unknown/i);
  assert.match(await p.innerText(only), /1\.00 GB pending/);
});

for (const inactive of [false, true]) test(`Expanded ${inactive ? 'lapsed' : 'active'} storage keeps recovery actions in view at 960 × 660`, async t => {
  const snapshots = ['Mossy Hollow', 'Redwood Outpost'].map((serverName, i) => ({
    id: (i ? 'd' : 'c').repeat(32), serverId: (i ? 'b' : 'a').repeat(32), serverName,
    game: i ? 'rust' : 'minecraft', encrypted: true, keyMode: i ? 'device' : 'passphrase',
    sizeBytes: gib, createdAt: Date.now() - i * hour, automatic: Boolean(i), note: i ? 'Auto-sync on server stop' : 'Before the winter build',
  }));
  const worlds = snapshots.map(s => ({ ...s, snapshotCount: 1, automaticCount: Number(s.automatic) }));
  const status = inactive ? plan('none', 'none', { status: 'canceled', cloudSync: { usedBytes: 5 * gib, snapshotCount: 2, groupBytes: 3 * gib } }) : plan();
  status.autoSyncOnStop = true;
  const data = listing(inactive ? [active, released] : [active, moving, unavailable, released], {
    snapshots, worlds, soloBytes: 2 * gib, usedBytes: 5 * gib, snapshotCount: 2,
    retention: [{ serverId: snapshots[0].serverId, game: 'minecraft', keepAutomatic: 5 }],
    ...(inactive ? { entitled: false, quotaBytes: 0, availableBytes: 0, pendingSoloBytes: gib } : {}),
  });
  const p = await show(t, data, { status, server: { group: { fingerprint, parkOnStop: true } } });
  await p.setViewportSize({ width: 960, height: 660 });
  await p.click(summary);
  await tick(p);
  const overflow = await p.locator('#cloud-backups-dialog').evaluate(d => ({
    horizontal: d.scrollWidth - d.clientWidth, vertical: d.scrollHeight - d.clientHeight,
    breakdown: d.querySelector('.cloud-all-worlds').scrollHeight - d.querySelector('.cloud-all-worlds').clientHeight,
  }));
  assert.deepEqual(overflow, { horizontal: 0, vertical: 0, breakdown: 0 });
  assert.equal(await p.locator('#cloud-sync-note').isEditable(), !inactive);
  assert.ok(await p.locator('#cloud-sync-auto-toggle').isEnabled(), 'can still switch automatic backups off');
  assert.equal(await p.locator('#cloud-group-worlds li').count(), inactive ? 2 : 4);
  const last = p.locator('#cloud-sync-list [data-action=restore]').last();
  assert.ok(await last.evaluate(el => {
    const box = el.getBoundingClientRect();
    return box.height > 0 && box.bottom <= innerHeight && el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }), 'the final action is visible and unobstructed without scrolling');
  await last.click();
  assert.match(await p.innerText('#cloud-restore-preview'), /Redwood Outpost/);
  await noWrites(p);
});

test('A lapse during portable backup setup clears hidden keys, leaves recovery and auto-off, then reopens blank on renewal', async t => {
  const paid = plan();
  paid.autoSyncOnStop = true;
  const data = listing([active]);
  const p = await show(t, data, { status: paid });
  await p.selectOption('#cloud-key-mode', 'passphrase');
  const fields = ['#cloud-sync-passphrase', '#cloud-sync-confirm'];
  for (const id of fields) await p.fill(id, 'isolated fixture phrase');
  const lapsed = plan('none', 'none', { status: 'canceled', cloudSync: { usedBytes: 2 * gib, groupBytes: 2 * gib } });
  lapsed.autoSyncOnStop = true;
  await respond(p, { cloudSyncList: { ...data, entitled: false, quotaBytes: 0, availableBytes: 0 } });
  await changeStatus(p, lapsed);
  await p.waitForSelector('#cloud-lapse');
  assert.equal(await p.locator('#cloud-sync-note').isEditable(), false);
  assert.equal(await p.locator('#cloud-sync-upload-btn').isVisible(), false);
  assert.equal(await p.innerText('#cloud-upload-title'), 'Automatic backups');
  assert.ok(await p.locator('#cloud-sync-auto-toggle').isEnabled());
  for (const id of fields) assert.equal(await p.inputValue(id), '');
  await respond(p, { cloudSyncList: data });
  await changeStatus(p, paid);
  await p.waitForSelector('#cloud-sync-upload-btn');
  assert.equal(await p.innerText('#cloud-upload-title'), 'New backup');
  assert.ok(await p.locator('#cloud-sync-note').isEditable());
  for (const id of fields) assert.equal(await p.inputValue(id), '');
  await noWrites(p);
});
