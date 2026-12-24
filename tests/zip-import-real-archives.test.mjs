// Whole-server .zip files as people really make them: Windows tar, a Mac, Explorer with accented names, a readme beside
// the server folder, a Paper server whose jar is called server.jar. Fixture archives only: not Minecraft.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { ServerSetupClient } from '../dist/src/core/server-setup.js';
import { detectServer, extractZip, findServerRoot } from '../dist/src/core/server-zip.js';
import { javaProbeFixture } from './java-probe-fixture.mjs';
import { buildZip, serverLayout, versionJar } from './zip-fixture.mjs';

const temp = async t => { const dir = await mkdtemp(path.join(process.env.TMPDIR, 'sh-zips-')); t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return dir; };
/** Unpack a raw archive and detect the server in it, as an import does. */
async function open(t, bytes) {
  const dir = await temp(t), archive = path.join(dir, 'server.zip'), out = path.join(dir, 'out'); await mkdir(out); await writeFile(archive, bytes);
  await extractZip(archive, out); const root = await findServerRoot(out);
  return { out, root, detect: () => detectServer(root, 'zip') };
}
/** The same archive with names stored the old way: raw bytes, no "this is UTF-8" flag. */
function legacyNames(bytes, from, to) {
  const b = Buffer.from(bytes); assert.equal(from.length, to.length);
  for (let at; (at = b.indexOf(from)) >= 0;) to.copy(b, at);
  for (let i = 0; i + 46 < b.length; i++) {
    if (b.readUInt32LE(i) === 0x04034b50) b.writeUInt16LE(b.readUInt16LE(i + 6) & ~0x0800, i + 6);
    if (b.readUInt32LE(i) === 0x02014b50) b.writeUInt16LE(b.readUInt16LE(i + 8) & ~0x0800, i + 8);
  }
  return b;
}

test('a zip made with Windows tar (names starting with ./) opens', async t => {
  const f = await open(t, buildZip([{ name: './', data: '' }, ...serverLayout('vanilla', './')]));
  assert.equal((await f.detect()).loader, 'vanilla'); assert.ok((await readdir(f.root)).includes('world'));
});

test('accented names from a Mac become the names Windows and server.properties use', async t => {
  const f = await open(t, buildZip([...serverLayout('vanilla'), { name: 'Überleben'.normalize('NFD') + '/level.dat', data: 'x' }]));
  assert.ok((await readdir(f.root)).includes('Überleben'.normalize('NFC')));
});

test('accented names from Explorer are read with the old DOS letters, so the world folder still matches', async t => {
  const zip = buildZip([...serverLayout('vanilla'), { name: '#berleben/level.dat', data: 'x' }, { name: 'plugins/#.yml', data: 'a' }, { name: 'plugins/%.yml', data: 'b' }]);
  const f = await open(t, legacyNames(legacyNames(zip, Buffer.from('#'), Buffer.from([0x9a])), Buffer.from('%'), Buffer.from([0x84])));
  assert.equal(await readFile(path.join(f.root, 'Überleben', 'level.dat'), 'utf8'), 'x');
  assert.deepEqual((await readdir(path.join(f.root, 'plugins'))).sort(), ['Ü.yml', 'ä.yml']);
});

test('the Unicode name an archiver adds beside an old-style one wins, unless it belongs to another name', async t => {
  const raw = Buffer.from('?????.txt'), real = Buffer.from('世界.txt');
  const make = crc => {
    const zip = buildZip([{ name: 'server.properties', data: '' }, { name: raw.toString(), data: 'x' }]);
    const extra = Buffer.concat([Buffer.from([0x75, 0x70, 5 + real.length, 0, 1]), Buffer.alloc(4), real]); extra.writeUInt32LE(crc, 5);
    const legacy = legacyNames(zip, Buffer.from('zz'), Buffer.from('zz')), cd = legacy.lastIndexOf(Buffer.from([0x50, 0x4b, 1, 2])), end = legacy.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
    legacy.writeUInt16LE(extra.length, cd + 30); legacy.writeUInt32LE(legacy.readUInt32LE(end + 12) + extra.length, end + 12);
    return Buffer.concat([legacy.subarray(0, end), extra, legacy.subarray(end)]);
  };
  const f = await open(t, make(crc32(raw) >>> 0)); assert.ok((await readdir(f.out)).includes('世界.txt'));
  await assert.rejects(open(t, make(1)), /isn’t allowed/);
});

