import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile, readFile, readdir, mkdir } from 'node:fs/promises';
import { selectUpdate, Updater } from '../dist/src/core/updater.js';

for (const platform of ['linux', 'win32']) {
  test(`a ${platform} release cannot select a different package whose version contains the tag`, () => {
    const suffix = platform === 'linux' ? 'linux-x64.tar.gz' : 'win32-x64.zip';
    const candidate = version => ({ name: `SeedHost-${version}-${suffix}`, browser_download_url: 'http://127.0.0.1:0/fixture', size: 12 });
    const choose = versions => selectUpdate([{ tag_name: 'v1.2.3', assets: versions.map(candidate) }], '1.2.2', platform, 'x64');
    assert.equal(choose(['1.2.30', '11.2.3']), null);
    assert.equal(choose(['1.2.30', '1.2.3-renamed']).asset.name, candidate('1.2.3-renamed').name);
    assert.equal(choose(['1.2.3-renamed', '1.2.3']).asset.name, candidate('1.2.3').name);
  });
}

async function fixture(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'update-state-'));
  const release = { bytes: Buffer.from('mock package'), notes: 'original notes', fail: false };
  const server = createServer((req, res) => {
    const name = 'SeedHost-1.2.3-win32-x64.zip';
    const digest = createHash('sha256').update(release.bytes).digest('hex');
    const asset = (name, size) => ({ name, size, browser_download_url: `${apiOrigin}/${name}` });
    if (req.url === '/repos/seedhost/seedhost/releases') return res.end(JSON.stringify([{
      tag_name: 'v1.2.3', body: release.notes, assets: [asset(name, release.bytes.length), asset('SHA256SUMS.txt', digest.length)],
    }]));
    if (req.url === '/SHA256SUMS.txt') return res.end(digest);
    if (req.url === '/' + name) return res.end(release.bytes);
    res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const apiOrigin = `http://127.0.0.1:${server.address().port}`;
  const updater = new Updater({ root, currentVersion: '1.2.2', packaged: false, platform: 'win32', arch: 'x64', apiOrigin });
  // Stage only synthetic markers, never install or execute anything.
  t.mock.method(updater, 'extract', async (archive, dest) => {
    await mkdir(dest);
    if (release.fail) { await writeFile(path.join(dest, 'half'), 'unpacked'); throw new Error('Interrupted extraction'); }
    await writeFile(path.join(dest, 'marker'), await readFile(archive));
    return dest;
  });
  assert.equal((await updater.check()).error, null);
  const first = await updater.download();
  assert.deepEqual(await readFile(path.join(first.staged.payloadRoot, 'marker')), release.bytes);
  return { release, updater, first };
}

test('a background check retires a staged package replaced under the same tag, not a notes edit', async t => {
  const { release, updater, first } = await fixture(t);
  release.notes = 'edited';
  assert.deepEqual((await updater.check()).staged, first.staged);
  release.bytes = Buffer.from('replacement package');
  const checked = await updater.check();
  assert.equal(checked.latest.asset.size, release.bytes.length);
  assert.equal(checked.staged, null);
  const retry = await updater.download();
  assert.deepEqual(await readFile(path.join(retry.staged.payloadRoot, 'marker')), release.bytes);
});

test('a failed re-extraction never leaves a missing package marked ready; retry works', async t => {
  const { release, updater } = await fixture(t);
  release.fail = true;
  await assert.rejects(updater.download(), /Interrupted extraction/);
  assert.equal(updater.status().staged, null);
  release.fail = false;
  const retry = await updater.download();
  assert.deepEqual(await readFile(path.join(retry.staged.payloadRoot, 'marker')), release.bytes);
});

test('an outstanding restart owns its staged files even if a newer check runs before Quit', async t => {
  const { updater, first, release } = await fixture(t);
  // Simulate only the state of a pending restart. No installer is ever invoked.
  updater.installing = { directory: first.staged.directory, startedAt: Date.now(), result: Promise.resolve({}) };
  t.mock.method(updater, 'readBounded', async () => Buffer.from('[]'));
  await updater.check();
  assert.deepEqual(updater.status().staged, first.staged);
  assert.deepEqual(await readFile(path.join(first.staged.payloadRoot, 'marker')), release.bytes);
  await assert.rejects(updater.download(), /restart|already/i);
  updater.installing.startedAt -= 190_000;
  assert.equal((await updater.check()).staged, null);
});

test('a metadata request sent before the restart cannot remove its files on a late reply', async t => {
  const { updater, first, release } = await fixture(t);
  t.mock.method(updater, 'readBounded', async () => {
    updater.installing = { directory: first.staged.directory, startedAt: Date.now(), result: Promise.resolve({}) };
    return Buffer.from('[]');
  });
  await updater.check();
  assert.deepEqual(updater.status().staged, first.staged);
  assert.deepEqual(await readFile(path.join(first.staged.payloadRoot, 'marker')), release.bytes);
});

test('failed unpacking does not leave a downloaded archive behind on every retry', async t => {
  const { release, updater } = await fixture(t);
  const archives = async () => (await readdir(updater.options.root, { recursive: true })).filter(name => /\.zip$|half$/.test(name)).length;
  const kept = await archives();
  release.fail = true;
  for (let i = 0; i < 3; i++) await assert.rejects(updater.download(), /Interrupted extraction/);
  assert.ok(await archives() <= kept, `${await archives()} archives after three failures`);
  release.fail = false;
  assert.ok((await updater.download()).staged);
});
