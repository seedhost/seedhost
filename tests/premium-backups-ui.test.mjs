import test from 'node:test';
import assert from 'node:assert/strict';
import { gib, plan, openShop, calls, hold, release, respond, emit, tick, changeStatus, worldId } from './premium-dashboard-fixture.mjs';

const upload = '#cloud-sync-upload-btn', note = '#cloud-sync-note', feedback = '#cloud-sync-feedback';
const mode = '#cloud-key-mode', phrase = '#cloud-sync-passphrase', confirm = '#cloud-sync-confirm';
const list = '#cloud-sync-list', preview = '#cloud-restore-preview', restore = '#cloud-restore-now';
const transfer = '#cloud-transfer', cancel = '#cloud-transfer-cancel';
const id = c => c.repeat(32);
const copy = (n, patch = {}) => ({ serverId: worldId, serverName: 'Moss hollow', id: id(n), game: 'minecraft',
  sizeBytes: gib, createdAt: Date.UTC(2026, 10, 12), encrypted: true, automatic: false, keyMode: 'passphrase',
  note: 'Before the winter build', ...patch });
const inventory = (patch = {}) => ({ entitled: true, usedBytes: 5 * gib, soloBytes: 3 * gib, groupBytes: 2 * gib,
  groupsAvailable: true, quotaBytes: 15 * gib, reservedBytes: gib, availableBytes: 9 * gib, maxUploadBytes: 5 * gib,
  snapshots: [copy('1'), copy('2', { serverId: id('b'), serverName: 'Redwood', game: 'rust', keyMode: 'device',
    note: 'Island', automatic: true, sizeBytes: 2 * gib })], snapshotCount: 2, retention: [],
  worlds: [{ serverId: worldId, serverName: 'Moss hollow', game: 'minecraft', sizeBytes: gib, snapshotCount: 1, automaticCount: 0 },
    { serverId: id('b'), serverName: 'Redwood', game: 'rust', sizeBytes: 2 * gib, snapshotCount: 1, automaticCount: 1 }], ...patch });
async function backups(t, listing = inventory(), status = plan()) {
  const p = await openShop(t, status, { values: { cloudSyncList: listing,
    cloudSyncUpload: { snapshot: copy('3') }, cloudSyncRestore: { restored: true, detail: 'Restored a separate world' } } });
  await p.click('#premium-cloud-backups-btn');
  await p.waitForSelector('#cloud-sync-list li');
  await tick(p);
  return p;
}
const event = (transferId, patch = {}) => ({ type: 'cloud-sync-progress', transferId, direction: 'upload',
  stage: 'uploading', doneBytes: gib, totalBytes: 4 * gib, percent: 25, cancellable: true, finished: false, ...patch });
const key = 'a disposable fixture phrase';

test('Portable uploads require a matching passphrase twice, never pass it as a label and clear both inputs before transfer', async t => {
  const page = await backups(t);
  assert.match(await page.innerText('#cloud-backups-dialog'), /this PC only/i);
  assert.ok(await page.locator(mode).isVisible());
  await page.selectOption(mode, 'passphrase');
  assert.match(await page.innerText('#cloud-key-help'), /cannot (reset|recover)|can’t (reset|recover)/i);
  await page.fill(phrase, key); await page.fill(confirm, key + 'x');
  await page.click(upload);
  assert.match(await page.innerText(feedback), /match/i);
  assert.equal((await calls(page, 'cloudSyncUpload')).length, 0);
  await page.fill(phrase, '  '); await page.fill(confirm, '  '); await page.click(upload);
  assert.equal((await calls(page, 'cloudSyncUpload')).length, 0);
  await page.fill(phrase, key); await page.fill(confirm, key); await page.fill(note, 'Keep this');
  await hold(page, 'cloudSyncUpload');
  await page.click(upload);
  await page.waitForFunction(() => window.premiumTest.calls.some(c => c.method === 'cloudSyncUpload'));
  const [payload] = await calls(page, 'cloudSyncUpload');
  assert.deepEqual([payload.passphrase, payload.note, payload.serverId, payload.username], [key, 'Keep this', worldId, 'river']);
  assert.match(payload.transferId, /^[a-f0-9]{32}$/);
  assert.equal(await page.inputValue(phrase), ''); assert.equal(await page.inputValue(confirm), '');
  assert.doesNotMatch(await page.innerText('#cloud-backups-dialog'), /disposable fixture/);
  await release(page, 'cloudSyncUpload');
  await tick(page);
  assert.match(await page.innerText(feedback), /uploaded/i);
});