test('a server folder next to a readme, or next to other folders, is found', async t => {
  const f = await open(t, buildZip([...serverLayout('fabric', 'MyServer/'), { name: 'README.txt', data: 'hi' }, { name: 'screenshots/a.png', data: 'x' }]));
  assert.equal(path.basename(f.root), 'MyServer'); assert.equal((await f.detect()).loader, 'fabric');
  const two = await open(t, buildZip([...serverLayout('vanilla', 'A/'), ...serverLayout('vanilla', 'B/')]));
  await assert.rejects(two.detect(), /more than one server/i);
});

test('one mostly empty file does not make a real server look like a zip bomb', async t => {
  const f = await open(t, buildZip([...serverLayout('vanilla'), { name: 'world/region/r.1.0.mca', data: Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7919) >> 3 & 255)), method: 0 }, { name: 'plugins/db/data.db', data: Buffer.alloc(3 * 1024 * 1024) }]));
  assert.equal((await f.detect()).loader, 'vanilla');
});

test('Paper, Purpur and Spigot are recognised by what their jar is, whatever it is called', async t => {
  const list = name => ({ name: 'META-INF/versions.list', data: `abc\t1.21.1\t1.21.1/${name}-1.21.1.jar\n` });
  const base = [{ name: 'server.properties', data: '' }, { name: 'plugins/A.jar', data: buildZip([{ name: 'plugin.yml', data: 'name: A\n' }]) }];
  for (const [jar, entries, loader] of [
    ['server.jar', [list('paper'), { name: 'META-INF/patches.list', data: 'x' }], 'paper'], ['my server.jar', [list('purpur'), { name: 'META-INF/patches.list', data: 'x' }], 'purpur'],
    ['server.jar', [{ name: 'patch.properties', data: 'version=1.21.1\n' }], 'paper'], ['start.jar', [list('spigot')], 'paper'], ['custom.jar', [], 'vanilla'],
  ]) {
    const f = await open(t, buildZip([...base, { name: jar, data: versionJar('1.21.1', entries) }])), found = await f.detect();
    assert.deepEqual([found.loader, found.gameVersion, found.args], [loader, '1.21.1', ['-jar', jar, 'nogui']], jar + ' ' + loader);
  }
});

test('a Bedrock server says that it is one', async t => {
  const f = await open(t, buildZip([{ name: 'bedrock_server.exe', data: 'x' }, { name: 'server.properties', data: 'a=b' }, { name: 'worlds/Bedrock level/level.dat', data: 'x' }]));
  await assert.rejects(f.detect(), /Bedrock/);
});

test('names of up to 100 characters work in every language, and a refused file name says what to do', async t => {
  const dir = await temp(t), java = await javaProbeFixture(dir), setup = new ServerSetupClient(); setup.javaForRelease = async () => ({ executable: java, major: 21, version: '21.0.4' });
  const app = new SeedHostApplication(path.join(dir, 'app'), await createIdentity(), { serverSetup: setup, groupHandbackCheckMs: 0 }); t.after(() => app.close()); await app.open();
  const name = 'みんなのサバイバルサーバーへようこそ、楽しく遊びましょう！一緒に冒険', archive = path.join(dir, 'n.zip'); await writeFile(archive, buildZip(serverLayout('paper').map(e => /paper-1/.test(e.name) ? { ...e, name: 'server.jar' } : e)));
  await app.importServerZip(archive, { name, eulaAccepted: true });
  let server = (await app.getState()).server; assert.equal(server.name, name); assert.deepEqual([server.modTarget.loader, server.modTarget.gameVersion], ['paper', '1.21.1']);
  await app.renameServer(server.id, name + '！'); server = (await app.getState()).server; assert.equal(server.name, name + '！');
  await writeFile(archive, buildZip([...serverLayout('vanilla'), { name: 'plugins/x/12:30.txt', data: 'x' }]));
  await assert.rejects(app.importServerZip(archive, { name: 'x', eulaAccepted: true }), /12:30\.txt.*rename or remove/i);
});
