import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import files from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { extractZip } from '../dist/src/core/server-zip.js';
import { buildZip } from './zip-fixture.mjs';

async function sample(t, entries) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'archive-stream-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const archive = path.join(root, 'server.zip'), dest = path.join(root, 'out');
  await fs.mkdir(dest);
  await fs.writeFile(archive, buildZip(entries));
  return { archive, dest };
}

test('many ZIP entries do not keep a stream listener per file on the shared archive', async t => {
  const entries = Array.from({ length: 80 }, (_, i) => ({
    name: `world/chunk-${i}`, method: i % 2 ? 8 : 0, data: `file-${i}`,
  }));
  const { archive, dest } = await sample(t, entries);
  const original = fs.open;
  let handle, peak = 0, observed = 0;
  try {
    fs.open = async (filename, ...args) => {
      const opened = await original(filename, ...args);
      if (filename === archive) handle = opened;
      return opened;
    };
    syncBuiltinESMExports();
    await extractZip(archive, dest, { onProgress(p) {
      if (handle) peak = Math.max(peak, handle.listenerCount('close'));
      observed = p.doneFiles;
    } });
  } finally {
    fs.open = original;
    syncBuiltinESMExports();
  }
  assert.equal(observed, entries.length);
  assert.equal(handle?.fd, -1, 'release the verified archive descriptor');
  assert.ok(peak <= 2, `retained ${peak} close listeners across ${entries.length} files`);
  for (const { name, data } of entries) assert.equal(await fs.readFile(path.join(dest, name), 'utf8'), data);
});

for (const method of [0, 8]) {
  test(`ZIP method ${method}: a partial final block, empty file and following entry stay separate`, async t => {
    const entries = [
      { name: 'region/r.1.1.mca', method, data: randomBytes(2 * 1024 * 1024 + 37) },
      { name: 'zero', method, data: Buffer.alloc(0) },
      { name: 'world/level.dat', method, data: Buffer.from('latest save') },
    ];
    const { archive, dest } = await sample(t, entries);
    const result = await extractZip(archive, dest);
    assert.deepEqual(result, { files: entries.length, bytes: entries.reduce((n, e) => n + e.data.length, 0) });
    for (const { name, data } of entries) assert.deepEqual(await fs.readFile(path.join(dest, name)), data);
  });
}

test('failure near the end of an archive removes partial output and allows an immediate retry', async t => {
  const entries = Array.from({ length: 40 }, (_, i) => ({ name: `save-${i}`, data: `original-${i}`, method: 0 }));
  const { archive, dest } = await sample(t, entries);
  const changed = buildZip(entries);
  const offset = changed.indexOf('original-39');
  assert.ok(offset > 0);
  changed[offset] ^= 1;
  await fs.writeFile(archive, changed);
  await assert.rejects(extractZip(archive, dest), /checksum/i);
  assert.deepEqual(await fs.readdir(dest), []);
  await fs.writeFile(archive, buildZip(entries));
  assert.equal((await extractZip(archive, dest)).files, entries.length);
  assert.equal(await fs.readFile(path.join(dest, 'save-39'), 'utf8'), 'original-39');
});

for (const method of [0, 8]) {
  for (const code of ['ENOSPC', 'EACCES']) {
    test(`ZIP method ${method}: explain a destination ${code}, do not blame a healthy archive`, async t => {
      const bytes = randomBytes(180 * 1024);
      const { archive, dest } = await sample(t, [
        { name: 'world/level.dat', data: 'before' },
        { name: 'world/r.0.0.mca', method, data: bytes },
      ]);
      const make = files.createWriteStream;
      let interrupted = 0;
      try {
        files.createWriteStream = (filename, options) => {
          if (filename !== path.join(dest, 'world/r.0.0.mca')) return make(filename, options);
          interrupted++;
          return make(filename, { ...options, fs: {
            open(_path, _flags, _mode, callback) {
              process.nextTick(callback, Object.assign(new Error('simulated destination failure'), { code }));
            },
            write: files.write, close: files.close,
          } });
        };
        syncBuiltinESMExports();
        const error = await extractZip(archive, dest).then(() => null, error => error);
        assert.equal(interrupted, 1);
        assert.ok(error instanceof Error);
        assert.deepEqual(await fs.readdir(dest), []);
        assert.doesNotMatch(error.message, /damaged|zip the folder again|decompressed/i);
        assert.match(error.message, code === 'ENOSPC' ? /space|drive.*full/i : /permission|write|locked/i);
        assert.equal(error.cause?.code, code);
      } finally {
        files.createWriteStream = make;
        syncBuiltinESMExports();
      }
      await extractZip(archive, dest);
      assert.deepEqual(await fs.readFile(path.join(dest, 'world/r.0.0.mca')), bytes);
    });
  }
}

test('a genuinely broken compressed entry is still reported as damaged, not a write failure', async t => {
  const entries = [{ name: 'level.dat', data: 'progress', method: 8 }];
  const { archive, dest } = await sample(t, entries);
  const bytes = buildZip(entries);
  bytes[30 + bytes.readUInt16LE(26) + bytes.readUInt16LE(28)] = 0xff;
  await fs.writeFile(archive, bytes);
  await assert.rejects(extractZip(archive, dest), /damaged|could not be decompressed/i);
  assert.deepEqual(await fs.readdir(dest), []);
});