test('Cloud upload progress shows real stage bytes, keeps the next draft and cancels only this request once', async t => {
  const page = await backups(t);
  await respond(page, { cloudSyncCancel: { cancelled: true } });
  await hold(page, 'cloudSyncUpload');
  await page.click(upload);
  await page.waitForFunction(() => window.premiumTest.calls.some(c => c.method === 'cloudSyncUpload'));
  const [{ transferId }] = await calls(page, 'cloudSyncUpload');
  assert.match(transferId ?? '', /^[a-f0-9]{32}$/);
  for (const [stage, label] of [['packing', /pack/i], ['checking-archive', /check.*archive/i], ['encrypting', /encrypt/i],
    ['checking-encryption', /check.*encryp/i], ['uploading', /upload/i]]) {
    await emit(page, event(transferId, { stage }));
    assert.match(await page.innerText(transfer), label);
  }
  assert.match(await page.innerText(transfer), /25%/);
  assert.match(await page.innerText(transfer), /1(?:\.00)? GB.*4(?:\.00)? GB/);
  await emit(page, event(id('0'), { stage: 'restoring' }));
  assert.doesNotMatch(await page.innerText(transfer), /restoring/i);
  await page.fill(note, 'Next label');
  await page.click(cancel);
  assert.ok(await page.locator(cancel).isDisabled());
  assert.deepEqual(await calls(page, 'cloudSyncCancel'), [{ transferId }]);
  await page.evaluate(() => { window.premiumTest.errors.cloudSyncUpload = 'Cloud Sync cancelled. Your existing backups are unchanged.'; });
  await emit(page, event(transferId, { finished: true }));
  await release(page, 'cloudSyncUpload'); await tick(page);
  assert.ok(await page.locator(transfer).isHidden());
  assert.match(await page.innerText(feedback), /cancelled/i);
  assert.equal(await page.inputValue(note), 'Next label');
  assert.ok(await page.locator(upload).isEnabled());
  await emit(page, event(transferId));
  assert.ok(await page.locator(transfer).isHidden());
});

test('Cross-PC preview includes the game, world, date, size and label, and publishes only after an explicit restore', async t => {
  const page = await backups(t);
  await page.locator(`${list} [data-action=restore]`).first().click();
  assert.equal((await calls(page, 'cloudSyncRestore')).length, 0);
  const content = await page.innerText(preview);
  for (const expected of [/Minecraft/, /Moss hollow/, /2026/, /1(?:\.00)? GB/, /Before the winter build/, /separate|new (world|copy)/i, /passphrase/i]) {
    assert.match(content, expected);
  }
  assert.ok(await page.locator(restore).isDisabled());
  await page.fill('#cloud-restore-key', key);
  await hold(page, 'cloudSyncRestore');
  await page.click(restore);
  const [request] = await calls(page, 'cloudSyncRestore');
  assert.equal(request.cloudSnapshotId, id('1')); assert.equal(request.passphrase, key);
  assert.equal(await page.inputValue('#cloud-restore-key'), '');
  for (const [stage, label] of [['downloading',/download/i], ['checking-download',/check.*download/i], ['decrypting',/decrypt/i],
    ['unpacking',/unpack/i], ['verifying',/verif/i], ['restoring',/restor/i]]) {
    await emit(page, event(request.transferId, { direction: 'restore', stage, cancellable: stage !== 'restoring' }));
    assert.match(await page.innerText(transfer), label);
  }
  assert.ok(await page.locator(cancel).isDisabled());
  assert.equal((await calls(page, 'cloudSyncCancel')).length, 0);
  await release(page, 'cloudSyncRestore'); await tick(page);
  assert.match(await page.innerText(feedback), /Restored a separate world/);
  assert.ok(await page.locator(preview).isHidden());
});

