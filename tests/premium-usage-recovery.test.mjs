import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { PremiumStore } from '../dist/src/premium/store.js';

const exec = promisify(execFile);
async function fixture(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), 'ai-recover-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const store = new PremiumStore(root);
  await store.open();
  try {
    store.recordAiUsage('ridge', { spendMicroUsd: 340 }, '2026-09');
    const id = store.reserveAiBudget('ridge', '2026-09', 2000, 1_500_000);
    const cli = (...args) => exec(process.execPath, ['dist/src/premium/cli.js', '--root', root, ...args], {
      timeout: 10_000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: process.env.TMPDIR },
    });
    return { root, store, id, cli };
  } finally { store.close(); }
}

test('Offline Engineer reconciliation is explicit, private and idempotent', async t => {
  const { store, id, cli } = await fixture(t);
  const list = async () => JSON.parse((await cli('--list-ai-holds')).stdout);
  const holds = await list();
  assert.equal(holds.length, 1);
  assert.equal(holds[0].id, id);
  assert.equal(holds[0].period, '2026-09');
  assert.equal(holds[0].amount, 2000);
  assert.deepEqual(Object.keys(holds[0]).sort(), ['amount', 'createdAt', 'id', 'period']);
  const settle = ['--settle-ai-hold', id, '--confirmed-micro-usd'];
  await assert.rejects(cli(...settle, '25'), /service-stopped/);
  for (const value of ['-1', '1.5', '2001', '1e2', '']) {
    await assert.rejects(cli('--service-stopped', ...settle, value), /amount|micro-usd|argument/i);
  }
  assert.deepEqual(await list(), holds);
  await cli('--service-stopped', ...settle, '25');
  await assert.rejects(cli('--service-stopped', ...settle, '25'), /unknown|already settled/i);
  assert.deepEqual(await list(), []);
  await store.open();
  try {
    const usage = store.getAiUsage('ridge', '2026-09');
    assert.equal(usage.spendMicroUsd, 365);
    assert.equal(usage.reservedMicroUsd, 0);
  } finally { store.close(); }
});

test('An upgrade preserves pre-receipt holds as a single reconcilable balance per month', async t => {
  const { root, store, cli } = await fixture(t);
  const previous = new DatabaseSync(path.join(root, 'premium.sqlite'));
  try { previous.exec('DROP TABLE ai_holds'); } finally { previous.close(); }
  const list = async () => JSON.parse((await cli('--list-ai-holds')).stdout);
  const holds = await list();
  assert.equal(holds.length, 1);
  assert.equal(holds[0].amount, 2000);
  assert.equal(holds[0].period, '2026-09');
  assert.deepEqual(await list(), holds, 're-open cannot duplicate a hold');
  await cli('--service-stopped', '--settle-ai-hold', holds[0].id, '--confirmed-micro-usd', '0');
  await store.open();
  try {
    assert.equal(store.getAiUsage('ridge', '2026-09').spendMicroUsd, 340);
    assert.equal(store.getAiUsage('ridge', '2026-09').reservedMicroUsd, 0);
    assert.deepEqual(store.pendingAiRequests(), []);
  } finally { store.close(); }
});
