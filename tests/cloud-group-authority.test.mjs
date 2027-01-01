import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { validateCall } from '../dist/src/core/ipc-policy.js';
import { keepGroupInCloud } from '../dist/src/core/cloud-group-setup.js';

const source = await readFile('dist/apps/desktop/main.js', 'utf8');
const serverId = 'a'.repeat(32), fingerprint = 'b'.repeat(64), device = 'f'.repeat(64);
const payload = { serverId, name: 'Visible name', fingerprint };
const validate = p => validateCall('cloudKeepGroup', p, 'file:///desktop', 'file:///desktop',
  { senderId: 1, expectedSenderId: 1, isMainFrame: true });

test('Keep in Cloud IPC binds the intended library server and group, never authority or a direct address', () => {
  assert.deepEqual(validate(payload), payload);
  for (const bad of [{ name: payload.name, fingerprint }, { ...payload, serverId: '' }, { ...payload, serverId: 'bogus' },
    { ...payload, owner: true }, { ...payload, device }, { ...payload, invite: 'other' }, { ...payload, address: 'moss' }]) {
    assert.throws(() => validate(bad));
  }
});

function harness() {
  const calls = [];
  const account = { signedIn: true, username: 'owner' };
  const state = { server: { id: serverId, name: 'Moss', game: 'minecraft', group: { fingerprint } } };
  const keeper = { youOwn: true, fingerprint, online: true, mode: 'off', keptBy: null, keptByThisPc: false };
  let moved = false;
  const info = { signedIn: true, entitled: true, cloudDevice: device, quotaBytes: 1000, usedBytes: 20, releaseGraceMs: 123000 };
  const serving = { group: fingerprint, label: 'moss', address: 'moss.play.seedhost.org', state: 'serving' };
  const premium = { accountGeneration: 1,
    async getSessionInfo() { return { signedIn: true, username: 'owner' }; },
    async cloudGroups() { return { ...info, groups: moved ? [serving] : [] }; },
    async listCloudSnapshots() { return { snapshots: [{ serverId }] }; },
    async suggestCloudAddress(name) { calls.push(['suggest', name]); return { label: 'moss' }; },
    async startCloudGroup() { calls.push(['start']); return { cloudDevice: device, group: { group: fingerprint } }; } };
  const service = { async status() { return keeper; }, async approve(fp, id, allow, check) { check(); calls.push(['approve', fp, id, allow]); moved = true; } };
  const app = { getState: async () => structuredClone(state),
    async createInviteForGroup(...args) { calls.push(['invite', ...args]); return { code: 'test' }; } };
  const invoke = (name, p = payload) => {
    const block = source.split(`case '${name}':`)[1].split('case ')[0];
    return new (async () => {}).constructor('p', 'accounts', 'backend', 'keepOnline', 'premiumClient', 'linkPremium', 'keepGroupInCloud', block)(
      p, { status: async () => ({ ...account }) }, app, service, premium, async () => null, keepGroupInCloud);
  };
  return { calls, account, state, keeper, premium, service, app, invoke, info, serving };
}

test('A verified move sends only the real world name and limits the invitation to that server and the Cloud device', async () => {
  const h = harness();
  const result = await h.invoke('cloudKeepGroup');
  assert.equal(result.group, fingerprint);
  assert.deepEqual(h.calls, [['suggest', 'Moss'], ['invite', fingerprint, device, serverId], ['start'], ['approve', fingerprint, device, true]]);
  const status = await h.invoke('cloudGroupStatus');
  assert.equal(status.releaseGraceMs, 123000);
  assert.equal(status.group.address, h.serving.address);
});

