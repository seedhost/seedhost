import test from 'node:test';
import assert from 'node:assert/strict';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';

const call = (name, args, id = 'action-1') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const edit = (key, value, id) => call('edit_server_property', { key, value }, id);
function setup(calls, initial = {}) {
  const server = { id: '7'.repeat(32), name: 'Fern', serverDir: 'fixture', snapshotId: 'a'.repeat(64),
    game: 'minecraft', state: 'offline', profile: { executable: 'fixture', args: [] }, ...initial };
  const actions = [], requests = [];
  let text = 'motd=Fern\nwhite-list=true\ndifficulty=easy\ngamemode=creative\n';
  const app = {
    getState: async () => ({ server: structuredClone(server) }),
    readServerFile: async () => ({ text, hash: 'stub' }),
    async writeServerFile(id, file, next) { assert.equal(id, server.id); actions.push('write'); text = next; },
    async createSnapshot() { actions.push('save'); server.snapshotId += 'a'; },
    async stopServer() { actions.push('stop'); server.state = 'offline'; server.snapshotId += 'b'; },
    async startServer() { actions.push('start'); server.state = 'running'; },
  };
  const premium = {
    accountGeneration: 1,
    async chatAgent(request) {
      requests.push(structuredClone(request));
      return { model: 'test', quota: null, content: null, toolCalls: calls };
    },
  };
  const helper = new AgenticHelper(app, premium);
  const ask = async () => (await helper.sendUserMessage('Check this server.')).reply;
  return { helper, app, server, premium, actions, requests, ask, current: () => text };
}

for (const [name, operation] of [
  ['unsupported key', edit('online-mode', 'false')],
  ['bad value', edit('view-distance', '450')],
  ['bad batch key', call('edit_server_properties_batch', { changes: { motd: 'Example', 'other-setting': 'true' } })],
  ['duplicate normalized key', call('edit_server_properties_batch', { changes: { motd: 'First', ' motd ': 'Last' } })],
  ['unknown operation', call('unsupported_action', {})],
  ['invalid tool JSON', { id: 'op', type: 'function', function: { name: 'create_backup_snapshot', arguments: '{' } }],
]) {
  test(`Engineer refuses ${name} before offering an action or stopping the server`, async () => {
    const f = setup([operation], { state: 'running' });
    const reply = await f.ask();
    assert.equal(reply.proposals?.length ?? 0, 0);
    assert.equal(reply.toolTrace?.[0].ok, false);
    assert.deepEqual(f.helper.getState().pendingProposals, []);
    assert.deepEqual(f.actions, []);
  });
}

for (const action of [edit('white-list', false), edit('server-port', 26001), edit('gamemode', 'creative'),
  call('edit_server_properties_batch', { changes: { 'view-distance': 8, 'enforce-whitelist': false } })]) {
  test(`Disruptive settings always require an explicit review: ${action.function.arguments}`, async () => {
    const f = setup([action]);
    f.helper.setAutoApproveSafeFixes(true);
    const [proposal] = (await f.ask()).proposals;
    assert.equal(proposal.risk, 'moderate');
    assert.equal(proposal.status, 'pending');
    assert.deepEqual(f.actions, []);
  });
}

test('Hardcore preview includes the forced changes the Settings writer will actually make', async () => {
  const f = setup([edit('hardcore', true)]);
  f.helper.setAutoApproveSafeFixes(true);
  const [proposal] = (await f.ask()).proposals;
  assert.match(proposal.diffPreview, /- difficulty=easy\n\+ difficulty=hard/);
  assert.match(proposal.diffPreview, /- gamemode=creative\n\+ gamemode=survival/);
  assert.equal(proposal.status, 'pending');
  assert.deepEqual(f.actions, []);
  assert.equal((await f.helper.approveProposal(proposal.id)).status, 'applied');
  assert.match(f.current(), /gamemode=survival/);
  assert.match(f.current(), /difficulty=hard/);
});

test('Equivalent single and batch edits leave a single decision, with a result for every call ID', async () => {
  const f = setup([edit('view-distance', '8', 'one'),
    call('edit_server_properties_batch', { changes: { 'view-distance': 8 }, reason: 'Less work' }, 'two')]);
  const first = await f.ask();
  assert.equal(first.proposals.length, 1);
  const follow = await f.ask();
  assert.equal(follow.proposals?.length ?? 0, 0);
  assert.match(follow.content, /review|waiting/i);
  assert.deepEqual(f.helper.getState().pendingProposals.map(p => p.id), [first.proposals[0].id]);
  const results = f.requests[1].messages.filter(m => m.role === 'tool');
  assert.deepEqual(results.map(m => m.tool_call_id), ['one', 'two']);
  assert.deepEqual(results.map(m => JSON.parse(m.content).proposalId), Array(2).fill(first.proposals[0].id));
  f.helper.rejectProposal(first.proposals[0].id);
  assert.equal((await f.ask()).proposals.length, 1, 'an explicit retry can prepare a new decision');
  f.server.snapshotId = 'b'.repeat(64);
  assert.equal((await f.ask()).proposals.length, 1, 'a different revision is a distinct decision');
});

test('Safe auto-apply only writes one change per turn, even with reversed batch keys', async () => {
  const f = setup([
    call('edit_server_properties_batch', { changes: { 'simulation-distance': 6, 'view-distance': 10 } }, 'a'),
    call('edit_server_properties_batch', { changes: { 'view-distance': '10', 'simulation-distance': 6 } }, 'b'),
  ]);
  f.helper.setAutoApproveSafeFixes(true);
  const reply = await f.ask();
  assert.deepEqual(reply.proposals.map(p => p.status), ['applied']);
  assert.deepEqual(f.actions, ['save', 'write', 'save']);
});

