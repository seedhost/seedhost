import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PremiumService } from '../dist/src/premium/server.js';
import { calculateDeepSeekCostMicroUsd } from '../dist/src/premium/deepseek.js';
import { currentPeriodYm, PremiumStore } from '../dist/src/premium/store.js';

const standard = 1_500_000;
const usage = { prompt_tokens: 180, prompt_cache_hit_tokens: 100, completion_tokens: 12 };
const ok = { choices: [{ message: { role: 'assistant', content: 'All clear.' } }], usage };
async function setup(t, reply, { timeoutMs = 5000, pro = false } = {}) {
  const root = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'ai-hold-'));
  const requests = [];
  const provider = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    requests.push(JSON.parse(data));
    await reply(res, requests.length);
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const service = new PremiumService({ root, deepseek: { apiKey: randomUUID(), timeoutMs,
    baseUrl: `http://127.0.0.1:${provider.address().port}` } });
  t.after(async () => {
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    await service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const { baseUrl } = await service.start();
  const { store } = service;
  const { token } = store.createSession('river');
  store.linkAccount('a'.repeat(32), 'river');
  store.upsertUserSubscription({ username: 'river', status: 'active', selection: {
    agent: pro ? 'agent_pro' : 'agent_starter', cloudSync: 'none',
  } });
  const headers = { authorization: `Bearer ${token}` };
  const ask = (overrides = {}) => fetch(baseUrl + '/v1/agent/chat', { method: 'POST', headers,
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Check the server' }], maxTokens: 512, ...overrides }) });
  const quota = async () => (await (await fetch(baseUrl + '/v1/subscription', { headers })).json()).aiUsage;
  return { root, ask, quota, store, requests, headers, baseUrl };
}

test('Pending usage is visible but not spent, and settles on the same account following a rename', async t => {
  const ready = Promise.withResolvers(), proceed = Promise.withResolvers();
  const f = await setup(t, async res => { ready.resolve(); await proceed.promise; res.end(JSON.stringify(ok)); });
  const pending = f.ask();
  await ready.promise;
  let before;
  try {
    before = await f.quota();
    f.store.moveAccount({ account: 'a'.repeat(32), from: 'river', to: 'forest' });
  } finally { proceed.resolve(); }
  const response = await pending;
  const after = await f.quota();
  assert.equal(f.store.getAiUsage('river').spendMicroUsd, 0, 'never bill the unlinked username');
  assert.equal(before.spendMicroUsd, 0);
  assert.ok(before.reservedMicroUsd > 0);
  assert.equal(before.availableMicroUsd, standard - before.reservedMicroUsd);
  assert.equal(after.reservedMicroUsd, 0);
  assert.equal(after.messagesUsed, 1);
  assert.ok(after.spendMicroUsd > 0 && after.spendMicroUsd < before.reservedMicroUsd);
  assert.equal(after.availableMicroUsd, standard - after.spendMicroUsd);
  assert.equal(response.status, 409, 'do not deliver a stale reply');
});

for (const pro of [false, true]) {
  test(`Even an unexpected provider overrun cannot debit more than ${pro ? 'Pro' : 'Standard'} or consume another hold`, async t => {
    const f = await setup(t, res => res.end(JSON.stringify({ ...ok,
      usage: { prompt_tokens: 30_000_000, completion_tokens: 200 },
    })), { pro });
    const limit = pro ? 3_000_000 : standard;
    const id = f.store.reserveAiBudget('river', currentPeriodYm(), 500, limit);
    const response = await f.ask();
    assert.ok(response.ok);
    const { quota } = await response.json();
    assert.equal(quota.reservedMicroUsd, 500);
    assert.equal(quota.spendMicroUsd, limit - 500, 'respect the other in-flight request');
    assert.equal(quota.availableMicroUsd, 0);
    assert.equal((await f.ask()).status, 429);
    assert.equal(f.requests.length, 1);
    f.store.settleAiBudget(id, { spendMicroUsd: 25 });
    assert.equal((await f.quota()).spendMicroUsd, limit - 475);
    assert.throws(() => f.store.settleAiBudget(id, { spendMicroUsd: 25 }), /already settled/);
  });
}

test('A pending request leaves enough room for a smaller reply, never for a second full reservation', async t => {
  const f = await setup(t, res => res.end(JSON.stringify(ok)));
  const id = f.store.reserveAiBudget('river', currentPeriodYm(), standard - 620, standard);
  const response = await f.ask();
  assert.equal(response.status, 200);
  assert.ok(f.requests[0].max_tokens >= 64 && f.requests[0].max_tokens < 250);
  const { quota } = await response.json();
  assert.equal(quota.reservedMicroUsd, standard - 620);
  f.store.settleAiBudget(id, {});
  assert.equal((await f.quota()).reservedMicroUsd, 0);
});

for (const fault of ['rejected', 'timeout', 'unavailable', 'missing usage']) {
  test(`DeepSeek ${fault}: never charge an estimate, retain only unconfirmed holds across restart`, async t => {
    const f = await setup(t, res => {
      if (fault === 'timeout') return;
      if (fault === 'rejected') res.statusCode = 400;
      if (fault === 'unavailable') res.statusCode = 503;
      res.end(JSON.stringify({ choices: ok.choices }));
    }, { timeoutMs: fault === 'timeout' ? 350 : 5000 });
    const reply = await f.ask();
    assert.equal(reply.ok, false);
    const failure = await reply.json();
    if (fault === 'rejected') assert.doesNotMatch(failure.error, /pending/i);
    else assert.match(failure.error, /pending/i);
    assert.equal(f.requests.length, 1);
    const { spendMicroUsd, reservedMicroUsd, availableMicroUsd } = await f.quota();
    assert.equal(spendMicroUsd, 0);
    assert.equal(availableMicroUsd, standard - reservedMicroUsd);
    assert.equal(reservedMicroUsd > 0, fault !== 'rejected');
    const reopened = new PremiumStore(f.root);
    await reopened.open();
    try {
      const holds = reopened.pendingAiRequests();
      assert.equal(holds.length, fault === 'rejected' ? 0 : 1);
      if (holds.length) {
        const [hold] = holds;
        assert.equal(hold.amount, reservedMicroUsd);
        assert.equal(hold.period, currentPeriodYm());
        assert.equal(JSON.stringify(holds).includes('Check the server'), false);
        assert.throws(() => reopened.settleAiBudget(hold.id, { spendMicroUsd: -1 }), /invalid/i);
        assert.equal(reopened.pendingAiRequests().length, 1);
        reopened.settleAiBudget(hold.id, { spendMicroUsd: 10 });
        assert.equal(reopened.getAiUsage('river').spendMicroUsd, 10);
        assert.equal(reopened.pendingAiRequests().length, 0);
      }
    } finally { reopened.close(); }
    assert.equal((await f.quota()).reservedMicroUsd, 0);
  });
}

const tools = [{ type: 'function', function: { name: 'read_server_summary', description: 'Inspect', parameters: { type: 'object' } } }];
const read = { id: 'read-1', type: 'function', function: { name: 'read_server_summary', arguments: '{}' } };
for (const [name, calls] of [
  ['null tool', [null]],
  ['truncated arguments', [{ ...read, function: { ...read.function, arguments: '{"amount":' } }]],
  ['unoffered tool', [{ ...read, function: { name: 'other', arguments: '{}' } }]],
  ['duplicate tool id', [read, read]],
  ['empty response', []],
]) {
  test(`A billed but unusable ${name} settles the measured usage, never sends a partial operation`, async t => {
    const f = await setup(t, res => res.end(JSON.stringify({ usage,
      choices: [{ message: { role: 'assistant', content: null, tool_calls: calls } }],
    })));
    const reply = await f.ask({ tools });
    assert.equal(reply.status, 502);
    const body = await reply.json();
    assert.match(body.error, /response|reply/i);
    assert.equal(body.toolCalls, undefined);
    const quota = await f.quota();
    assert.equal(quota.reservedMicroUsd, 0);
    assert.equal(quota.messagesUsed, 0);
    assert.equal(quota.tokensUsed, usage.prompt_tokens + usage.completion_tokens);
    assert.ok(quota.spendMicroUsd > 0 && quota.spendMicroUsd < 100);
  });
}

test('A valid tool response reaches Engineer with a single measured debit', async t => {
  const f = await setup(t, res => res.end(JSON.stringify({ usage,
    choices: [{ message: { role: 'assistant', content: null, tool_calls: [read] } }],
  })));
  const result = await (await f.ask({ tools })).json();
  assert.deepEqual(result.toolCalls, [read]);
  assert.equal(result.quota.spendMicroUsd, result.usage.costMicroUsd);
  assert.equal(result.quota.reservedMicroUsd, 0);
});

test('Exact cache-hit price boundaries never round up an extra micro-dollar', () => {
  const counts = { promptTokens: 555, cachedPromptTokens: 550, completionTokens: 1 };
  assert.equal(calculateDeepSeekCostMicroUsd(counts, new Date('2027-02-15T06:00:00Z')).costMicroUsd, 6);
  assert.equal(calculateDeepSeekCostMicroUsd(counts, new Date('2027-02-14T06:00:00Z')).costMicroUsd, 3);
});

for (const cached of [-1, 181, '100', 0.5]) {
  test(`An invalid cache-hit count (${cached}) cannot be used to settle spend`, async t => {
    const f = await setup(t, res => res.end(JSON.stringify({ ...ok, usage: { ...usage, prompt_cache_hit_tokens: cached } })));
    const response = await f.ask();
    assert.equal(response.ok, false);
    assert.match((await response.json()).error, /usage|reconciliation/i);
    const q = await f.quota();
    assert.equal(q.spendMicroUsd, 0);
    assert.ok(q.reservedMicroUsd > 0);
  });
}

test('A broken tool exchange or invalid schema never reaches the metered model', async t => {
  const f = await setup(t, res => res.end(JSON.stringify(ok)));
  const question = { role: 'user', content: 'Inspect the server' };
  const answer = { role: 'assistant', content: null, tool_calls: [read] };
  const result = { role: 'tool', content: '{}', tool_call_id: read.id };
  for (const request of [
    { tools: [{ type: 'function' }] }, { tools: [{ type: 'function', function: { name: 'bad name' } }] },
    { tools: [tools[0], tools[0]] }, { messages: [{ role: 'other', content: 'not a message' }] },
    { tools, messages: [question, answer] }, { tools, messages: [question, result] },
    { tools, messages: [question, answer, { ...result, tool_call_id: 'wrong' }] },
  ]) assert.equal((await f.ask(request)).status, 400, JSON.stringify(request));
  assert.equal(f.requests.length, 0);
  assert.equal((await f.quota()).reservedMicroUsd, 0);
  assert.equal((await f.ask({ tools, messages: [question, answer, result] })).status, 200);
});

test('Flash multi-step tools use the documented non-thinking protocol, never saved private reasoning', async t => {
  const f = await setup(t, res => res.end(JSON.stringify(ok)));
  const response = await f.ask({ tools });
  assert.ok(response.ok);
  assert.deepEqual(f.requests[0].thinking, { type: 'disabled' });
  assert.equal(f.requests[0].tool_choice, 'auto');
});

for (const reason of ['lapse', 'rename']) {
  test(`No metered call if the plan changes while receiving the prompt: ${reason}`, { timeout: 8000 }, async t => {
    const f = await setup(t, res => res.end(JSON.stringify(ok)));
    const accepted = Promise.withResolvers();
    const original = f.store.resolveSession.bind(f.store);
    t.mock.method(f.store, 'resolveSession', (...args) => { accepted.resolve(); return original(...args); });
    let stream;
    const body = new ReadableStream({ start(controller) { stream = controller; controller.enqueue(Buffer.from('{')); } });
    const pending = fetch(f.baseUrl + '/v1/agent/chat', { method: 'POST', headers: f.headers, body, duplex: 'half' });
    await accepted.promise;
    if (reason === 'lapse') f.store.upsertUserSubscription({ username: 'river', status: 'past_due', selection: { agent: 'agent_starter', cloudSync: 'none' } });
    else f.store.moveAccount({ account: 'a'.repeat(32), from: 'river', to: 'forest' });
    stream.enqueue(Buffer.from('"messages":[{"role":"user","content":"hello"}]}'));
    stream.close();
    const response = await pending;
    assert.equal(f.requests.length, 0);
    assert.equal(response.status, reason === 'lapse' ? 402 : 409);
    assert.equal(f.store.pendingAiRequests().length, 0);
  });
}
