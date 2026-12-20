import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PremiumService } from '../dist/src/premium/server.js';

async function setup(t) {
  const root = await mkdtemp(join(process.env.TMPDIR || tmpdir(), 'premium-transfer-'));
  const blobs = new Map();
  let rejectDeletes = false;
  const provider = createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      if (rejectDeletes) { res.statusCode = 503; res.end(); return; }
      blobs.delete(req.url); res.end(); return;
    }
    if (req.method === 'GET') {
      const bytes = blobs.get(req.url);
      if (!bytes) res.statusCode = 404;
      res.end(bytes); return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (Number(req.headers['content-length']) !== bytes.length ||
        req.headers['x-amz-content-sha256'] !== createHash('sha256').update(bytes).digest('hex')) res.statusCode = 400;
    else blobs.set(req.url, bytes);
    res.end();
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const service = new PremiumService({ root, maxSnapshotBytes: 1024 * 1024,
    s3: { endpoint: 'http://127.0.0.1:' + provider.address().port, bucket: 'snapshots', region: 'auto',
      accessKeyId: randomUUID(), secretAccessKey: randomUUID() } });
  t.after(async () => { await service.close(); provider.closeAllConnections(); provider.close(); await rm(root, { recursive: true, force: true, maxRetries: 6 }); });
  const { baseUrl } = await service.start();
  const { token } = service.store.createSession('river');
  service.store.upsertUserSubscription({ username: 'river', status: 'active', selection: { agent: 'none', cloudSync: 'sync_15gb' } });
  const headers = { authorization: 'Bearer ' + token, 'x-seedhost-server-id': 'a'.repeat(32),
    'x-seedhost-snapshot-id': 'b'.repeat(64), 'x-seedhost-encrypted': '1' };
  const call = (method, suffix = '', body) => fetch(baseUrl + '/v1/cloud-sync/snapshots' + suffix, { method, headers, body });
  return { root, blobs, service, call, rejectDeletes() { rejectDeletes = true; } };
}

test('R2 transfers use bounded streaming, preserve the signed length/hash, and clean temporary files', async t => {
  const f = await setup(t);
  f.service.objectStore.putObject = f.service.objectStore.getObject = () => { throw Error('whole-snapshot buffer used'); };
  const input = Buffer.alloc(800000, 35);
  const up = await f.call('POST', '', input);
  assert.equal(up.status, 201);
  const { snapshot } = await up.json();
  const response = await f.call('GET', '/' + snapshot.id + '/download');
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), input);
  assert.equal((await f.call('POST', '', Buffer.alloc(1024 * 1024 + 1))).status, 413);
  assert.equal(f.blobs.size, 1);
  assert.ok(!(await readdir(f.root)).some(name => name.startsWith('incoming-')));
});

test('deleting a duplicate cannot destroy the first copy and a failed R2 deletion remains retryable', async t => {
  const f = await setup(t);
  const upload = async () => (await (await f.call('POST', '', Buffer.from('encrypted backup'))).json()).snapshot;
  const a = await upload(), b = await upload();
  assert.equal((await f.call('DELETE', '/' + b.id)).status, 200);
  assert.equal((await f.call('GET', '/' + a.id + '/download')).status, 200);
  f.rejectDeletes();
  assert.equal((await f.call('DELETE', '/' + a.id)).ok, false);
  assert.equal((await f.call('GET', '/' + a.id + '/download')).status, 200);
});
