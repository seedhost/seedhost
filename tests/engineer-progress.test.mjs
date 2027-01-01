import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';

const requestId = 'b'.repeat(32);
const call = (name, args = {}) => ({ id: `test-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const safe = data => validateCall('agentHelperSend', data, 'file:///desktop', 'file:///desktop', {
  senderId: 1, expectedSenderId: 1, isMainFrame: true,
});
const main = await readFile('dist/apps/desktop/main.js', 'utf8');
const handler = main.slice(main.indexOf("case 'agentHelperSend':"), main.indexOf("case 'agentHelperApprove':"));
function setup(calls) {
  const server = { id: 'a'.repeat(32), serverDir: 'fixture-private', name: 'private-world', game: 'minecraft',
    snapshotId: 'd'.repeat(64), state: 'offline', profile: { executable: 'fixture', args: [] } };
  let requests = 0;
  const app = { getState: async () => ({ server: { ...server }, system: { totalMemoryMiB: 4096 } }),
    readServerFile: async () => ({ text: 'motd=private-world\n', hash: 'fixture' }),
    createSnapshot: async () => { server.snapshotId = 'e'.repeat(64); },
  };
  const premium = { accountGeneration: 1, async chatAgent() {
    return { model: 'fixture', quota: null, content: 'private-reply', toolCalls: requests++ ? [] : calls };
  } };
  const helper = new AgenticHelper(app, premium);
  const events = [];
  const send = (emit = event => events.push(event)) => helper.sendUserMessage('private-prompt', { requestId, emit });
  return { app, server, premium, helper, send, events, requests: () => requests };
}

test('Engineer IPC binds only the request id and prompt to its own progress stream', async () => {
  const prompt = 'Check lag';
  assert.deepEqual(safe({ prompt }), { prompt });
  assert.deepEqual(safe({ prompt, requestId }), { prompt, requestId });
  for (const invalid of [null, 'x', {}, 123, 'D'.repeat(32)]) assert.throws(() => safe({ prompt, requestId: invalid }));
  assert.throws(() => safe({ prompt, requestId, emit: 'other' }));
  const f = setup([call('read_server_summary')]);
  const dispatch = new Function('agentHelper', 'pushToRenderer', 'p', `return (async () => { switch ('agentHelperSend') { ${handler} } })()`);
  await dispatch(f.helper, ev => f.events.push(ev), safe({ prompt, requestId }));
  assert.ok(f.events.some(e => e.requestId === requestId && e.phase === 'checking'));
  const n = f.events.length;
  await dispatch(f.helper, ev => f.events.push(ev), safe({ prompt }));
  assert.equal(f.events.length, n, 'legacy requests have no ambient event stream');
});

test('Real tool steps appear while a read is still pending, without sending filenames, prompts, model text or logs', async () => {
  const f = setup([call('read_config_file', { filename: 'spigot.yml' }), call('list_mods_or_plugins')]);
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  const read = f.app.readServerFile;
  f.app.readServerFile = async (id, name) => {
    if (name === 'spigot.yml') { entered.resolve(); await gate.promise; }
    return read(id, name);
  };
  const result = f.send();
  await entered.promise;
  const pending = structuredClone(f.events);
  gate.resolve();
  const { reply } = await result;
  assert.deepEqual(pending.map(e => e.phase), ['thinking', 'checking']);
  assert.match(pending.at(-1).summary, /config/i);
  assert.deepEqual(f.events.map(e => e.phase), ['thinking', 'checking', 'checked', 'checking', 'checked', 'thinking']);
  assert.deepEqual(f.events.map(e => e.step), [0, 1, 1, 2, 2, 2]);
  assert.deepEqual(reply.toolTrace.map(t => t.summary), f.events.filter(e => e.phase === 'checked').map(e => e.summary));
  for (const e of f.events) {
    assert.equal(e.type, 'agent-helper-progress');
    assert.equal(e.requestId, requestId);
    assert.doesNotMatch(JSON.stringify(e), /private|spigot\.yml|fixture/i);
  }
});

for (const interrupt of ['account', 'world', 'clear']) {
  test(`No completed step or following request leaks after changing ${interrupt} during a read`, async () => {
    const f = setup([call('read_config_file', { filename: 'spigot.yml' }), call('read_server_summary')]);
    f.app.readServerFile = async (_, name) => {
      if (name === 'spigot.yml') {
        if (interrupt === 'account') f.premium.accountGeneration++;
        if (interrupt === 'world') f.server.id = 'c'.repeat(32);
        if (interrupt === 'clear') f.helper.resetConversation();
      }
      return { text: 'view-distance: 5' };
    };
    await assert.rejects(f.send(), /account|conversation|world/i);
    assert.deepEqual(f.events.map(e => e.phase), ['thinking', 'checking']);
    assert.equal(f.requests(), 1);
  });
}

test('Live tool failure is reported without leaking error details or model arguments', async () => {
  const f = setup([call('read_config_file', { filename: 'private-file' })]);
  const { reply } = await f.send();
  assert.equal(reply.toolTrace[0].ok, false);
  assert.deepEqual(f.events.map(e => e.phase), ['thinking', 'checking', 'unavailable', 'thinking']);
  assert.doesNotMatch(JSON.stringify(f.events), /private/);
});

test('Preparing a proposal and applying an approved safe backup are separate events; a closed renderer cannot abort work', async () => {
  const f = setup([call('create_backup_snapshot', { reason: 'private-brief' })]);
  f.helper.setAutoApproveSafeFixes(true);
  const { reply } = await f.send(e => { f.events.push(e); if (e.phase === 'applying') throw new Error('Window closed'); });
  assert.equal(reply.proposals[0].status, 'applied');
  assert.deepEqual(f.events.map(e => e.phase), ['thinking', 'proposing', 'applying', 'applied']);
  assert.doesNotMatch(JSON.stringify(f.events), /private/);
});
