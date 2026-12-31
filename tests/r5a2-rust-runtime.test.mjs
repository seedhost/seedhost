import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs, { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:http';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { writeZip } from '../dist/src/core/zip.js';
import { readRustConfig, rustExecutableName, writeRustConfig } from '../dist/src/core/rust-config.js';
import { installOrUpdateOxide, installOrUpdateRustServer, readOxideMetadata } from '../dist/src/core/rust-steamcmd.js';

const dll = 'RustDedicated_Data/Managed/Oxide.Core.dll';
const other = 'RustDedicated_Data/Managed/PartTwo.dll';
const marker = '.seedhost-oxide.json';
const steam = `import fs from 'node:fs'; import path from 'node:path';
  const base = process.argv[process.argv.indexOf('+force_install_dir') + 1];
  fs.writeFileSync(path.join(base, '${rustExecutableName()}'), 'non-executable fixture');
  const dll = path.join(base, '${dll}');
  fs.mkdirSync(path.dirname(dll), { recursive: true });
  fs.writeFileSync(dll, 'vanilla');`;

async function fixture(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'r5a2-runtime-'));
  const steamCmdExecutable = path.join(root, 'stand-in.mjs');
  const asset = process.platform === 'win32' ? 'Oxide.Rust.zip' : 'Oxide.Rust-linux.zip';
  const archive = path.join(root, 'test.zip');
  let bytes, tag, app;
  const bundle = async (version, files) => {
    tag = version;
    await writeZip(archive, Object.entries(files).map(([name, text]) => ({ name, data: Buffer.from(text) })));
    bytes = await readFile(archive);
  };
  const http = createServer((req, res) => {
    if (req.url === '/oxide/releases/latest') return res.end(JSON.stringify({ tag_name: tag,
      assets: [{ name: asset, browser_download_url: origin + '/files.zip' }] }));
    if (req.url === '/files.zip') return res.end(bytes);
    res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => http.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${http.address().port}`;
  t.after(async () => {
    try { await app?.close(); } finally {
      http.closeAllConnections();
      await new Promise(resolve => http.close(resolve));
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const identity = await createIdentity();
  const testOnly = { steamCmdExecutable, origin, platform: process.platform };
  const reopen = async () => {
    await app?.close();
    app = new SeedHostApplication(path.join(root, 'app'), identity, { rustInstaller: testOnly, groupHandbackCheckMs: 0 });
    await app.open();
    return app;
  };
  await writeFile(steamCmdExecutable, steam);
  await bundle('original', { [dll]: 'original' });
  await reopen();
  const { serverId: id } = await app.createRustServer({ name: 'Island', modFramework: 'oxide', seed: 200, installNow: true });
  const { serverDir } = (await app.getState()).server;
  const file = name => path.join(serverDir, name);
  await app.installRustPlugin(id, { filename: 'Tide', code: '// manual' });
  const save = file('server/seedhost/river.sav');
  await writeFile(save, 'river');
  const intact = async () => {
    assert.equal(await readFile(save, 'utf8'), 'river');
    assert.equal(await readFile(file('oxide/plugins/Tide.cs'), 'utf8'), '// manual');
  };
  assert.ok((await app.getRustInfo(id)).runtimeInstalled);
  return { app, id, reopen, bundle, file, serverDir, testOnly, steamCmdExecutable, intact, steamCmdDir: path.join(root, 'tools') };
}

for (const outcome of ['exit', 'printed failure']) {
  test(`validation ${outcome} after replacing a DLL cannot advertise a working Oxide on reopen`, async t => {
    const f = await fixture(t);
    const failure = outcome === 'exit' ? 'process.exitCode = 12;' : `console.log("ERROR! Failed to install app '258550' (Disk write failure)");`;
    await writeFile(f.steamCmdExecutable, steam + failure);
    const phases = [];
    await assert.rejects(f.app.updateRustServer(f.id, p => phases.push(p.phase)), outcome === 'exit' ? /SteamCMD/ : /Steam couldn’t write the Rust files/);
    assert.ok(!phases.includes('done'));
    assert.equal(await readFile(f.file(dll), 'utf8'), 'vanilla');
    const reopened = await f.reopen();
    const status = await reopened.getRustInfo(f.id);
    assert.equal(status.config.modFramework, 'oxide');
    assert.equal(status.runtimeInstalled, false);
    assert.match(status.runtimeIssue, /repair/i);
    assert.equal(status.oxide, null);
    await f.intact();
    await writeFile(f.steamCmdExecutable, steam);
    await f.bundle('fixed', { [dll]: 'fixed' });
    await reopened.updateRustServer(f.id);
    const ready = await reopened.getRustInfo(f.id);
    assert.ok(ready.runtimeInstalled);
    assert.equal(ready.oxide.version, 'fixed');
    assert.equal(await readFile(f.file(dll), 'utf8'), 'fixed');
    await f.intact();
  });
}

test('pre-cancel leaves a good install intact; failed validation must not clear an existing Vanilla mismatch', async t => {
  const f = await fixture(t);
  await assert.rejects(installOrUpdateRustServer({ ...f, signal: AbortSignal.abort() }), /abort/i);
  assert.equal((await readOxideMetadata(f.serverDir)).version, 'original');
  const old = await readRustConfig(f.serverDir);
  await writeRustConfig(f.serverDir, { ...old, modFramework: 'vanilla' });
  await writeFile(f.steamCmdExecutable, 'process.exitCode = 12;');
  await assert.rejects(f.app.updateRustServer(f.id), /SteamCMD/i);
  assert.equal((await (await f.reopen()).getRustInfo(f.id)).runtimeInstalled, false);
  assert.equal(await readFile(f.file(dll), 'utf8'), 'original');
  await f.intact();
});

for (const name of [dll, other, marker]) {
  test(`an interrupted multi-file update rolls back a visible replace of ${name}`, async t => {
    const f = await fixture(t);
    await f.bundle('attempt', { [dll]: 'changed', [other]: 'part two' });
    const { rename } = fs;
    let fault = false;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (!fault && to === f.file(name)) {
        fault = true;
        throw Object.assign(new Error('fixture lost rename acknowledgement'), { code: 'EIO' });
      }
    };
    syncBuiltinESMExports();
    try { await assert.rejects(installOrUpdateOxide(f), /lost rename acknowledgement/); }
    finally { fs.rename = rename; syncBuiltinESMExports(); }
    assert.ok(fault);
    const status = await (await f.reopen()).getRustInfo(f.id);
    assert.equal(status.oxide.version, 'original');
    assert.equal(await readFile(f.file(dll), 'utf8'), 'original');
    await assert.rejects(readFile(f.file(other)), { code: 'ENOENT' });
    assert.equal((await readdir(f.serverDir)).some(n => n.startsWith('.seedhost-runtime-')), false);
    assert.equal((await installOrUpdateOxide(f)).version, 'attempt');
    assert.equal(await readFile(f.file(other), 'utf8'), 'part two');
    await f.intact();
  });
}

for (const mode of ['vanilla', 'oxide']) {
  test(`restore ${mode} backup onto opposite local binaries: requires repair, not a silent switch`, async t => {
    const f = await fixture(t);
    const otherMode = mode === 'oxide' ? 'vanilla' : 'oxide';
    if (mode === 'vanilla') await f.app.setRustModFramework(f.id, 'vanilla');
    await f.app.createSnapshot();
    const target = (await f.app.getState()).server.snapshotId;
    await f.app.setRustModFramework(f.id, otherMode);
    assert.ok((await f.app.getRustInfo(f.id)).runtimeInstalled);
    const physical = await readFile(f.file(dll), 'utf8');
    await f.app.restoreSnapshot(target);
    const app = await f.reopen();
    const mismatch = await app.getRustInfo(f.id);
    assert.equal(mismatch.config.modFramework, mode);
    assert.equal(mismatch.runtimeInstalled, false);
    assert.match(mismatch.runtimeIssue, /repair/i);
    assert.equal(await readFile(f.file(dll), 'utf8'), physical);
    await f.intact();
    const phases = [];
    await app.updateRustServer(f.id, p => phases.push(p.phase));
    assert.equal(phases.filter(p => p === 'done').length, 1);
    assert.equal(phases.at(-1), 'done');
    const ready = await (await f.reopen()).getRustInfo(f.id);
    assert.ok(ready.runtimeInstalled);
    assert.equal(ready.runtimeIssue, null);
    assert.equal(ready.config.modFramework, mode);
    assert.equal(await readFile(f.file(dll), 'utf8'), mode === 'vanilla' ? 'vanilla' : 'original');
    await f.intact();
  });
}

test('loss of the replacement after archive rename keeps the only known runtime copy for recovery', async t => {
  const f = await fixture(t);
  await f.bundle('next', { [dll]: 'updated DLL' });
  const rename = fs.rename;
  let fired = false, message;
  fs.rename = async (from, to) => {
    await rename(from, to);
    if (to === f.file(dll) && !fired) {
      fired = true;
      await rm(to);
      throw Object.assign(Error('replace interrupted'), { code: 'EIO' });
    }
  };
  syncBuiltinESMExports();
  try { message = await installOrUpdateOxide(f).then(() => 'published', e => e.message); }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  assert.ok(fired);
  const backup = (await readdir(f.serverDir)).find(name => name.startsWith('.seedhost-runtime-'));
  assert.ok(backup && message.includes(backup));
  assert.equal(await readFile(path.join(f.serverDir, backup, dll), 'utf8'), 'original');
  const status = await (await f.reopen()).getRustInfo(f.id);
  assert.equal(status.runtimeInstalled, false);
  assert.match(status.runtimeIssue, /repair/i);
  await f.intact();
});

test('A manual title change during a framework install is not reverted by the late result', async t => {
  const { app, id, reopen, serverDir, bundle, intact } = await fixture(t);
  await app.setRustModFramework(id, 'vanilla');
  await bundle('newer', { [dll]: 'second' });
  const rename = fs.rename;
  let hit = false;
  const hook = t.mock.method(fs, 'rename', async (from, to) => {
    await rename(from, to);
    if (!hit && to === path.join(serverDir, marker)) {
      hit = true;
      const current = await readRustConfig(serverDir);
      await writeRustConfig(serverDir, { ...current, hostname: 'New coast' });
    }
  });
  syncBuiltinESMExports();
  let result;
  try { result = await app.setRustModFramework(id, 'oxide').catch(e => e); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(hit, result?.message);
  const again = await reopen();
  assert.equal((await readRustConfig(serverDir)).hostname, 'New coast');
  if (result instanceof Error) {
    assert.match(result.message, /changed/i);
    await again.setRustModFramework(id, 'oxide');
  }
  const saved = await readRustConfig(serverDir);
  assert.equal(saved.hostname, 'New coast');
  assert.equal(saved.modFramework, 'oxide');
  await intact();
});