test('A PC-key backup explains recovery and never borrows a passphrase from a pending upload', async t => {
  const page = await backups(t);
  assert.ok(await page.locator(mode).isVisible());
  await page.selectOption(mode, 'passphrase'); await page.fill(phrase, key);
  await page.locator(`${list} [data-action=restore]`).last().click();
  const info = await page.innerText(preview);
  assert.match(info, /Rust/); assert.match(info, /original PC|PC that (made|created|uploaded)/i);
  assert.match(info, /download Rust/i);
  assert.ok(await page.locator('#cloud-restore-key').isHidden());
  await page.click(restore);
  const [request] = await calls(page, 'cloudSyncRestore');
  assert.equal(request.cloudSnapshotId, id('2')); assert.ok(!('passphrase' in request));
});

test('An older backup can be restored with its own passphrase; a failed decryption explains recovery and clears it', async t => {
  const page = await backups(t, inventory({ snapshots: [copy('1', { keyMode: undefined })] }));
  assert.ok(await page.locator('[data-action=key]').isVisible());
  await page.click('[data-action=key]');
  await page.evaluate(() => { window.premiumTest.errors.cloudSyncRestore = 'Could not decrypt this Cloud Sync backup.'; });
  await page.fill('#cloud-restore-key', 'old');
  await page.click(restore); await tick(page);
  assert.match(await page.innerText(feedback), /decrypt/i);
  assert.match(await page.innerText(preview), /original PC|cannot reset|can’t reset/i);
  assert.equal(await page.inputValue('#cloud-restore-key'), '');
  assert.equal((await calls(page, 'cloudSyncRestore'))[0].passphrase, 'old');
});

test('Closing clears secrets, reopening during an automatic job shows progress and the final copy cannot be cancelled', async t => {
  const page = await backups(t);
  assert.ok(await page.locator(mode).isVisible());
  await page.selectOption(mode, 'passphrase'); await page.fill(phrase, key); await page.fill(confirm, key);
  await page.click('#cloud-backups-close');
  await page.waitForFunction(() => document.querySelector('#cloud-sync-passphrase').value === '');
  assert.equal(await page.inputValue(confirm), '');
  const progress = event(id('c'), { direction: 'automatic', stage: 'packing' });
  await respond(page, { cloudSyncList: inventory({ progress }) });
  await page.click('#premium-cloud-backups-btn'); await tick(page);
  assert.match(await page.innerText(transfer), /automatic/i);
  assert.ok(await page.locator(upload).isDisabled());
  await emit(page, { ...progress, stage: 'confirming', cancellable: false, totalBytes: null, percent: null });
  assert.ok(await page.locator(cancel).isDisabled());
  assert.equal(await page.locator('#cloud-transfer-bar').getAttribute('value'), null);
  await emit(page, { ...progress, finished: true });
  assert.ok(await page.locator(transfer).isHidden());
  assert.ok(await page.locator(upload).isEnabled());
});

