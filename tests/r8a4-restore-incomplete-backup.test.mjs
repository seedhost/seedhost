// Workflow: a backup in the list cannot be restored because a file it needs has gone from the backup storage
// (antivirus, a cleaned-up drive). The user must be told in words, with nothing changed and every other backup usable.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { ServerSetupClient } from '../dist/src/core/server-setup.js';
import { javaProbeFixture } from './java-probe-fixture.mjs';
import { versionJar } from './zip-fixture.mjs';

async function rig(t) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'r8a4-incomplete-'));
  const java = await javaProbeFixture(dir), setup = new ServerSetupClient();
  setup.javaForRelease = async () => ({ executable: java, major: 21, version: '21.0.4' });
  const app = new SeedHostApplication(path.join(dir, 'app'), await createIdentity(), { serverSetup: setup, groupHandbackCheckMs: 0 });
  await app.open();
  t.after(async () => { await app.close().catch(() => {}); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const source = path.join(dir, 'src'); await mkdir(path.join(source, 'world'), { recursive: true });
  await writeFile(path.join(source, 'server.jar'), versionJar('1.21.1')); await writeFile(path.join(source, 'eula.txt'), 'eula=true\n');
  await writeFile(path.join(source, 'server.properties'), 'level-name=world\nserver-port=25990\n'); await writeFile(path.join(source, 'world', 'level.dat'), 'first');
  await app.importServerFolder(source, { name: 'Alpha', eulaAccepted: true });
  const server = async () => (await app.getState()).server;
  const level = async () => readFile(path.join((await server()).serverDir, 'world', 'level.dat'), 'utf8');
  const edit = async text => writeFile(path.join((await server()).serverDir, 'world', 'level.dat'), text);
  return { dir, app, server, level, edit };
}
/** Remove every stored file holding exactly `text`, as a cleaner would. */
async function loseStoredFile(server, text) {
  const objects = path.join(server.storeDir, 'objects');
  for (const name of await readdir(objects)) if (await readFile(path.join(objects, name), 'utf8').catch(() => null) === text) await rm(path.join(objects, name));
}

test('restoring a backup with a missing stored file says so in words and changes nothing', async t => {
  const f = await rig(t);
  const first = (await f.app.listSnapshots()).find(row => row.current).id;
  await f.app.startServer(true); await f.edit('second'); await f.app.stopServer();
  await f.app.startServer(true); await f.edit('third'); await f.app.stopServer();
  const server = await f.server(), folders = await readdir(path.dirname(server.serverDir));
  await loseStoredFile(server, 'first');
  const error = await f.app.restoreSnapshot(first).catch(e => e);
  assert.ok(error instanceof Error, 'a damaged backup cannot be restored');
  assert.doesNotMatch(error.message, /ENOENT|lstat|objects[\\/]|[a-f0-9]{40}/, 'no file-system jargon or internal paths: ' + error.message);
  assert.match(error.message, /backup/i);
  assert.match(error.message, /nothing (was )?changed|untouched|still (as it was|there)/i, 'the user is told their world was not touched');
  assert.equal(await f.level(), 'third'); assert.equal((await f.server()).snapshotId, server.snapshotId);
  assert.deepEqual(await readdir(path.dirname(server.serverDir)), folders, 'no half-made folder is left behind');
});

test('control: after a failed restore another backup restores, and the world starts', async t => {
  const f = await rig(t);
  await f.app.startServer(true); await f.edit('second'); await f.app.stopServer();
  await f.app.startServer(true); await f.edit('third'); await f.app.stopServer();
  const rows = await f.app.listSnapshots(), server = await f.server();
  const [, middle, oldest] = rows; // newest first
  await loseStoredFile(server, 'first');
  await assert.rejects(f.app.restoreSnapshot(oldest.id));
  await f.app.restoreSnapshot(middle.id);
  assert.equal(await f.level(), 'second');
  await f.app.startServer(true); await f.app.stopServer();
});
