import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs, { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:http';
import { writeZip } from '../dist/src/core/zip.js';
import { ensureSteamCmd, installOrUpdateOxide, installOrUpdateRustServer, readOxideMetadata,
  readRustRuntimeMetadata, removeOxideToVanilla } from '../dist/src/core/rust-steamcmd.js';

const dll = 'RustDedicated_Data/Managed/Oxide.Core.dll';
const extra = 'RustDedicated_Data/Managed/New.dll';
const marker = '.seedhost-oxide.json';
const script = `import fs from 'node:fs'; import path from 'node:path';
  const root = process.argv[process.argv.indexOf('+force_install_dir') + 1];
  fs.writeFileSync(path.join(root, 'RustDedicated.exe'), 'synthetic text');
`;
async function fixture(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'rust-framework-'));
  const serverDir = path.join(root, 'world'), steamCmdDir = path.join(root, 'stand-in');
  const steamCmdExecutable = path.join(root, 'stand-in.mjs');
  const artifact = path.join(root, 'fixture.zip');
  const state = { bytes: null, requests: [], progress: [] };
  const serve = async files => {
    await writeZip(artifact, Object.entries(files).map(([name, contents]) => ({ name, data: Buffer.from(contents) })));
    state.bytes = await readFile(artifact);
  };
  const server = createServer((req, res) => {
    state.requests.push(req.url);
    if (req.url === '/oxide/releases/latest') return res.end(JSON.stringify({ tag_name: 'next',
      assets: [{ name: 'Oxide.Rust.zip', browser_download_url: origin + '/oxide.zip' }] }));
    if (req.url === '/oxide.zip' || req.url === '/steamcmd.zip') return res.end(state.bytes);
    res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const options = { serverDir, steamCmdDir, testOnly: { origin, platform: 'win32', steamCmdExecutable }, onProgress: p => state.progress.push(p) };
  const file = name => path.join(serverDir, name);
  await mkdir(path.dirname(file(dll)), { recursive: true });
  await mkdir(file('oxide/plugins-disabled'), { recursive: true });
  await writeFile(file('oxide/plugins-disabled/Keep.cs'), '// user');
  await writeFile(file(dll), 'previous');
  await writeFile(file(marker), JSON.stringify({ version: 'previous' }));
  await writeFile(steamCmdExecutable, script);
  await serve({ [dll]: 'next runtime', [extra]: 'new runtime' });
  return { state, serve, options, file, root };
}

for (const failure of ['extract start', 'midway', 'second file', 'marker']) {
  test(`Oxide replacement interrupted at ${failure} leaves a coherent runtime and can retry`, async t => {
    const { options, state, file } = await fixture(t);
    const { rename } = fs;
    const controller = new AbortController();
    const onProgress = p => {
      state.progress.push(p);
      if (failure === 'extract start' && p.phase === 'oxide-extract') controller.abort();
    };
    let injected = false;
    fs.rename = async (from, to, ...rest) => {
      if (!injected && ((failure === 'second file' && to === file(extra)) || (failure === 'marker' && to === file(marker)))) {
        injected = true;
        throw Object.assign(Error('Simulated disk full'), { code: 'ENOSPC' });
      }
      await rename(from, to, ...rest);
      if (failure === 'midway' && to === file(dll)) controller.abort();
    };
    syncBuiltinESMExports();
    try { await assert.rejects(installOrUpdateOxide({ ...options, onProgress, signal: controller.signal }), /disk full|abort|cancel/i); }
    finally { fs.rename = rename; syncBuiltinESMExports(); }
    assert.ok(controller.signal.aborted || injected);
    assert.equal(state.progress.some(p => p.phase === 'done'), false);
    assert.equal(await readFile(file(dll), 'utf8'), 'previous');
    await assert.rejects(readFile(file(extra)), { code: 'ENOENT' });
    assert.equal((await readOxideMetadata(options.serverDir)).version, 'previous');
    assert.equal((await installOrUpdateOxide(options)).version, 'next');
    assert.equal((await readOxideMetadata(options.serverDir)).version, 'next');
    assert.equal(await readFile(file(dll), 'utf8'), 'next runtime');
    assert.equal(await readFile(file('oxide/plugins-disabled/Keep.cs'), 'utf8'), '// user');
    assert.equal(state.progress.filter(p => p.phase === 'done').length, 1);
    assert.deepEqual((await readdir(options.serverDir)).filter(f => f !== marker && f.startsWith('.')), []);
  });
}

for (const [condition, files] of [
  ['no managed DLL', { 'readme.md': 'only notes' }],
  ['empty managed DLL', { [dll]: '' }],
  ['overwrites a user plugin', { [dll]: 'new', 'oxide/plugins-disabled/Keep.cs': '// not mine' }],
  ['overwrites a save', { [dll]: 'new', 'server/demo/active.sav': 'default save' }],
]) {
  test(`reject an invalid Oxide package: ${condition}`, async t => {
    const { options, state, serve, file } = await fixture(t);
    await mkdir(file('server/demo'), { recursive: true });
    await writeFile(file('server/demo/active.sav'), 'my save');
    await serve(files);
    await assert.rejects(installOrUpdateOxide(options), /Oxide|package|archive/i);
    assert.equal(await readFile(file('server/demo/active.sav'), 'utf8'), 'my save');
    assert.equal(await readFile(file('oxide/plugins-disabled/Keep.cs'), 'utf8'), '// user');
    assert.equal(await readFile(file(dll), 'utf8'), 'previous');
    assert.equal(state.progress.some(p => p.phase === 'done'), false);
  });
}

test('a failed Vanilla metadata removal never reports a finished switch; retry clears the marker', async t => {
  const { options, state, file } = await fixture(t);
  const { rm: original } = fs;
  fs.rm = async (name, ...args) => {
    if (name === file(marker)) throw Object.assign(Error('Unable to remove marker'), { code: 'EACCES' });
    return original(name, ...args);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(removeOxideToVanilla(options), /marker|Oxide|Vanilla/i); }
  finally { fs.rm = original; syncBuiltinESMExports(); }
  assert.equal(state.progress.some(p => p.phase === 'done'), false);
  assert.equal((await readOxideMetadata(options.serverDir)).version, 'previous');
  await removeOxideToVanilla(options);
  assert.equal(await readOxideMetadata(options.serverDir), null);
  assert.equal(state.progress.filter(p => p.phase === 'done').length, 1);
  assert.equal(await readFile(file('oxide/plugins-disabled/Keep.cs'), 'utf8'), '// user');
});

test('a zero-byte downloader cache is not usable; empty archive cannot poison the next attempt', async t => {
  const { options, state, serve } = await fixture(t);
  const target = path.join(options.steamCmdDir, 'steamcmd.exe');
  await mkdir(options.steamCmdDir);
  await writeFile(target, '');
  await serve({ 'steamcmd.exe': '' });
  const downloadOnly = { ...options, testOnly: { origin: options.testOnly.origin, platform: 'win32' } };
  await assert.rejects(ensureSteamCmd(downloadOnly), /empty|steamcmd/i);
  await serve({ 'steamcmd.exe': 'test marker only' });
  assert.equal(await ensureSteamCmd(downloadOnly), target);
  assert.equal(await readFile(target, 'utf8'), 'test marker only');
  assert.equal(state.requests.length, 2);
});

test('cancelling Windows downloader extraction never publishes the command', async t => {
  const { options, serve } = await fixture(t);
  const signal = new AbortController();
  await serve({ 'steamcmd.exe': 'test marker only' });
  const request = { ...options, testOnly: { origin: options.testOnly.origin, platform: 'win32' } };
  await assert.rejects(ensureSteamCmd({ ...request, signal: signal.signal, onProgress: p => {
    if (p.phase === 'steamcmd-extract') signal.abort();
  } }), /abort|cancel/i);
  assert.deepEqual(await readdir(options.steamCmdDir), []);
  assert.equal(await readFile(await ensureSteamCmd(request), 'utf8'), 'test marker only');
});

test('a failed job printed across stream chunks cannot publish success from a previous runtime', async t => {
  const { options, state, file } = await fixture(t);
  await writeFile(file('RustDedicated.exe'), 'previous runtime');
  await writeFile(options.testOnly.steamCmdExecutable, `
    process.stdout.write('Update state (0x61) downloading, pro');
    setTimeout(() => process.stdout.write('gress: 35.00 (35 / 100)\\n'), 40);
    setTimeout(() => console.error("Error! App '258550' state is 0x202 after update job."), 60);
  `);
  await assert.rejects(installOrUpdateRustServer(options), /space|disk/i);
  assert.equal(await readRustRuntimeMetadata(options.serverDir), null);
  assert.equal(state.progress.some(p => p.phase === 'done'), false);
  assert.equal(state.progress.some(p => p.percent === 35), true);
  await writeFile(options.testOnly.steamCmdExecutable, script);
  assert.equal((await installOrUpdateRustServer(options)).appId, '258550');
  assert.equal(state.progress.filter(p => p.phase === 'done').length, 1);
});

test('an Oxide archive cannot modify the managed files of a different world via a linked directory', async t => {
  const { options, root, file } = await fixture(t);
  const other = path.join(root, 'B');
  await mkdir(other);
  await writeFile(path.join(other, 'Oxide.Core.dll'), 'belongs to B');
  await rm(path.dirname(file(dll)), { recursive: true });
  await symlink(other, path.dirname(file(dll)), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(installOrUpdateOxide(options), /directory|folder|link/i);
  assert.equal(await readFile(path.join(other, 'Oxide.Core.dll'), 'utf8'), 'belongs to B');
  assert.deepEqual(await readdir(other), ['Oxide.Core.dll']);
});

test('downloader extraction rolls back an early command file on a second-file failure, then actually retries', async t => {
  const { options, state, serve } = await fixture(t);
  await serve({ 'steamcmd.exe': 'test marker', 'companion.txt': 'part two' });
  const request = { ...options, testOnly: { origin: options.testOnly.origin, platform: 'win32' } };
  const { rename } = fs;
  fs.rename = async (from, to, ...args) => {
    if (to === path.join(options.steamCmdDir, 'companion.txt')) throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
    return rename(from, to, ...args);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(ensureSteamCmd(request), /disk full/); }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  assert.deepEqual(await readdir(options.steamCmdDir), []);
  await ensureSteamCmd(request);
  assert.equal(await readFile(path.join(options.steamCmdDir, 'companion.txt'), 'utf8'), 'part two');
  assert.equal(state.requests.length, 2);
});

test('a progress line split over writes still reports the real percentage', async t => {
  const { options, state } = await fixture(t);
  await writeFile(options.testOnly.steamCmdExecutable, script + `
    process.stdout.write('Update state (0x61) downloading, pro');
    setTimeout(() => process.stdout.write('gress: 35.00 (35 / 100)\\n'), 50);
  `);
  await installOrUpdateRustServer(options);
  assert.equal(state.progress.some(p => p.percent === 35), true);
  assert.equal(state.progress.at(-1).phase, 'done');
});

test('a validated runtime does not advertise stale Oxide when re-apply fails, and retry restores the framework', async t => {
  const { SeedHostApplication } = await import('../dist/src/core/application.js');
  const { createIdentity } = await import('../dist/src/core/peer-transport.js');
  const { options, state, serve } = await fixture(t);
  // Simulate validation replacing the modded game files before the separate Oxide download.
  await writeFile(options.testOnly.steamCmdExecutable, script + `
    const runtime = path.join(root, 'RustDedicated_Data/Managed/Oxide.Core.dll');
    fs.mkdirSync(path.dirname(runtime), { recursive: true });
    fs.writeFileSync(runtime, 'vanilla validation');
  `);
  const app = new SeedHostApplication(path.join(options.serverDir, 'profile'), await createIdentity(), {
    rustInstaller: options.testOnly, groupHandbackCheckMs: 0,
  });
  try {
    await app.open();
    const { serverId } = await app.createRustServer({ name: 'Update fixture', installNow: true, modFramework: 'oxide', seed: 654 });
    const { serverDir } = (await app.getState()).server;
    const gameFile = path.join(serverDir, dll);
    assert.equal(await readFile(gameFile, 'utf8'), 'next runtime');
    assert.equal((await app.getRustInfo(serverId)).oxide.version, 'next');
    await app.installRustPlugin(serverId, { filename: 'Lights', code: '// mine' });
    await app.setRustPluginEnabled(serverId, 'Lights', false);
    // A failed HTTP payload, independent of layout validation.
    state.bytes = Buffer.from('invalid ZIP');
    await assert.rejects(app.updateRustServer(serverId, options.onProgress), /ZIP|archive/i);
    assert.equal(await readFile(gameFile, 'utf8'), 'vanilla validation');
    const failed = await app.getRustInfo(serverId);
    assert.equal(failed.config.modFramework, 'oxide', 'desired framework remains selected');
    assert.equal(failed.oxide, null, 'old framework version no longer represents the installed files');
    assert.equal(failed.plugins[0].enabled, false);
    await serve({ [dll]: 'retry runtime' });
    await app.updateRustServer(serverId, options.onProgress);
    assert.equal((await app.getRustInfo(serverId)).oxide.version, 'next');
    assert.equal(await readFile(gameFile, 'utf8'), 'retry runtime');
    assert.equal((await app.getRustInfo(serverId)).plugins[0].enabled, false);
  } finally { await app.close(); }
});

test('an Oxide rollback lock keeps the previous runtime bytes and identifies the recovery folder', async t => {
  const { options, state, file } = await fixture(t);
  const { rename } = fs;
  fs.rename = async (from, to, ...args) => {
    if (to === file(marker) || (to === file(dll) && from.includes('.seedhost-runtime-'))) {
      throw Object.assign(Error('simulated disk error'), { code: 'EIO' });
    }
    return rename(from, to, ...args);
  };
  syncBuiltinESMExports();
  let error;
  try { await installOrUpdateOxide(options); }
  catch (failure) { error = failure; }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  const backup = (await readdir(options.serverDir)).find(name => name.startsWith('.seedhost-runtime-'));
  assert.ok(backup && error?.message.includes(backup));
  assert.equal(await readFile(path.join(options.serverDir, backup, dll), 'utf8'), 'previous');
  await assert.rejects(readFile(file(extra)), { code: 'ENOENT' });
  assert.equal(state.progress.some(p => p.phase === 'done'), false);
  assert.equal((await installOrUpdateOxide(options)).version, 'next');
  assert.equal(await readFile(path.join(options.serverDir, backup, dll), 'utf8'), 'previous');
});