test('Billing switch drops private restore drafts and a late transfer event cannot revive the prior account', async t => {
  const page = await backups(t);
  await page.locator(`${list} [data-action=restore]`).first().click();
  assert.ok(await page.locator(preview).isVisible());
  await page.fill('#cloud-restore-key', key);
  await hold(page, 'cloudSyncRestore'); await page.click(restore);
  const [request] = await calls(page, 'cloudSyncRestore');
  await respond(page, { cloudSyncList: inventory({ worlds: [], snapshots: [] }), premiumStatus: plan('none', 'sync_15gb', { username: 'pine' }) });
  await page.evaluate(() => window.dispatchEvent(new Event('seedhost-premium-account')));
  await emit(page, event(request.transferId, { direction: 'restore' }));
  await release(page, 'cloudSyncRestore'); await tick(page);
  assert.ok(await page.locator(transfer).isHidden());
  assert.ok(await page.locator(preview).isHidden());
  assert.doesNotMatch(await page.innerText('#cloud-backups-dialog'), /winter build|restored a separate world|Redwood/i);
  assert.equal(await page.inputValue('#cloud-restore-key'), '');
});

for (const legacy of [false, true]) test(`An identical inventory refresh preserves the selected ${legacy ? 'legacy' : 'portable'} backup and consent`, async t => {
  const page = await backups(t, inventory({ snapshots: [copy('1', { keyMode: legacy ? undefined : 'passphrase' })] }));
  if (!legacy) {
    await page.click(`${list} [data-action=restore]`);
    await page.fill('#cloud-restore-key', key);
  }
  await emit(page, { type: 'cloud-sync-updated' });
  await tick(page);
  await page.click(legacy ? `${list} [data-action=restore]` : restore);
  await tick(page);
  assert.equal((await calls(page, 'cloudSyncRestore')).length, 1);
});

test('Losing the account while a response is pending clears sensitive metadata and blocks an old transfer handle', async t => {
  const page = await backups(t);
  await page.fill('#cloud-sync-search', 'Moss');
  await page.selectOption(mode, 'passphrase'); await page.fill(phrase, key);
  await page.click('#cloud-breakdown summary');
  await hold(page, 'premiumStatus');
  await page.evaluate(() => window.dispatchEvent(new Event('seedhost-account-changed')));
  assert.equal(await page.inputValue('#cloud-sync-search'), '');
  assert.equal(await page.inputValue(phrase), '');
  assert.doesNotMatch(await page.textContent('#cloud-worlds'), /Redwood/i);
  assert.doesNotMatch(await page.textContent('#cloud-storage-split'), /2\.00 GB/i);
  assert.equal(await page.locator('#cloud-retention').isVisible(), false);
  await emit(page, event(id('7')));
  assert.ok(await page.locator(transfer).isHidden());
  assert.equal((await calls(page, 'cloudSyncCancel')).length, 0);
  await release(page, 'premiumStatus');
});

test('Cancelling an automatic upload is reported as cancelled when the final event arrives', async t => {
  const progress = event(id('e'), { direction: 'automatic', stage: 'encrypting' });
  const page = await backups(t, inventory({ progress }));
  await respond(page, { cloudSyncCancel: { cancelled: true } });
  await page.click(cancel);
  await emit(page, { ...progress, finished: true });
  assert.match(await page.innerText(feedback), /cancelled/i);
  assert.ok(await page.locator(transfer).isHidden());
});

test('Cloud Storage breaks down solo, group, reserved and available bytes; filters by game, label and world without deleting', async t => {
  const page = await backups(t);
  assert.ok(await page.locator('#cloud-storage-split').isVisible());
  const usage = await page.innerText('#cloud-storage-split');
  for (const re of [/Solo backups\s*3(?:\.00)? GB/i, /Cloud Groups\s*2(?:\.00)? GB/i, /Pending\s*1(?:\.00)? GB/i]) assert.match(usage, re);
  assert.match(await page.innerText('#cloud-sync-quota-label'), /9(?:\.00)? GB (?:available|free)/i);
  const displayed = () => page.locator(`${list} .cloud-row strong`).allTextContents();
  await page.selectOption('#cloud-sync-game', 'rust');
  assert.deepEqual((await displayed()).map(x => x.trim()), ['Redwood']);
  await page.selectOption('#cloud-sync-game', 'all');
  await page.fill('#cloud-sync-search', 'WINTER');
  assert.deepEqual((await displayed()).map(x => x.trim()), ['Moss hollow']);
  await page.fill('#cloud-sync-search', 'not a world');
  assert.match(await page.innerText(list), /No matching|No matches/i);
  await page.click('#cloud-filter-clear');
  assert.equal((await displayed()).length, 2);
  await page.click('#cloud-breakdown summary');
  const worlds = await page.innerText('#cloud-worlds');
  assert.match(worlds, /Redwood[\s\S]*2(?:\.00)? GB/);
  assert.match(worlds, /Moss hollow[\s\S]*1(?:\.00)? GB/);
  await page.locator('#cloud-worlds button', { hasText: 'Moss hollow' }).click();
  await tick(page);
  assert.deepEqual((await displayed()).map(x => x.trim()), ['Moss hollow']);
  assert.equal((await calls(page, 'cloudSyncDelete')).length, 0);
});

