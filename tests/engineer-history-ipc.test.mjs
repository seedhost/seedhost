import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { validateCall } from '../dist/src/core/ipc-policy.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { PremiumService } from '../dist/src/premium/server.js';
import { EngineerSessions } from '../dist/src/core/engineer-sessions.js';

const main = await readFile('dist/apps/desktop/main.js', 'utf8');
const ipc = (method, data) => validateCall(method, data, 'file:///desktop', 'file:///desktop',
  { senderId: 1, expectedSenderId: 1, isMainFrame: true });
for (const [method, fields] of [['agentHelperSend', { prompt: 'Inspect' }], ['agentHelperSetAutoApprove', { enabled: true }], ['agentHelperReset', {}]]) {
  test(`${method} validates the intended server but accepts no owner, command, receipt or path from a renderer`, () => {
    for (const serverId of [null, 'e'.repeat(32)]) {
      const body = { ...fields, serverId };
      assert.deepEqual(ipc(method, body), body);
      for (const field of ['owner', 'command', 'receipt', 'path', 'messages']) assert.throws(() => ipc(method, { ...body, [field]: 'other' }));
    }
    for (const serverId of [true, 'sample', '.', {}, 'A'.repeat(32)]) assert.throws(() => ipc(method, { ...fields, serverId }));
  });
}