for (const mode of ['server', 'group', 'member', 'unknown', 'offline', 'kept', 'Rust', 'account', 'change during check']) {
  test(`Refuse a new group move without a current owner receipt: ${mode}`, async () => {
    const h = harness();
    if (mode === 'server') h.state.server.id = '8'.repeat(32);
    if (mode === 'group') h.state.server.group.fingerprint = '0'.repeat(64);
    if (mode === 'member') h.keeper.youOwn = false;
    if (mode === 'unknown') h.keeper.fingerprint = 'c'.repeat(64);
    if (mode === 'offline') h.keeper.online = false;
    if (mode === 'kept') Object.assign(h.keeper, { mode: 'address', keptByThisPc: true });
    if (mode === 'Rust') h.state.server.game = 'rust';
    if (mode === 'account') h.account.username = 'other';
    if (mode === 'change during check') h.service.status = async () => { h.premium.accountGeneration++; return h.keeper; };
    await assert.rejects(h.invoke('cloudKeepGroup'), /world|owner|group|account|PC/i);
    assert.deepEqual(h.calls, []);
  });
}

test('A local account replacement during cloud polling never reaches approval', async () => {
  const h = harness();
  const request = h.premium.startCloudGroup;
  h.premium.startCloudGroup = async () => { h.account.username = 'another'; return request(); };
  await assert.rejects(h.invoke('cloudKeepGroup'), /account/i);
  assert.ok(!h.calls.some(c => c[0] === 'approve'));
});

for (const method of ['cloudGroupStatus', 'cloudSyncList']) {
  test(`A callback queued after a generation change cannot return a stale ${method} response`, async () => {
    const h = harness();
    h.premium.cloudGroups = async () => { h.premium.accountGeneration++; return { ...h.info, groups: [h.serving] }; };
    h.premium.listCloudSnapshots = async () => { h.premium.accountGeneration++; return { snapshots: [{ serverId }] }; };
    const result = await h.invoke(method).catch(error => ({ error: error.message }));
    assert.ok(!result.signedIn && !result.group && !result.snapshots, JSON.stringify(result));
    assert.match(result.error || 'account changed', /account|world/i);
  });
}

for (const issue of ['ambiguous active homes', 'invalid device', 'unknown state', 'different address', 'live receipt mismatch']) {
  test(`Do not act on a cloud group response with ${issue}`, async () => {
    const h = harness();
    const live = { ...h.serving };
    if (issue === 'invalid device') h.info.cloudDevice = 'wrong';
    if (issue === 'unknown state') live.state = 'missing';
    if (issue === 'different address') live.address = 'elsewhere.play.seedhost.org';
    let reads = 0;
    h.premium.cloudGroups = async () => {
      if (++reads > 1 && issue === 'unknown state') throw new Error('Fixture ended');
      return { ...h.info, groups: issue === 'ambiguous active homes' ? [live, live] : [live] };
    };
    if (issue === 'live receipt mismatch') {
      h.premium.cloudGroups = async () => ({ ...h.info, groups: [live, live] });
      await assert.rejects(h.invoke('cloudGroupStatus'), /confirm|group/i);
    } else await assert.rejects(h.invoke('cloudKeepGroup'), /confirm|identify|group|invalid/i);
    assert.deepEqual(h.calls, []);
  });
}

test('Changing the selected world during a group lookup never invites a different server', async () => {
  const h = harness();
  h.premium.suggestCloudAddress = async () => {
    h.state.server.id = '0'.repeat(32);
    return { label: 'moss' };
  };
  await assert.rejects(h.invoke('cloudKeepGroup'), /world|group|changed/i);
  assert.deepEqual(h.calls, []);
});

test('The desktop requires a live owner check, and invalidates an approval as the account changes', async () => {
  const h = harness();
  let guard;
  h.service.status = async (_fp, options) => { assert.equal(options?.fresh, true); return h.keeper; };
  h.service.approve = async (_fp, _device, _allow, check) => { guard = check; h.premium.accountGeneration++; check(); };
  await assert.rejects(h.invoke('cloudKeepGroup'), /account changed/i);
  assert.equal(typeof guard, 'function');
});