test('Load older uses the opaque cursor, retains the latest rows, and never mistakes an empty filter for no backups', async t => {
  const page = await backups(t, inventory({ nextCursor: id('2'), snapshotCount: 3 }));
  assert.ok(await page.locator('#cloud-sync-more').isVisible());
  await page.fill('#cloud-sync-search', 'Summer');
  assert.match(await page.innerText(list), /older/i);
  await respond(page, { cloudSyncList: inventory({ nextCursor: null, snapshotCount: 3,
    snapshots: [copy('3', { note: 'Summer' })] }) });
  await page.click('#cloud-sync-more'); await tick(page);
  assert.equal((await calls(page, 'cloudSyncList')).at(-1).cursor, id('2'));
  assert.match(await page.innerText(list), /Summer/);
  await page.click('#cloud-filter-clear');
  assert.equal(await page.locator(`${list} .cloud-row`).count(), 3);
  assert.ok(await page.locator('#cloud-sync-more').isHidden());
});

test('Per-world cleanup requires Save, round-trips the account, game and world, and respects manual copies', async t => {
  const page = await backups(t);
  assert.ok(await page.locator('#cloud-retention').isVisible());
  await page.click('#cloud-retention summary');
  assert.match(await page.innerText('#cloud-retention'), /manual/i);
  assert.match(await page.innerText('#cloud-retention'), /this PC/i);
  const select = '#cloud-retention-count', save = '#cloud-retention-save';
  assert.equal(await page.inputValue(select), '');
  await page.selectOption(select, '3');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('seedhost-state-read', { detail: window.premiumTest.values.getState })));
  assert.equal(await page.inputValue(select), '3');
  assert.equal((await calls(page, 'cloudSyncSetRetention')).length, 0);
  const policy = { serverId: worldId, game: 'minecraft', keepAutomatic: 3 };
  await respond(page, { cloudSyncList: inventory({ retention: [policy] }), cloudSyncSetRetention: policy });
  await page.click(save); await tick(page);
  assert.deepEqual(await calls(page, 'cloudSyncSetRetention'), [{ ...policy, username: 'river' }]);
  assert.equal(await page.inputValue(select), '3');
  assert.ok(await page.locator(save).isDisabled());
  await page.selectOption(select, '');
  await respond(page, { cloudSyncList: inventory(), cloudSyncSetRetention: { ...policy, keepAutomatic: null } });
  await page.click(save); await tick(page);
  assert.equal((await calls(page, 'cloudSyncSetRetention')).at(-1).keepAutomatic, null);
  assert.equal((await calls(page, 'cloudSyncDelete')).length, 0);
});

test('Full or reserved storage blocks a futile upload but leaves restore, cleanup and an honest next step', async t => {
  const page = await backups(t, inventory({ usedBytes: 14 * gib, reservedBytes: gib, soloBytes: 12 * gib, availableBytes: 0 }));
  assert.ok(await page.locator(upload).isDisabled());
  assert.match(await page.innerText('#cloud-capacity-help'), /delete|free space|larger plan/i);
  assert.ok(await page.locator(`${list} [data-action=restore]`).first().isEnabled());
  assert.ok(await page.locator(`${list} [data-action=delete]`).first().isEnabled());
  assert.equal((await calls(page, 'cloudSyncUpload')).length, 0);
});

