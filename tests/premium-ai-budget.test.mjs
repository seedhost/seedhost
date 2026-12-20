import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PremiumService } from '../dist/src/premium/server.js';
import { isDeepSeekPeakUtc } from '../dist/src/premium/deepseek.js';

test('DeepSeek holidays are off-peak even during weekday UTC peak hours', () => {
  for (const day of ['2026-10-01', '2027-01-01', '2027-02-12', '2027-06-09', '2027-09-15']) {
    assert.equal(isDeepSeekPeakUtc(new Date(day + 'T01:00:00Z')), false, day);
    assert.equal(isDeepSeekPeakUtc(new Date(day + 'T09:59:59Z')), false, day);
  }
  assert.equal(isDeepSeekPeakUtc(new Date('2027-02-15T06:00:00Z')), true);
});

async function fixture(t, balance) {
  const root = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'premium-budget-'));
  const calls = [];
  const provider = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    calls.push(JSON.parse(raw));
    await new Promise(resolve => setTimeout(resolve, 120));
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }],
      usage: { prompt_tokens: 100, completion_tokens: 5 } }));
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const service = new PremiumService({ root, deepseek: { apiKey: randomUUID(), baseUrl: `http://127.0.0.1:${provider.address().port}` } });
  const { baseUrl } = await service.start();
  t.after(async () => { await service.close(); provider.closeAllConnections(); provider.close(); await rm(root, { recursive: true, force: true }); });
  const { token } = service.store.createSession('river');
  service.store.upsertUserSubscription({ username: 'river', status: 'active', selection: { agent: 'agent_starter', cloudSync: 'none' } });
  service.store.recordAiUsage('river', { spendMicroUsd: 1_500_000 - balance });
  const ask = content => fetch(baseUrl + '/v1/agent/chat', { method: 'POST',
    headers: { authorization: 'Bearer ' + token }, body: JSON.stringify({ messages: [{ role: 'user', content }], maxTokens: 4096 }) });
  return { ask, calls, service };
}

test('a prompt too expensive for the remaining budget never reaches the provider', async t => {
  const f = await fixture(t, 1200);
  assert.equal((await f.ask('a '.repeat(50000))).status, 429);
  assert.equal(f.calls.length, 0);
});

test('concurrent AI calls cannot spend the same remaining budget, and unused funds are released', async t => {
  const f = await fixture(t, 1200);
  const replies = await Promise.all([f.ask('one'), f.ask('two')]);
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 429]);
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0].max_tokens < 1000, 'reserve prompt cost as well as worst-case output');
  const paid = await replies.find(r => r.ok).json();
  assert.equal(f.service.store.getAiUsage('river').spendMicroUsd, 1_500_000 - 1200 + paid.usage.costMicroUsd);
  assert.equal((await f.ask('three')).status, 200);
});
