import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { installOrUpdateRustServer, readRustRuntimeMetadata } from '../dist/src/core/rust-steamcmd.js';

// Only the script below runs. Its output is a text marker, never executed.
const shim = `
  import fs from 'node:fs';
  import path from 'node:path';
  const to = process.argv[process.argv.indexOf('+force_install_dir') + 1];
  const runs = path.join(to, 'runs');
  fs.appendFileSync(runs, 'x');
  const first = fs.readFileSync(runs, 'utf8') === 'x';
`;
const success = `fs.writeFileSync(path.join(to, 'RustDedicated.exe'), 'stand-in');`;
async function fixture(t, script) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'rust-install-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const serverDir = path.join(root, 'managed'), steamCmdDir = path.join(root, 'steam');
  const steamCmdExecutable = path.join(root, 'installer.mjs');
  await mkdir(serverDir);
  await writeFile(steamCmdExecutable, shim + script);
  const options = { serverDir, steamCmdDir, testOnly: { platform: 'win32', steamCmdExecutable } };
  return { options, serverDir, runs: () => readFile(path.join(serverDir, 'runs'), 'utf8').catch(() => '') };
}

for (const phase of ['before install', 'self-update retry']) {
  test(`Rust installation cancelled: ${phase} starts no further downloads and can be retried`, async t => {
    const retry = phase === 'self-update retry';
    const { options, serverDir, runs } = await fixture(t, (retry ? 'if (first) process.exit(7);' : '') + success);
    const controller = new AbortController(), events = [];
    if (!retry) controller.abort();
    const onProgress = p => {
      events.push(p.phase);
      if (/updated itself/.test(p.detail)) controller.abort();
    };
    const error = await installOrUpdateRustServer({ ...options, signal: controller.signal, onProgress }).then(() => null, err => err);
    assert.ok(controller.signal.aborted);
    assert.equal(await runs(), retry ? 'x' : '', 'no SteamCMD starts after cancellation');
    assert.match(error.message, /cancel|abort/i);
    assert.equal(events.includes('done'), false);
    assert.equal(await readRustRuntimeMetadata(serverDir), null);
    await installOrUpdateRustServer(options);
    assert.equal(await runs(), retry ? 'xx' : 'x');
    assert.equal((await readRustRuntimeMetadata(serverDir)).appId, '258550');
  });
}

test('Rust installation cancelled after SteamCMD exits does not publish success during verification', async t => {
  const { options, serverDir, runs } = await fixture(t, success);
  const controller = new AbortController(), events = [];
  const executable = path.join(serverDir, 'RustDedicated.exe');
  const lstat = fs.lstat;
  fs.lstat = async (file, ...args) => {
    const stat = await lstat(file, ...args);
    if (file === executable) controller.abort();
    return stat;
  };
  syncBuiltinESMExports();
  let error;
  try {
    error = await installOrUpdateRustServer({ ...options, signal: controller.signal, onProgress: p => events.push(p.phase) })
      .then(() => null, err => err);
  } finally { fs.lstat = lstat; syncBuiltinESMExports(); }
  assert.ok(controller.signal.aborted);
  assert.equal(await runs(), 'x');
  assert.equal(events.includes('done'), false);
  assert.equal(await readRustRuntimeMetadata(serverDir), null);
  assert.match(error.message, /cancel|abort/i);
  await installOrUpdateRustServer(options);
  assert.equal(await readFile(executable, 'utf8'), 'stand-in');
  assert.equal((await readRustRuntimeMetadata(serverDir)).appId, '258550');
});

test('an empty Rust server executable cannot publish a successful installation', async t => {
  const { options, serverDir } = await fixture(t, `if (first) fs.writeFileSync(path.join(to, 'RustDedicated.exe'), ''); else ${success}`);
  const progress = [];
  await assert.rejects(installOrUpdateRustServer({ ...options, onProgress: p => progress.push(p.phase) }), /RustDedicated.*empty|incomplete/i);
  assert.equal(await readRustRuntimeMetadata(serverDir), null);
  assert.equal(progress.includes('done'), false);
  assert.equal((await installOrUpdateRustServer(options)).appId, '258550');
});

test('a failed Rust create does not promise to resume discarded files; retry saves one configured world', async t => {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'rust-retry-'));
  const cmd = path.join(dir, 'install.mjs'), profile = path.join(dir, 'profile');
  const id = await createIdentity(), options = { rustInstaller: { steamCmdExecutable: cmd, platform: 'win32' }, groupHandbackCheckMs: 0 };
  let app = new SeedHostApplication(profile, id, options);
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  await app.open();
  const input = { name: 'Second island', seed: 652, worldSize: 3500, installNow: true, modFramework: 'vanilla' };
  await writeFile(cmd, shim + `
    fs.writeFileSync('last-download', to);
    console.error("Error! App '258550' state is 0x6 after update job.");
    process.exitCode = 8;
  `);
  const error = await app.createRustServer(input).then(() => null, err => err);
  assert.match(error.message, /try again/i);
  assert.equal((await app.getState()).servers.length, 0);
  const interrupted = await readFile(path.join(profile, 'runtimes/steamcmd/last-download'), 'utf8');
  await assert.rejects(fs.stat(interrupted), { code: 'ENOENT' });
  await writeFile(cmd, shim + success);
  await app.createRustServer(input);
  await app.close();
  app = new SeedHostApplication(profile, id, options);
  await app.open();
  const state = await app.getState();
  assert.deepEqual(state.servers.map(s => s.name), [input.name]);
  assert.equal(state.server.rust.config.seed, input.seed);
  assert.equal(state.server.rust.runtimeInstalled, true);
  assert.notEqual(state.server.serverDir, interrupted);
  assert.doesNotMatch(error.message, /continues where|resume/i);
});
