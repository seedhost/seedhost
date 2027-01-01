import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_TOOL_SPECS } from '../dist/src/core/agentic-helper.js';
import { validAgentExchange, reserveDeepSeekRequest } from '../dist/src/premium/deepseek.js';
import { fixture, inspect, config } from './engineer-context-fixture.mjs';

const bytes = x => Buffer.byteLength(JSON.stringify(x));
const size = input => bytes({ messages: input.messages, tools: input.tools });
const costBound = input => reserveDeepSeekRequest(1_500_000, 1536, input.messages, input.tools).amount;
const inventory = request => request.tools.map(t => t.function.name);
function provider(f, turn) {
  f.premium.chatAgent = async req => {
    f.requests.push(structuredClone(req));
    assert.ok(req.messages.length <= 60 && validAgentExchange(req.messages, req.tools));
    return { content: 'Done.', model: 'test', quota: null, toolCalls: [], ...turn(f.requests.length, req) };
  };
}

test('One question shares identical local checks while retaining all tool ids; the next gets fresh evidence', async t => {
  const f = await fixture(t);
  const cfg = 'config/paper-global.yml';
  await f.put(cfg, 'version: 31\n' + 'option: enabled\n'.repeat(390));
  const reader = f.app.readServerFile;
  let reads = 0;
  f.app.readServerFile = async (...args) => { if (args[1] === cfg) ++reads; return reader(...args); };
  provider(f, n => n === 1 || n === 3 ? { toolCalls: ['a', 'b', 'c'].map(id => ({ id, ...config(cfg) })) } : {});
  await f.ask('Read Paper settings');
  assert.equal(reads, 1);
  const second = f.requests[1].messages.filter(m => m.role === 'tool');
  assert.deepEqual(second.map(m => m.tool_call_id), ['a', 'b', 'c']);
  assert.match(second[0].content, /version: 31/);
  assert.deepEqual(JSON.parse(second[1].content), { sameResultAs: 'a' });
  assert.ok(bytes(second) < 8000, 'do not bill for three copies');
  await f.put(cfg, 'version: 43');
  const { tools } = await f.ask('Read them again');
  assert.equal(reads, 2);
  assert.match(tools[0], /version: 43/); assert.doesNotMatch(JSON.stringify(f.requests.at(-1)), /version: 31/);
});

test('Failed reads are not cached or merged with a different requested config', async t => {
  const f = await fixture(t, [config('bukkit.yml'), config('bukkit.yml'), config('spigot.yml')]);
  await f.put('bukkit.yml', 'range: 6'); await f.put('spigot.yml', 'range: 12');
  const reader = f.app.readServerFile;
  let reads = 0;
  f.app.readServerFile = async (...args) => {
    if (args[1] === 'bukkit.yml' && ++reads === 1) throw new Error('temporarily unreadable');
    return reader(...args);
  };
  const { tools } = await f.ask();
  assert.equal(reads, 2); assert.match(tools[0], /error/); assert.match(tools[1], /range: 6/); assert.match(tools[2], /range: 12/);
});

test('The prefix is stable, schemas fit the game and follow-ups include decisions instead of old evidence', async t => {
  const f = await fixture(t);
  await f.put('server.properties', 'motd=Moss\n');
  f.logs.push('EARLIER_TRACE ' + 'm'.repeat(8500));
  provider(f, n => n === 1 ? { toolCalls: [{ id: 'trace', ...inspect('read_latest_logs') }] } : n === 2 ?
    { content: 'Try a new name.', toolCalls: [{ id: 'suggest', ...inspect('edit_server_property', { key: 'motd', value: 'Fern' }) }] } : {});
  const { reply } = await f.ask('Review the name');
  f.helper.rejectProposal(reply.proposals[0].id);
  f.server.state = 'running';
  await f.ask('What did I decide?');
  const [a, b, c] = f.requests;
  assert.ok(inventory(a).includes('edit_server_property'));
  assert.equal(inventory(a).some(n => /rust/.test(n)), false);
  assert.deepEqual(a.tools, b.tools); assert.deepEqual(b.tools, c.tools);
  assert.deepEqual(a.messages[0], c.messages[0]); assert.deepEqual(a.messages, b.messages.slice(0, a.messages.length));
  assert.ok(c.messages.every(m => m.role !== 'tool' && !m.tool_calls));
  assert.deepEqual(c.messages.map(m => m.role), ['system', 'user', 'assistant', 'user']);
  assert.match(c.messages[2].content, /Try a new name\.[\s\S]*rejected/i);
  assert.match(c.messages.at(-1).content, /state=running[\s\S]*What did I decide/);
  assert.doesNotMatch(JSON.stringify(c.messages), /EARLIER_TRACE|awaiting_user_approval|state=offline/);
  assert.equal(f.helper.getState().messages.length, 4, 'full on-screen history remains available');
});

