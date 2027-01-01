import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PremiumClient } from '../dist/src/core/premium-client.js';

const id = 'c'.repeat(32);
const body = Buffer.from('archive fixture');
const digest = createHash('sha256').update(body).digest('hex');
async function download(t, mode) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'download-integrity-'));
  const target = path.join(root, 'copy.shsync');
  const service = createServer((req, res) => {
    req.resume();
    if (req.url === '/v1/auth/session') return res.end(JSON.stringify({ token: 'local', subscription: { username: 'ridge' } }));
    const headers = { 'content-length': body.length, 'x-seedhost-sha256': digest, 'x-seedhost-encrypted': '1', 'x-seedhost-game': 'minecraft' };
    if (mode.startsWith('missing ')) delete headers[mode.slice(8)];
    if (mode === 'chunked') { delete headers['content-length']; headers['transfer-encoding'] = 'chunked'; }
    if (mode === 'other game') headers['x-seedhost-game'] = 'other';
    if (mode === 'bad encryption flag') headers['x-seedhost-encrypted'] = 'unknown';
    if (mode === 'wrong digest') headers['x-seedhost-sha256'] = 'e'.repeat(64);
    res.writeHead(200, headers);
    if (mode === 'interrupted') {
      res.write(body.subarray(0, 4));
      setTimeout(() => res.destroy(), 100);
    } else res.end(body);
  });
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    service.closeAllConnections(); await new Promise(resolve => service.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const client = new PremiumClient(root, { baseUrl: `http://127.0.0.1:${service.address().port}`, directoryUser: async () => 'ridge' });
  await client.beginDirectoryLogin('ridge');
  await client.signInWithTicket('fixture', 'ridge');
  return { client, root, target, run: () => client.downloadCloudSnapshot(id, target) };
}

for (const fault of ['missing x-seedhost-sha256', 'missing x-seedhost-game', 'missing x-seedhost-encrypted',
  'other game', 'bad encryption flag', 'wrong digest', 'interrupted']) {
  test(`Reject a download with ${fault}, leaving no unverified destination`, async t => {
    const f = await download(t, fault);
    await assert.rejects(f.run());
    await assert.rejects(fs.stat(f.target), { code: 'ENOENT' });
  });
}

test('A verified download is readable and a second request cannot overwrite or remove it', async t => {
  const f = await download(t, 'valid');
  assert.deepEqual(await f.run(), { sha256: digest, encrypted: true, game: 'minecraft' });
  assert.deepEqual(await fs.readFile(f.target), body);
  await assert.rejects(f.run());
  assert.deepEqual(await fs.readFile(f.target), body);
});

test('Chunked delivery still requires the stored digest and accepts a complete backup', async t => {
  const f = await download(t, 'chunked');
  assert.equal((await f.run()).sha256, digest);
  assert.deepEqual(await fs.readFile(f.target), body);
});

test('Successful network delivery cannot hide a damaged disk write', async t => {
  const f = await download(t, 'valid');
  const open = fs.open;
  let hit = false;
  fs.open = async (file, flags, ...args) => {
    const handle = await open(file, flags, ...args);
    if (file === f.target && flags.startsWith('wx')) {
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async data => { hit = true; await write(Buffer.alloc(data.length, 0)); };
    }
    return handle;
  };
  syncBuiltinESMExports();
  try { await assert.rejects(f.run(), /verif|damaged|incomplete/i); }
  finally { fs.open = open; syncBuiltinESMExports(); }
  assert.equal(hit, true);
  await assert.rejects(fs.stat(f.target), { code: 'ENOENT' });
});
