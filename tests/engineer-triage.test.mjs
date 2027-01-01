import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { TickHealthTracker } from '../dist/src/core/tick-health.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';
import { fixture, inspect } from './engineer-context-fixture.mjs';

const prompt = 'Check for crash and lag symptoms. Do not change anything.';
const requestId = 'b'.repeat(32), serverId = 'a'.repeat(32);
const send = (f, events = []) => f.helper.sendUserMessage(prompt, { requestId, triage: true, emit: e => events.push(e) });
const validate = payload => validateCall('agentHelperSend', payload, 'file:///desktop', 'file:///desktop',
  { senderId: 1, expectedSenderId: 1, isMainFrame: true });

test('Triage requires a request and selected server, forwarding only validated intent to the desktop controller', async () => {
  const req = { requestId, serverId, prompt, triage: true };
  assert.deepEqual(validate(req), req);
  for (const altered of [{ triage: 1 }, { triage: false }, { triage: 'yes' }, { serverId: null }, { requestId: undefined },
    { serverId: undefined }, { report: { hot: true } }, { autoApprove: true }, { tools: [] }, { owner: 'other' }]) {
    assert.throws(() => validate({ ...req, ...altered }));
  }
  assert.throws(() => validate({ serverId, prompt, triage: true }));
  assert.throws(() => validate({ requestId, prompt, triage: true }));
  const main = await readFile('dist/apps/desktop/main.js', 'utf8');
  const block = main.split("case 'agentHelperSend':")[1].split("case 'agentHelperApprove':")[0];
  const dispatch = new Function('agentHelper', 'pushToRenderer', 'p', block);
  const [text, stream, selected] = dispatch({ sendUserMessage: (...args) => args }, () => {}, req);
  assert.equal(text, prompt); assert.equal(selected, serverId); assert.equal(stream.triage, true); assert.equal(stream.requestId, requestId);
});

test('One explicit triage uses one measured summary, one billable turn and no schema, log dump, prior chat or mutation', async t => {
  const f = await fixture(t);
  await f.ask('Our old chat is unrelated');
  f.requests.length = 0;
  f.helper.setAutoApproveSafeFixes(true);
  f.server.state = 'running'; f.server.kind = { loader: 'paper', gameVersion: '1.21.4' };
  const tracker = new TickHealthTracker(); tracker.ingestLine('TPS: 11.3 MSPT: 88.5');
  f.server.tickHealth = tracker.snapshot(true);
  f.logs.push('[WARN] java.lang.OutOfMemoryError: Java heap space PRIVATE-LINE');
  await f.put('server.properties', 'view-distance=24\nlevel-seed=PRIVATE-SEED\n');
  const events = [];
  const { reply } = await send(f, events);
  assert.equal(f.requests.length, 1); const [req] = f.requests;
  assert.equal(req.countTurn, true); assert.equal(req.tools?.length ?? 0, 0);
  assert.equal(req.messages.length, 2); assert.match(req.messages[0].content, /read.only/i);
  assert.match(req.messages[1].content, /"tps1m":11.3/); assert.match(req.messages[1].content, /"category":"oom"/);
  assert.doesNotMatch(JSON.stringify(req), /unrelated|PRIVATE-|level-seed|engineer-context-|River/);
  assert.match(JSON.stringify(reply.triage), /11\.3 TPS/); assert.match(JSON.stringify(reply.triage), /memory/i);
  assert.equal(reply.proposals, undefined);
  assert.ok(events.some(e => e.phase === 'checking') && events.some(e => e.phase === 'checked'));
  assert.equal(events.at(-1).phase, 'thinking');
  assert.ok(events.every(e => e.requestId === requestId)); assert.doesNotMatch(JSON.stringify(events), /PRIVATE-|River|\.yml|11\.3/);
  assert.equal(f.helper.getState().autoApproveSafeFixes, true, 'read-only is per question');
});

test('Triage can use the latest ordinary crash report after a restart, without disclosing its raw contents', async t => {
  const f = await fixture(t);
  await f.put('crash-reports/crash-01-server.txt', 'Description: Ticking entity\nPrivate note: LOCAL-CRASH\n');
  const { reply } = await send(f);
  assert.match(f.requests[0].messages[1].content, /world-corrupt/);
  assert.match(JSON.stringify(reply.triage), /world|entity/i);
  assert.doesNotMatch(JSON.stringify([f.requests, reply]), /LOCAL-CRASH|crash-01-server/);
});

test('A Rust triage reports actual Oxide, game runtime and command-channel state, not JVM assumptions', async t => {
  const f = await fixture(t);
  f.server.game = 'rust'; f.server.state = 'running';
  f.server.rust = { config: { modFramework: 'oxide', tickrate: 25 }, oxide: null, pluginCount: 3,
    runtimeInstalled: true, rconConnected: false };
  const { reply } = await send(f);
  assert.match(JSON.stringify(reply.triage), /Oxide/); assert.match(JSON.stringify(reply.triage), /disconnected/i);
  assert.doesNotMatch(JSON.stringify(reply.triage), /heap|TPS|java/i);
  assert.match(f.requests[0].messages[1].content, /"tickrate":25/);
});

test('An unexpected model tool call cannot trigger even an auto-approved change on a triage turn', async t => {
  const f = await fixture(t, [inspect('create_backup_snapshot', { reason: 'Do it' })]);
  f.helper.setAutoApproveSafeFixes(true);
  let edits = 0; f.app.createSnapshot = async () => { ++edits; };
  await assert.rejects(send(f), /read.only|unexpected/i);
  assert.equal(edits, 0); assert.equal(f.requests.length, 1); assert.deepEqual(f.helper.getState().messages, []);
});

for (const fault of ['not local', 'unknown', 'other owner', 'changed revision', 'account', 'world', 'moved during reply']) {
  test(`Triage stops on ${fault} and never reports the previous world as healthy`, async t => {
    const f = await fixture(t);
    if (fault === 'not local') f.server.ownership.state = 'transferred';
    if (fault === 'unknown') f.server.ownership = null;
    if (fault === 'other owner') f.server.ownership.owner = 'elsewhere';
    const read = f.app.readServerFile;
    f.app.readServerFile = async (...args) => {
      if (fault === 'changed revision') f.server.snapshotId = 'd'.repeat(64);
      if (fault === 'account') f.premium.accountGeneration++;
      if (fault === 'world') f.server.id = 'f'.repeat(32);
      return read(...args);
    };
    const original = f.premium.chatAgent;
    f.premium.chatAgent = req => {
      if (fault === 'moved during reply') f.server.ownership.owner = 'new-host';
      return original(req);
    };
    await assert.rejects(send(f), /changed|hosting PC|ownership|locally|world/i);
    assert.equal(f.requests.length, fault === 'moved during reply' ? 1 : 0);
    assert.deepEqual(f.helper.getState().messages, []);
  });
}