test('A lapsed plan preserves downloads and explains group return before any grace period, without starting checkout', async t => {
  const status = plan('none', 'none', { status: 'canceled', cloudSync: { usedBytes: 5 * gib, groupBytes: 2 * gib, snapshotCount: 2 } });
  const page = await backups(t, inventory({ entitled: false, quotaBytes: 0, availableBytes: 0 }), status);
  assert.ok(await page.locator(upload).isDisabled());
  assert.ok(await page.locator('#cloud-lapse').isVisible());
  const detail = await page.innerText('#cloud-lapse');
  assert.match(detail, /restore/i);
  assert.match(detail, /move (?:the )?group back|move (?:it )?back to (?:my|your) PC/i);
  assert.match(detail, /after .*move|only (?:after|once)/i);
  assert.ok(await page.locator(`${list} [data-action=restore]`).first().isEnabled());
  await page.click('#cloud-view-plan');
  assert.ok(await page.locator('#cloud-backups-dialog').isHidden());
  assert.ok(await page.locator('#premium-panel').isVisible());
  assert.equal((await calls(page, 'premiumCheckout')).length, 0);
});

test('Storage from an earlier service has no invented solo/group split or nonfunctional retention editor', async t => {
  const page = await backups(t, { entitled: true, quotaBytes: 15 * gib, usedBytes: 7 * gib, snapshots: [copy('1')] });
  assert.ok(await page.locator('#cloud-storage-split').isHidden());
  assert.ok(await page.locator('#cloud-retention').isHidden());
  assert.match(await page.innerText('#cloud-sync-quota-label'), /7(?:\.00)? GB/);
  assert.ok(await page.locator(upload).isEnabled());
});

test('Switching away and back during a settings flush cannot submit the old label', async t => {
  const page = await backups(t);
  await page.fill(note, 'only the first world');
  await page.evaluate(() => {
    window.seedDashboard = { ...window.seedDashboard, flushProperties: () => new Promise(resolve => { window.releaseFlush = resolve; }) };
  });
  await page.click(upload);
  await page.waitForFunction(() => typeof window.releaseFlush === 'function');
  await page.evaluate(() => {
    const state = window.premiumTest.values.getState;
    for (const id of ['b'.repeat(32), state.server.id]) {
      window.dispatchEvent(new CustomEvent('seedhost-state-read', { detail: { ...state, server: { ...state.server, id } } }));
    }
    window.releaseFlush(true);
  });
  await tick(page);
  assert.equal((await calls(page, 'cloudSyncUpload')).length, 0);
  assert.match(await page.innerText(feedback), /world changed/i);
});

test('An unsaved auto-sync change rolls back on failure and the error stays in the dialog', async t => {
  const page = await backups(t);
  await page.evaluate(() => { window.premiumTest.errors.premiumSetAutoSync = 'Save failed'; });
  await page.click('#cloud-sync-auto-toggle');
  await tick(page);
  assert.ok(!await page.isChecked('#cloud-sync-auto-toggle'));
  assert.match(await page.innerText(feedback), /Save failed/);
});

test('Filtering disarms a pending deletion and a refreshed backup cannot inherit restore consent', async t => {
  const page = await backups(t);
  assert.ok(await page.locator('#cloud-sync-search').isVisible());
  const del = page.locator(`${list} [data-action=delete]`).first();
  await del.click();
  await page.fill('#cloud-sync-search', 'Moss');
  assert.equal(await del.innerText(), 'Delete');
  await page.locator(`${list} [data-action=restore]`).first().click();
  await page.fill('#cloud-restore-key', key);
  await respond(page, { cloudSyncList: inventory({ snapshots: [copy('1', { note: 'Replacement' })] }) });
  await emit(page, { type: 'cloud-sync-updated' });
  await tick(page);
  assert.ok(await page.locator(preview).isHidden());
  assert.equal(await page.inputValue('#cloud-restore-key'), '');
  assert.equal((await calls(page, 'cloudSyncRestore')).length, 0);
  assert.equal((await calls(page, 'cloudSyncDelete')).length, 0);
});