test('Rust requests skip Minecraft tool schemas, not Oxide, server checks or common safeguards', async t => {
  const f = await fixture(t); f.server.game = 'rust';
  await f.ask('Check my Rust server');
  const names = inventory(f.requests[0]);
  assert.ok(names.includes('edit_rust_plugin_config')); assert.ok(names.includes('inspect_server_health'));
  assert.ok(names.includes('create_backup_snapshot')); assert.ok(names.includes('restart_server'));
  assert.ok(!names.some(n => /modrinth|minecraft|edit_server_propert|inspect_memory|check_mod_updates|update_all_mods/.test(n)));
});

test('A log-heavy session retains conversation, not raw diagnostics, and materially reduces the next request bound', async t => {
  const f = await fixture(t);
  const firstExchanges = [];
  provider(f, (n, req) => {
    const key = Math.ceil(n / 2);
    if (n % 2) return { content: null, toolCalls: [{ id: `log-${key}`, ...inspect('read_latest_logs') }] };
    const answer = 'Summary ' + key;
    firstExchanges.push(...req.messages.slice(-3), { role: 'assistant', content: answer });
    return { content: answer };
  });
  for (let i = 1; i <= 12; i++) {
    f.logs.splice(0, f.logs.length, `CONSOLE_${i} ` + 'log line '.repeat(1150));
    await f.ask(`Question ${i}`);
  }
  const next = f.requests.at(-2);
  const expanded = { messages: [next.messages[0], ...firstExchanges.slice(0, -4), next.messages.at(-1)], tools: AGENT_TOOL_SPECS };
  assert.ok(validAgentExchange(expanded.messages, expanded.tools));
  const report = { expanded: size(expanded), compact: size(next), maxReservedBefore: costBound(expanded), maxReservedAfter: costBound(next) };
  t.diagnostic(JSON.stringify(report));
  assert.ok(size(next) < size(expanded) / 4); assert.ok(costBound(next) < costBound(expanded) / 3);
  assert.doesNotMatch(JSON.stringify(next), /CONSOLE_|Question 1"/);
  assert.match(JSON.stringify(next.messages), /Question 11[\s\S]*Summary 11/);
  assert.equal(f.helper.getState().messages.length, 24);
});

test('Even a dense multi-step inspection fits byte and pairing limits while preserving the question and latest evidence', async t => {
  const f = await fixture(t);
  f.logs.push(...Array.from({ length: 220 }, (_, i) => `sample-${i} ` + '雪'.repeat(160)));
  provider(f, n => n <= 5 ? { content: null, toolCalls: Array.from({ length: 12 }, (_, i) =>
    ({ id: `id-${n}-${i}`, ...inspect('read_latest_logs', { lines: n * 23 + i }) })) } : {});
  const { reply } = await f.ask('Find recent symptoms');
  assert.equal(reply.content, 'Done.');
  assert.equal(f.requests.length, 6);
  for (const req of f.requests) {
    assert.ok(bytes(req.messages) <= 48 * 1024, `message budget: ${bytes(req.messages)}`);
    assert.match(req.messages.find(m => m.role === 'user').content, /Find recent symptoms/);
    assert.ok(validAgentExchange(req.messages, req.tools));
    if (req.messages.at(-1).role === 'tool') assert.match(JSON.stringify(req.messages), /sample-219/);
  }
});

test('Only the last pending decision on this revision retains acknowledgements; dropped and resolved drafts cannot replay', async t => {
  const f = await fixture(t);
  await f.put('server.properties', 'view-distance=10\n');
  provider(f, n => n <= 2 ? { toolCalls: ['first', 'repeat'].map(id => ({ id, ...inspect('edit_server_property', { key: 'view-distance', value: '6' }) })) } : {});
  const { reply } = await f.ask('Lower view distance');
  const id = reply.proposals[0].id;
  const { tools } = await f.ask('Is this one pending?');
  assert.deepEqual(tools.map(s => JSON.parse(s).proposalId), [id, id]);
  assert.match(tools[0], /awaiting_user_approval/);
  f.server.snapshotId = 'c'.repeat(64);
  await f.ask('Look at my current revision');
  assert.ok(f.requests.at(-1).messages.every(m => m.role !== 'tool' && !m.tool_calls));
  f.helper.rejectProposal(id);
  await f.ask('What was my decision?');
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)), /awaiting_user_approval/);
  assert.match(JSON.stringify(f.requests.at(-1)), /rejected/);
});
