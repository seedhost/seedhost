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
