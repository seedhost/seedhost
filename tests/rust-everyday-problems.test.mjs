// Rust servers: what a backup holds, a world reset, admin actions on players with any name, and what a failed download
// says. A stand-in for SteamCMD and a loopback RCON socket only: never Steam, Rust or a real server.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { RustWebRconClient } from '../dist/src/core/rust-rcon.js';
import { loadManifest } from '../dist/src/core/snapshots.js';
import { rustIdentityDir } from '../dist/src/core/rust-config.js';

const INSTALL = `import {mkdirSync,writeFileSync} from 'node:fs';import path from 'node:path';const to=process.argv[process.argv.indexOf('+force_install_dir')+1];mkdirSync(path.join(to,'Bundles'),{recursive:true});writeFileSync(path.join(to,'RustDedicated.exe'),'stand-in');`;
async function rust(t, script = INSTALL) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'sh-rust-')), cmd = path.join(dir, 'steamcmd.mjs'); await writeFile(cmd, script);
  const app = new SeedHostApplication(path.join(dir, 'app'), await createIdentity(), { rustInstaller: { steamCmdExecutable: cmd, platform: 'win32' }, serverMoveReserveBytes: 0 });
  t.after(async () => { await app.close().catch(() => {}); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await app.open();
  const f = { dir, app, server: async () => (await app.getState()).server };
  f.world = async () => { const server = await f.server(), id = rustIdentityDir(server.serverDir, server.rust.config.identity); await mkdir(id, { recursive: true }); return id; };
  return f;
}

test('a Rust backup holds the world, and resetting the world wipes it but keeps that backup', async t => {
  const f = await rust(t); await f.app.createRustServer({ name: 'Island', modFramework: 'vanilla', seed: 77 });
  const world = await f.world(), server = await f.server();
  await writeFile(path.join(world, 'proceduralmap.3500.77.262.sav'), 'three weeks of base building'); await writeFile(path.join(world, 'player.blueprints.5.db'), 'bp');
  const result = await f.app.resetWorld(server.id, { seedMode: 'custom', customSeed: '4242' });
  assert.deepEqual(result.removedFolders, ['proceduralmap.3500.77.262.sav']);
  assert.ok((await loadManifest(server.storeDir, result.backupSnapshotId)).files.some(file => file.path.endsWith('.sav')), 'the backup has the save');
  assert.ok((await loadManifest(server.storeDir, result.backupSnapshotId)).files.every(file => !file.path.startsWith('Bundles')), 'and not the game files');
  assert.deepEqual((await readdir(world)).filter(name => /sav$|db$/.test(name)), ['player.blueprints.5.db']);
  assert.equal((await f.server()).rust.config.seed, 4242);
  await f.app.createSnapshot(); await f.app.createSnapshot();
  assert.ok((await f.app.listSnapshots()).some(row => row.id === result.backupSnapshotId), 'still there after more backups');
  await assert.rejects(f.app.resetWorld(server.id, { seedMode: 'custom', customSeed: 'my seed' }), /whole number/i);
});

test('a moved Rust server is still installed and starts from its new folder', async t => {
  const f = await rust(t); await f.app.createRustServer({ name: 'Island', modFramework: 'vanilla' });
  const to = path.join(f.dir, 'D'); await mkdir(to); await f.app.moveServerFiles((await f.server()).id, to);
  const server = await f.server(); assert.equal(server.rust.runtimeInstalled, true); assert.equal(server.profile.executable, path.join(server.serverDir, 'RustDedicated.exe'));
});

test('a full or unsuitable drive is explained in plain words', async t => {
  for (const [state, expected] of [['0x202', /not enough free space/i], ['0x602', /drive.*(?:NTFS|format)/i], ['0x6', /try again/i]]) {
    const f = await rust(t, `console.log("Error! App '258550' state is ${state} after update job.");process.exitCode=8;`);
    await assert.rejects(f.app.createRustServer({ name: 'x', modFramework: 'vanilla' }), error => { assert.match(error.message, expected); assert.doesNotMatch(error.message, /exited with code/); return true; });
    assert.equal((await f.app.getState()).servers.length, 0);
  }
});

test('Linux without 32-bit libraries is told what to install', async t => {
  for (const reason of ['cannot execute: required file not found', 'No such file or directory']) {
    const f = await rust(t, `console.error("steamcmd.sh: line 37: /x/linux32/steamcmd: ${reason}");process.exitCode=127;`);
    await assert.rejects(f.app.createRustServer({ name: 'x', modFramework: 'vanilla' }), error => { assert.match(error.message, /32-bit/); assert.match(error.message, /apt install lib32gcc-s1/); assert.doesNotMatch(error.message, /exited with code/); return true; });
  }
});

test('players with long, emoji or empty names can be banned, kicked and made owner', async t => {
  const sent = [], listeners = new Map();
  const socket = { readyState: 1, addEventListener(event, fn) { listeners.set(event, fn); if (event === 'open') queueMicrotask(() => fn({})); }, removeEventListener() {}, close() {},
    send(raw) { const message = JSON.parse(raw); sent.push(message.Message); queueMicrotask(() => listeners.get('message')({ data: JSON.stringify({ Identifier: message.Identifier, Message: 'ok', Type: 'Generic' }) })); } };
  const client = new RustWebRconClient({ host: '127.0.0.1', port: 28016, password: 'x'.repeat(20), socketFactory: () => socket });
  await client.connect(); t.after(() => client.close?.());
  const id = '76561198000000099';
  for (const name of ['漢'.repeat(22), '🎮'.repeat(30), '', '   ', 'line\nbreak "quoted" \\']) { await client.ban(id, name); await client.setOwner(id, name); await client.setModerator(id, name); }
  const bans = sent.filter(line => line.startsWith('banid'));
  assert.equal(bans.length, 5);
  for (const line of bans) { assert.match(line, /^banid 76561198000000099 ".+" "Banned by admin"$/); assert.doesNotMatch(line, /[\r\n\ud800-\udfff]/u); }
  assert.match(bans[4], /"line break \\"quoted\\" \\\\"/);
  await client.ban(id, 'Default D800f 🎮 é'); assert.match(sent.at(-1), /"Default D800f 🎮 é"/, 'an ordinary name is sent as it is');
  await client.ban(id, 'half \ud83c emoji'); assert.match(sent.at(-1), /"half   emoji"/);
  await assert.rejects(client.ban('not an id', 'x'), /SteamID64/);
});