test('Cloud tools and their key warnings fit the minimum window without hiding the last line, and disclosures have a cue', async t => {
  const page = await backups(t);
  await page.setViewportSize({ width: 960, height: 660 });
  for (const theme of ['dark', 'light']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    for (const view of ['base', 'portable', 'worlds', 'rule']) {
      await page.selectOption(mode, view === 'portable' ? 'passphrase' : 'device');
      await page.evaluate(view => {
        document.getElementById('cloud-breakdown').open = view === 'worlds';
        document.getElementById('cloud-retention').open = view === 'rule';
      }, view);
      await tick(page);
      const box = await page.locator('#cloud-backups-dialog').evaluate(n => ({ wide: n.scrollWidth - n.clientWidth,
        tall: n.scrollHeight - n.clientHeight, cues: n.querySelectorAll('summary .summary-chevron').length }));
      assert.deepEqual(box, { wide: 0, tall: 0, cues: 2 }, `${view} ${theme}: ${JSON.stringify(box)}`);
    }
  }
});

test('A plan pause disables uploads before a late stale inventory can re-enable them, and old success is not shown on reopen', async t => {
  const page = await backups(t);
  await page.click(upload);
  await page.waitForFunction(() => /uploaded/i.test(document.querySelector('#cloud-sync-feedback').textContent));
  await page.click('#cloud-backups-close');
  const paused = plan('agent_starter', 'sync_15gb', { status: 'past_due', hasActiveSubscription: false,
    entitlements: plan('none', 'none').subscription.entitlements, cloudSync: { snapshotCount: 2, usedBytes: gib, quotaBytes: 0 } });
  await changeStatus(page, paused);
  await hold(page, 'cloudSyncList');
  await page.click('#premium-cloud-backups-btn');
  assert.ok(await page.locator(upload).isDisabled());
  assert.doesNotMatch(await page.innerText(feedback), /Uploaded encrypted/i);
  await release(page, 'cloudSyncList'); await tick(page);
  assert.ok(await page.locator(upload).isDisabled());
  assert.ok(await page.locator(`${list} [data-action=restore]`).first().isEnabled());
});

test('Do not put the unlock phrase in the unencrypted backup label', async t => {
  const page = await backups(t);
  await page.fill(note, 'My phrase: ' + key);
  await page.selectOption(mode, 'passphrase');
  await page.fill(phrase, key); await page.fill(confirm, key); await page.click(upload);
  await tick(page);
  assert.equal((await calls(page, 'cloudSyncUpload')).length, 0);
  assert.match(await page.innerText(feedback), /label/);
});

test('A late cleanup response after changing worlds cannot clear the newer world’s editor', async t => {
  const page = await backups(t);
  await page.click('#cloud-retention summary');
  await page.selectOption('#cloud-retention-count', '5');
  await hold(page, 'cloudSyncSetRetention');
  await page.click('#cloud-retention-save');
  await page.evaluate(() => {
    const f = window.premiumTest;
    const state = f.values.getState;
    state.server = { ...state.server, id: 'b'.repeat(32), name: 'Redwood', game: 'rust' };
    window.dispatchEvent(new CustomEvent('seedhost-state-read', { detail: state }));
  });
  await respond(page, { cloudSyncSetRetention: { serverId: worldId, game: 'minecraft', keepAutomatic: 5 } });
  await release(page, 'cloudSyncSetRetention'); await tick(page);
  assert.equal(await page.inputValue('#cloud-retention-count'), '');
  assert.match(await page.innerText('#cloud-policy-world'), /Redwood/);
  assert.doesNotMatch(await page.innerText(feedback), /Moss|Saving cleanup/);
});