test('Only one active turn; resetting cancels the old generation, not the new one', async () => {
  const f = setup([]);
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const reply = { model: 'test', quota: null, content: 'All clear', toolCalls: [] };
  f.premium.chatAgent = async () => { entered.resolve(); return gate.promise; };
  const pending = f.ask();
  await entered.promise;
  f.premium.chatAgent = async () => reply;
  try {
    await assert.rejects(f.ask(), /already|finish/i);
    f.helper.resetConversation();
    assert.equal((await f.ask()).content, reply.content);
  } finally {
    gate.resolve(reply);
    await pending.catch(() => {});
  }
  await assert.rejects(pending, /changed/i);
  assert.deepEqual(f.helper.getState().messages.map(m => m.role), ['user', 'assistant']);
});

test('Approval in progress cannot be dismissed, raced by another fix or interleaved with a prompt', async () => {
  const f = setup([edit('view-distance', '7', 'one'), edit('simulation-distance', '5', 'two')]);
  const [first, second] = (await f.ask()).proposals;
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const save = f.app.createSnapshot;
  let count = 0;
  f.app.createSnapshot = async () => { if (!count++) { entered.resolve(); await gate.promise; } return save(); };
  const pending = f.helper.approveProposal(first.id);
  await entered.promise;
  const same = f.helper.approveProposal(first.id);
  try {
    assert.throws(() => f.helper.rejectProposal(first.id), /already|applying|progress/i);
    await assert.rejects(f.helper.approveProposal(second.id), /already|finish/i);
    await assert.rejects(f.ask(), /already|finish/i);
    assert.equal(second.status, 'pending');
  } finally {
    gate.resolve();
    await Promise.allSettled([pending, same]);
  }
  assert.equal(await pending, await same);
  assert.deepEqual(f.actions, ['save', 'write', 'save']);
  assert.equal((await f.helper.approveProposal(second.id)).status, 'applied');
});

for (const [name, operation, game = 'rust'] of [
  ['missing wipe mode', call('wipe_rust_map', {})],
  ['invalid map mode', call('wipe_rust_map', { mode: 'partial' })],
  ['invalid wipe seed', call('wipe_rust_map', { mode: 'map', seed: 'old seed' })],
  ['unrecognized enable value', call('toggle_rust_plugin', { pluginName: 'Lights', enabled: 'false' })],
  ['empty Oxide source', call('edit_rust_plugin_config', { pluginName: 'Lights', jsonContent: '' })],
  ['bad Oxide name', call('remove_rust_plugin', { pluginName: '..' })],
  ['unrecognized player action', call('manage_minecraft_player', { action: 'other', playerName: 'Fern' }), 'minecraft'],
  ['multi-line command', call('run_console_command', { command: 'list\nhelp' }), 'minecraft'],
  ['wrong game', call('wipe_rust_map', { mode: 'full' }), 'minecraft'],
]) {
  test(`No approval for ${name}, not even a fallback action`, async () => {
    const f = setup([operation], { game });
    const reply = await f.ask();
    assert.equal(reply.proposals?.length ?? 0, 0, name);
    assert.equal(reply.toolTrace[0].ok, false);
    assert.deepEqual(f.actions, []);
  });
}

test('Editing an arbitrary Oxide JSON file needs review even with safe fixes enabled', async () => {
  const f = setup([call('edit_rust_plugin_config', { pluginName: 'Lights.cs', jsonContent: '{"enabled":true}' })], { game: 'rust' });
  f.helper.setAutoApproveSafeFixes(true);
  const [proposal] = (await f.ask()).proposals;
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.risk, 'moderate');
  assert.equal(proposal.title, 'Edit Oxide config: Lights.json');
});

test('A stopped edit that fails after starting to write does not promise no change', async () => {
  const f = setup([edit('view-distance', '7')], { state: 'running' });
  const write = f.app.writeServerFile;
  f.app.writeServerFile = async (...args) => { await write(...args); throw new Error('Could not finish publishing'); };
  const [proposal] = (await f.ask()).proposals;
  const receipt = await f.helper.approveProposal(proposal.id, { stopAndRestartIfRunning: true });
  assert.match(f.current(), /view-distance=7/);
  assert.equal(receipt.status, 'failed');
  assert.match(receipt.resultMessage, /publishing.*running again/i);
  assert.doesNotMatch(receipt.resultMessage, /nothing was changed/i);
  assert.deepEqual(f.actions, ['stop', 'save', 'write', 'start']);
});

test('Restart failure after a committed change never retries the write or a failed start', async () => {
  const f = setup([edit('view-distance', '7')], { state: 'running' });
  f.app.startServer = async () => { f.actions.push('start'); throw new Error('Java unavailable'); };
  const [proposal] = (await f.ask()).proposals;
  const receipt = await f.helper.approveProposal(proposal.id, { stopAndRestartIfRunning: true });
  assert.equal(receipt.status, 'failed');
  assert.match(receipt.resultMessage, /change was made.*Java unavailable/i);
  await f.helper.approveProposal(proposal.id);
  assert.deepEqual(f.actions, ['stop', 'save', 'write', 'save', 'start']);
});
