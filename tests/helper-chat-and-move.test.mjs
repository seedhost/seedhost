import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';

// The chat API's documented rules: tool results directly follow the message that asked for them, and all are there.
function refusal(messages) {
  if (messages.length > 60) return 'messages must contain 1–60 entries';
  let open = new Set();
  for (const message of messages) {
    if (message.role === 'tool') { if (!open.delete(message.tool_call_id)) return 'tool result without its call'; continue; }
    if (open.size) return 'tool call without its result';
    open = new Set((message.tool_calls ?? []).map((call) => call.id));
  }
  return open.size ? 'tool call without its result' : null;
}
const call = (id, name = 'read_server_summary', args = {}) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const app = (extra = {}) => ({ getState: async () => ({ system: {}, server: { id: 's', name: 'S', state: 'offline', serverDir: 'x', mods: { server: [] }, ...extra } }) });

test('a long Helper chat keeps its instructions and never sends half a check', async () => {
  for (const [perStep, steps] of [[1, 1], [3, 1], [4, 2], [12, 5]]) {
    let n = 0, step = 0;
    const premium = { async chatAgent({ messages }) {
      assert.equal(refusal(messages), null);
      assert.equal(messages[0].role, 'system');
      assert.equal(messages.filter((message) => message.role === 'user').at(-1).content.includes('question'), true, 'the question itself is always sent');
      if (messages.at(-1).role === 'user') step = 0;
      const more = step++ < steps;
      return { model: 'm', quota: {}, content: more ? null : 'answer', toolCalls: more ? Array.from({ length: perStep }, () => call('c' + n++)) : [] };
    } };
    const helper = new AgenticHelper(app(), premium);
    for (let i = 0; i < 25; i++) assert.equal((await helper.sendUserMessage('question ' + i)).reply.content, 'answer');
  }
});

test('a fix that fails after stopping the server starts it again', async () => {
  const did = [], server = app({ state: 'running' });
  Object.assign(server, { stopServer: async () => { did.push('stop'); }, startServer: async () => { did.push('start'); }, createSnapshot: async () => {}, removeMod: async () => { throw new Error('That mod isn’t installed.'); } });
  let asked = false;
  const helper = new AgenticHelper(server, { async chatAgent() { const first = !asked; asked = true; return { model: 'm', content: 'ok', quota: {}, toolCalls: first ? [call('1', 'remove_minecraft_mod', { filename: 'gone.jar', reason: 'x' })] : [] }; } });
  const [proposal] = (await helper.sendUserMessage('fix it')).reply.proposals;
  const result = await helper.approveProposal(proposal.id, { stopAndRestartIfRunning: true });
  assert.deepEqual(did, ['stop', 'start']);
  assert.equal(result.status, 'failed');
  assert.match(result.resultMessage, /isn’t installed.*running again/i);
});

test('after Move data the app reopens as the normal profile, so accounts and groups are there', async () => {
  const main = await readFile(new URL('../dist/apps/desktop/main.js', import.meta.url), 'utf8');
  const start = main.indexOf('async function moveDataLocation()'), body = main.slice(start, main.indexOf('requestSingleInstanceLock', start));
  const AsyncFunction = (async () => {}).constructor;
  for (const isolated of [false, true]) {
    let args;
    const names = { app: { relaunch: (options) => { args = options.args; }, exit() {}, releaseSingleInstanceLock() {} }, backend: { getState: async () => ({ servers: [] }), close: async () => {} }, dialog: { showOpenDialog: async () => ({ filePaths: ['D:/new'] }) },
      window: {}, path: { resolve: (value) => value }, process: { argv: ['exe', ...(isolated ? ['--profile-root=C:/test'] : [])] }, planProfileMove: async () => {}, relocateProfileData: async () => {}, root: 'C:/old', defaultRoot: 'C:/old',
      incomingHandoff: { close() {} }, keepOnline: null, publicAddress: null, helpers: null, tray: null, profileArgument: isolated ? '--profile-root=C:/test' : undefined };
    await new AsyncFunction(...Object.keys(names), `let movingData=false,quitAllowed=false;${body.slice(0, body.lastIndexOf('}') + 1)}\nreturn moveDataLocation();`)(...Object.values(names));
    assert.deepEqual(args, isolated ? ['--profile-root=D:/new'] : [], 'the folder is remembered in the data location file');
  }
});
