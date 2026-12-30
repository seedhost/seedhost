import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';
import { PremiumClient } from '../dist/src/core/premium-client.js';

async function engineer(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'engineer-account-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const file = path.join(root, 'server.properties');
  await writeFile(file, 'motd=original\n');
  const server = { id: 'world-a', game: 'minecraft', name: 'World A', serverDir: root, snapshotId: 'initial', state: 'offline' };
  const app = {
    getState: async () => ({ server: { ...server } }),
    async createSnapshot(id) { assert.equal(id, server.id); server.snapshotId += '-saved'; },
    async readServerFile(id) { assert.equal(id, server.id); return { text: await readFile(file, 'utf8'), hash: 'fixture' }; },
    async writeServerFile(id, name, text) { assert.equal(id, server.id); assert.equal(name, 'server.properties'); await writeFile(file, text); },
    async saveServerSettings(id, { motd }) { assert.equal(id, server.id); await writeFile(file, `motd=${motd}\n`); },
  };
  const baseUrl = 'http://127.0.0.1:0';
  const premium = new PremiumClient(root, { baseUrl });
  const chats = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    if (url === `${baseUrl}/v1/auth/session`) return Response.json({ subscription: { username: body.ticket }, token: 'fixture' });
    assert.equal(url, `${baseUrl}/v1/agent/chat`);
    chats.push(body.messages);
    return Response.json({ model: 'fixture', content: '', quota: { messagesUsed: 1 }, toolCalls: [{ id: 'tool', type: 'function',
      function: { name: 'edit_server_property', arguments: JSON.stringify({ key: 'motd', value: 'proposed' }) } }] });
  });
  await premium.signInWithTicket('alice');
  const helper = new AgenticHelper(app, premium);
  return { app, premium, helper, chats, file, read: () => readFile(file, 'utf8') };
}

for (const phase of ['reply', 'backup', 'approval', 'switch back', 'reset chat']) {
  test(`Engineer discards stale changes after a new session: ${phase}`, async t => {
    const { app, premium, helper, read } = await engineer(t);
    helper.setAutoApproveSafeFixes(phase !== 'approval');
    const started = Promise.withResolvers(), finish = Promise.withResolvers();
    const pauseAfter = fn => async (...args) => {
      const result = await fn(...args);
      started.resolve();
      await finish.promise;
      return result;
    };
    if (phase === 'backup') app.createSnapshot = pauseAfter(app.createSnapshot);
    else if (phase !== 'approval') premium.chatAgent = pauseAfter(premium.chatAgent.bind(premium));
    const task = helper.sendUserMessage('Alice-only request');
    const id = phase === 'approval' ? (await task).reply.proposals[0].id : await started.promise;
    if (phase === 'reset chat') helper.resetConversation();
    else {
      await premium.signOut();
      await premium.signInWithTicket('bob');
      if (phase === 'switch back') await premium.signInWithTicket('alice');
    }
    finish.resolve();
    const result = await (id ? helper.approveProposal(id) : task).catch(error => error);
    assert.equal(await read(), 'motd=original\n');
    assert.match(result.message ?? result.resultMessage, /account|conversation|not found|reset/i);
    assert.deepEqual(helper.getState().messages, []);
    assert.deepEqual(helper.getState().pendingProposals, []);
    if (phase !== 'reset chat') assert.equal(helper.getState().autoApproveSafeFixes, false);
  });
}

test('the next Engineer account inherits neither chat history nor auto-approval', async t => {
  const { helper, premium, chats, read } = await engineer(t);
  helper.setAutoApproveSafeFixes(true);
  await helper.sendUserMessage('Alice-only request');
  assert.equal(await read(), 'motd=proposed\n');
  await premium.signInWithTicket('bob');
  const state = helper.getState();
  await helper.sendUserMessage('Bob-only request');
  assert.doesNotMatch(JSON.stringify(chats.at(-1)), /Alice-only/);
  assert.equal(state.quota, null);
  assert.deepEqual(state.messages, []);
  assert.equal(helper.getState().pendingProposals.length, 1);
});

test('a delayed Engineer send cannot use the new account to submit an old prompt', async t => {
  const { premium, helper, chats } = await engineer(t);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const resolve = premium.resolveBaseUrl.bind(premium);
  t.mock.method(premium, 'resolveBaseUrl', async () => {
    started.resolve();
    await finish.promise;
    return resolve();
  }, { times: 1 });
  const sending = helper.sendUserMessage('Alice-only request');
  await started.promise;
  await premium.signInWithTicket('bob');
  finish.resolve();
  const result = await sending.catch(error => error);
  assert.equal(chats.length, 0);
  assert.match(result.message, /account/i);
});

test('Engineer reports a committed edit if the second backup fails, not an unchanged server', async t => {
  const { app, helper, read } = await engineer(t);
  const get = app.getState;
  let state = 'running', saves = 0;
  app.getState = async () => ({ server: { ...(await get()).server, state } });
  app.stopServer = async () => { state = 'offline'; };
  app.startServer = async () => { state = 'running'; };
  app.createSnapshot = async () => { if (++saves === 2) throw new Error('No space left'); };
  const { id } = (await helper.sendUserMessage('Edit MOTD')).reply.proposals[0];
  const result = await helper.approveProposal(id, { stopAndRestartIfRunning: true });
  assert.equal(await read(), 'motd=proposed\n');
  assert.equal(result.status, 'failed');
  assert.doesNotMatch(result.resultMessage, /nothing was changed/i);
  assert.match(result.resultMessage, /changed|saved|made/i);
  assert.match(result.resultMessage, /backup.*no space/i);
  assert.match(result.resultMessage, state === 'running' ? /running again/i : /stopped/i);
});

test('approving the same pending Engineer fix twice applies it only once', async t => {
  const { app, helper, read } = await engineer(t);
  const write = t.mock.method(app, 'writeServerFile');
  const { id } = (await helper.sendUserMessage('Edit MOTD')).reply.proposals[0];
  const results = await Promise.all([helper.approveProposal(id), helper.approveProposal(id)]);
  assert.equal(await read(), 'motd=proposed\n');
  assert.equal(write.mock.callCount(), 1);
  assert.deepEqual(results.map(r => r.status), ['applied', 'applied']);
});

test('two approvals for one Engineer backup share the same in-flight save', async t => {
  const { app, premium, helper } = await engineer(t);
  premium.chatAgent = async () => ({ content: '', model: 'fixture', quota: null, toolCalls: [
    { id: 'b', type: 'function', function: { name: 'create_backup_snapshot', arguments: '{}' } },
  ] });
  const save = t.mock.method(app, 'createSnapshot');
  const { id } = (await helper.sendUserMessage('Back up')).reply.proposals[0];
  const results = await Promise.all([helper.approveProposal(id), helper.approveProposal(id)]);
  assert.equal(save.mock.callCount(), 1);
  assert.deepEqual(results.map(r => r.status), ['applied', 'applied']);
});
