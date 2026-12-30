import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import timers from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { streamDownloadToFile } from '../dist/src/core/download-stream.js';

const url = 'http://127.0.0.1:0/fixture'; // The injected fetch never creates a socket.
async function scratch(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'stream-download-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return { root, file: path.join(root, 'download.part') };
}

for (const canceled of [false, true]) {
  test(`rate-limited artifact honors the requested pause before retry (canceled: ${canceled})`, async t => {
    const { root, file } = await scratch(t);
    const controller = new AbortController(), calls = [];
    const { setTimeout } = timers;
    timers.setTimeout = async (ms, _, { signal }) => {
      calls.push(ms);
      if (canceled) controller.abort(new Error('Stop the download'));
      signal.throwIfAborted();
    };
    syncBuiltinESMExports();
    let requests = 0;
    const fetchFn = async () => {
      calls.push('request');
      if (++requests === 1) return new Response('', { status: 429, headers: { 'Retry-After': '3' } });
      return new Response('test');
    };
    try {
      const task = streamDownloadToFile(url, file, { signal: controller.signal, fetchFn, maxBytes: 4, retries: 1 });
      if (canceled) {
        await assert.rejects(task, /Stop the download/);
        assert.deepEqual(await readdir(root), []);
      } else {
        assert.equal((await task).bytes, 4);
        assert.equal(await readFile(file, 'utf8'), 'test');
      }
      assert.deepEqual(calls, canceled ? ['request', 3000] : ['request', 3000, 'request']);
    } finally { timers.setTimeout = setTimeout; syncBuiltinESMExports(); }
  });
}

for (const when of ['final progress', 'disk flush']) {
  test(`cancel during ${when} still removes staging and cannot be mistaken for success`, async t => {
    const { root, file } = await scratch(t);
    const controller = new AbortController(), abort = () => controller.abort(new Error('Cancelled during staging'));
    const { open } = fs;
    if (when === 'disk flush') fs.open = async (...args) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { await sync(); abort(); };
      return handle;
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(streamDownloadToFile(url, file, {
        fetchFn: async () => new Response('test'), signal: controller.signal, maxBytes: 4, expectedSize: 4, sync: true,
        onProgress: n => { if (n === 4 && when === 'final progress') abort(); },
      }), /Cancelled during staging/);
      assert.deepEqual(await readdir(root), []);
    } finally { fs.open = open; syncBuiltinESMExports(); }
  });
}

test('retry never overwrites or removes a preexisting staging file', async t => {
  const { file } = await scratch(t);
  await writeFile(file, 'mine');
  await assert.rejects(streamDownloadToFile(url, file, { fetchFn: async () => new Response('test'), maxBytes: 4 }), { code: 'EEXIST' });
  assert.equal(await readFile(file, 'utf8'), 'mine');
});
