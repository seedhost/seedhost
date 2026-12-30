// Workflow: switch a world to another Minecraft version, then take the "Before switching to…" backup back from
// Backups. The backup holds the old server files; the launch command lives in the library, not in the backup, so it
// must still point at a file the restored folder has, or the world cannot start and the user is stuck.
// Fixture servers and loopback-free disposable folders only: no real Java, no Minecraft, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { ServerSetupClient } from '../dist/src/core/server-setup.js';
import { javaProbeFixture } from './java-probe-fixture.mjs';
import { serverLayout, writeTestZip } from './zip-fixture.mjs';

const argsFile = process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt';

async function rig(t) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'r8a4-launch-'));
  const java = await javaProbeFixture(dir), setup = new ServerSetupClient();
  setup.javaForRelease = async () => ({ executable: java, major: 21, version: '21.0.4' });
  const app = new SeedHostApplication(path.join(dir, 'app'), await createIdentity(), { serverSetup: setup, groupHandbackCheckMs: 0 });
  await app.open();
  t.after(async () => { await app.close().catch(() => {}); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { dir, java, setup, app, state: () => app.getState(), server: async () => (await app.getState()).server };
}
/** What "Switch version" downloads, standing in for the official services: the new launcher files and their command. */
const preparing = (f, loader, files, tail) => async (staging, input) => {
  const sourceDir = path.join(staging, 'prepared');
  for (const [name, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(sourceDir, name)), { recursive: true }); await writeFile(path.join(sourceDir, name), text); }
  return { sourceDir, assertSource: async () => {}, loader, gameVersion: input.gameVersion, profile: { executable: f.java, args: ['-Xms512M', `-Xmx${input.memoryMiB}M`, ...tail] } };
};
const launchTarget = args => { const i = args.findIndex(a => a === '-jar' || a.startsWith('@')); return args[i] === '-jar' ? args[i + 1] : args[i].slice(1); };

test('Paper: after switching version, restoring the pre-switch backup leaves a command whose jar is in the folder', async t => {
  const f = await rig(t);
  f.setup.prepare = preparing(f, 'paper', { 'paper-server.jar': 'new paper' }, ['-jar', 'paper-server.jar', 'nogui']);
  await f.app.importServerZip(await writeTestZip(path.join(f.dir, 'p.zip'), serverLayout('paper')), { name: 'Paper world', eulaAccepted: true });
  const before = await f.server();
  assert.equal(launchTarget(before.profile.args), 'paper-1.21.1-130.jar');
  const result = await f.app.upgradeServer(before.id, { targetGameVersion: '1.21.11', targetLoader: 'paper', updateMods: false });
  assert.equal(launchTarget((await f.server()).profile.args), 'paper-server.jar', 'control: the switch itself updated the command');
  await f.app.restoreSnapshot(result.backupSnapshotId);
  const after = await f.server();
  assert.ok(existsSync(path.join(after.serverDir, launchTarget(after.profile.args))), `the restored world launches ${launchTarget(after.profile.args)}, which is not in its folder`);
  assert.equal(launchTarget(after.profile.args), 'paper-1.21.1-130.jar');
  assert.deepEqual(after.profile.args.slice(0, 2), before.profile.args.slice(0, 2), 'memory settings are kept');
  await f.app.startServer(true); await f.app.stopServer(); // and the world really starts
});

test('Forge: the version-specific argument file of the restored folder is the one launched', async t => {
  const f = await rig(t);
  const next = '1.21.1-52.0.0';
  f.setup.prepare = preparing(f, 'forge', { [`libraries/net/minecraftforge/forge/${next}/${argsFile}`]: '-p libraries/b.jar\n' }, [`@libraries/net/minecraftforge/forge/${next}/${argsFile}`, 'nogui']);
  await f.app.importServerZip(await writeTestZip(path.join(f.dir, 'f.zip'), serverLayout('forge')), { name: 'Forge world', eulaAccepted: true });
  const before = await f.server();
  const result = await f.app.upgradeServer(before.id, { targetGameVersion: '1.21.1', targetLoader: 'forge', updateMods: false });
  assert.match(launchTarget((await f.server()).profile.args), /52\.0\.0/, 'control: switched');
  await f.app.restoreSnapshot(result.backupSnapshotId);
  const after = await f.server();
  assert.ok(existsSync(path.join(after.serverDir, launchTarget(after.profile.args))), `${launchTarget(after.profile.args)} is not in the restored folder`);
  assert.match(launchTarget(after.profile.args), /1\.20\.1-47\.3\.0/);
});

test('control: a restore whose launch file is present never touches the launch command', async t => {
  const f = await rig(t);
  await f.app.importServerZip(await writeTestZip(path.join(f.dir, 'v.zip'), serverLayout('vanilla')), { name: 'Vanilla', eulaAccepted: true });
  const server = await f.server();
  await f.app.saveProfile({ ...server.profile, args: ['-Xmx3G', '-XX:+UseZGC', ...server.profile.args.filter(a => !/^-Xm[sx]/.test(a))] });
  const customised = (await f.server()).profile;
  const first = (await f.app.listSnapshots())[0].id;
  await writeFile(path.join(server.serverDir, 'world', 'level.dat'), 'later');
  await f.app.startServer(true); await f.app.stopServer();
  await f.app.restoreSnapshot(first);
  const after = await f.server();
  assert.deepEqual(after.profile.args, customised.args);
  assert.equal(after.profile.executable !== null, true);
});

test('a custom start command naming a file the backup lacks follows the folder launch file and keeps the Java options', async t => {
  const f = await rig(t);
  await f.app.importServerZip(await writeTestZip(path.join(f.dir, 'v.zip'), serverLayout('vanilla')), { name: 'Vanilla', eulaAccepted: true });
  const server = await f.server();
  const first = (await f.app.listSnapshots())[0].id;
  await f.app.saveProfile({ ...server.profile, args: ['-Xmx2G', '-jar', 'my-own-launcher.jar', 'nogui'] });
  await writeFile(path.join(server.serverDir, 'my-own-launcher.jar'), 'x');
  await rm(path.join(server.serverDir, 'server.jar'), { force: true });
  await f.app.restoreSnapshot(first);
  const after = await f.server();
  // The backup holds server.jar only. It is the one launchable file, so the command follows it and keeps -Xmx2G.
  assert.deepEqual(after.profile.args, ['-Xmx2G', '-jar', 'server.jar', 'nogui']);
});