test('Desktop dispatch waits for Clear, scopes progress and forwards expected-world checks through the existing preload', async () => {
  assert.match(main, /new EngineerSessions\(backend, premiumClient, root,/);
  assert.match(main, /basic_text/, 'do not store chats with a plaintext fallback on Linux');
  const make = (method, next) => main.split(`case '${method}':`)[1].split(next)[0];
  const calls = [], events = [];
  const agent = {
    getState() { return calls.length; },
    sendUserMessage(prompt, stream, id) { calls.push([prompt, id]); stream.emit(stream.requestId); },
    setAutoApproveSafeFixes(value, id) { calls.push([value, id]); },
    async resetConversation(id) { await new Promise(resolve => setImmediate(resolve)); calls.push(['reset', id]); },
  };
  const invoke = (method, payload, end = 'case ') => new (async () => {}).constructor('p', 'agentHelper', 'pushToRenderer',
    make(method, end))(ipc(method, payload), agent, e => events.push(e));
  const serverId = 'f'.repeat(32), requestId = 'b'.repeat(32);
  await invoke('agentHelperSend', { prompt: 'Inspect', serverId, requestId });
  await invoke('agentHelperSetAutoApprove', { enabled: false, serverId });
  assert.equal(await invoke('agentHelperReset', { serverId }, 'default:'), 3);
  assert.deepEqual(calls, [['Inspect', serverId], [false, serverId], ['reset', serverId]]);
  assert.deepEqual(events, [requestId]);
});

async function paidLibrary(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'engineer-pc-'));
  const profile = path.join(root, 'profile'), source = path.join(root, 'world');
  const vault = { encrypt: s => Buffer.from(s).reverse(), decrypt: blob => Buffer.from(blob).reverse().toString() };
  const identity = await createIdentity();
  const create = () => new SeedHostApplication(profile, identity, { groupHandbackCheckMs: 0 });
  let app = create();
  const service = new PremiumService({ root: path.join(root, 'service'), host: '127.0.0.1', port: 0, devMock: true });
  t.after(async () => { await app.close(); await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const { baseUrl } = await service.start();
  await app.open(); await mkdir(source);
  await writeFile(path.join(source, 'server.jar'), 'fixture, not executable');
  await writeFile(path.join(source, 'server.properties'), 'motd=Fixture\nview-distance=8\n');
  await app.importExisting(source, true);
  const serverId = (await app.getState()).server.id;
  const login = () => new PremiumClient(profile, { baseUrl, vault, directoryUser: async () => 'birch' });
  const client = login();
  await client.signIn('birch', randomUUID());
  await client.checkout({ agent: 'agent_starter', cloudSync: 'none' });
  const chats = new EngineerSessions(app, client, profile, vault);
  return { get app() { return app; }, profile, serverId, login, client, vault, chats,
    async reopen() { await app.close(); app = create(); await app.open(); } };
}

test('A real disposable library, loopback Premium and the offline provider fixture preserve one audited backup after restart', async t => {
  const f = await paidLibrary(t);
  const { app, profile, serverId, login, client, vault, chats } = f;
  const events = [];
  const result = await chats.sendUserMessage('Create a backup of this world.', { requestId: 'a'.repeat(32), emit: e => events.push(e) }, serverId);
  assert.ok(events.some(e => e.phase === 'checked'));
  const [decision] = result.reply.proposals;
  assert.equal(decision.status, 'pending');
  // A long save can outlast the cached receipt; recheck local identity without a second network round trip.
  const createSnapshot = app.createSnapshot.bind(app);
  const readPlan = t.mock.method(client, 'getSubscription');
  t.mock.method(app, 'createSnapshot', async (...args) => {
    const value = await createSnapshot(...args);
    client.engineerReceipt.checkedAt = Date.now() - 60_000;
    readPlan.mock.resetCalls();
    return value;
  });
  assert.equal((await chats.approveProposal(decision.id)).status, 'applied');
  assert.equal(readPlan.mock.callCount(), 0, 'an already applied change must not look like a failed operation on a lost connection');
  const current = (await app.getState()).server.snapshotId;
  const charged = (await client.getSubscription()).aiUsage;
  assert.equal(charged.messagesUsed, 1);
  assert.ok(charged.spendMicroUsd > 0);
  await f.reopen();
  const reopened = new EngineerSessions(f.app, login(), profile, vault);
  const state = await reopened.getState();
  assert.equal(state.history, 'session');
  assert.equal(state.serverId, serverId);
  assert.equal(state.messages[1].proposals[0].status, 'applied');
  assert.ok(state.messages[1].archived);
  assert.equal((await f.app.getState()).server.snapshotId, current);
  await assert.rejects(reopened.approveProposal(decision.id), /not found|expired/i);
  assert.equal((await login().getSubscription()).aiUsage.spendMicroUsd, charged.spendMicroUsd);
  await reopened.resetConversation(serverId);
  assert.deepEqual((await new EngineerSessions(f.app, login(), profile, vault).getState()).messages, []);
});

test('A read-only triage uses one real service turn, preserves the selected revision and keeps only the short receipt after restart', async t => {
  const f = await paidLibrary(t);
  const { serverId, profile, client, vault, chats } = f;
  const before = (await f.app.getState()).server.snapshotId;
  const count = (await f.app.listSnapshots()).length;
  await chats.setAutoApproveSafeFixes(true, serverId);
  const events = [];
  const triage = { requestId: 'a'.repeat(32), triage: true, emit: e => events.push(e) };
  const result = await chats.sendUserMessage('Check lag and RAM. No edits.', triage, serverId);
  assert.ok(events.some(e => e.phase === 'checked')); assert.ok(result.reply.triage?.length);
  assert.equal(result.reply.proposals, undefined);
  assert.equal((await f.app.getState()).server.snapshotId, before);
  assert.equal((await f.app.listSnapshots()).length, count);
  const used = (await client.getSubscription()).aiUsage;
  assert.equal(used.messagesUsed, 1); assert.equal(used.reservedMicroUsd, 0);
  assert.ok(used.spendMicroUsd > 0);
  await f.reopen();
  const reopened = new EngineerSessions(f.app, f.login(), profile, vault);
  const state = await reopened.getState();
  assert.equal(state.serverId, serverId); assert.equal(state.messages[1].archived, true);
  assert.deepEqual(state.messages[1].triage, result.reply.triage);
  assert.deepEqual(state.pendingProposals, []);
  assert.equal((await f.login().getSubscription()).aiUsage.spendMicroUsd, used.spendMicroUsd);
});
