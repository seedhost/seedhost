import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { mirrorSnapshotToFolder } from '../dist/src/core/backup-mirror.js';
import { checkInstallFolder } from '../dist/src/core/install-folder-guard.js';
import { newServerId } from '../dist/src/core/saved-state.js';
import { createSnapshot } from '../dist/src/core/snapshots.js';
import { Updater } from '../dist/src/core/updater.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'mirror-guard-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const install = path.join(root, 'portable'), payload = path.join(root, 'payload');
  for (const dir of [install, payload]) {
    await mkdir(path.join(dir, 'resources'), { recursive: true });
    await writeFile(path.join(dir, 'SeedHost.exe'), 'fixture');
  }
  const check = () => checkInstallFolder(install, payload, { platform: 'win32', homeDirectory: path.join(root, 'home') });
  return { root, install, payload, check };
}

test('an update cannot mirror over the app’s own external world backup', async t => {
  const { root, install, payload, check } = await fixture(t);
  const source = path.join(root, 'original'), storeDir = path.join(root, 'store');
  await mkdir(path.join(source, 'world'), { recursive: true });
  await writeFile(path.join(source, 'world/level.dat'), 'season-173');
  const snapshot = await createSnapshot(source, storeDir);
  const serverId = newServerId();
  const { archivePath } = await mirrorSnapshotToFolder({
    storeDir, snapshotId: snapshot.id, serverId, serverName: 'Season 173', mirrorDir: install, forbiddenRoots: [source, storeDir],
  });
  const original = await readFile(archivePath);
  const verdict = await check();
  assert.equal(verdict.ok, false, 'install would remove the backup folder');
  assert.deepEqual(verdict.unexpected, [`SeedHost ${serverId}`]);
  // Exercise only the package preflight, never an installer or an update download.
  const updater = new Updater({ currentVersion: '1.2.3', root: path.join(root, 'updates'), packaged: true, platform: 'win32', arch: 'x64' });
  await assert.rejects(updater.assertDedicatedInstallFolder(install, payload), /would delete/);
  assert.ok(original.equals(await readFile(archivePath)));
});

test('a known filename prefix or extension does not authorize deleting user content', async t => {
  const { install, check } = await fixture(t);
  for (const name of ['chrome-sandbox', 'chrome_crashpad_handler', 'LICENSES.chromium.html', 'LICENSE.electron.txt', 'seedhost-launch.sh', 'stale-old-build.pak']) {
    await writeFile(path.join(install, name), 'old build');
  }
  assert.deepEqual(await check(), { ok: true });
  const extras = ['SeedHost backup.zip', 'license-renewal.pdf', 'chrome_saved_addresses.txt'];
  for (const name of extras) await writeFile(path.join(install, name), 'personal');
  await mkdir(path.join(install, 'archive.pak'));
  assert.deepEqual((await check()).unexpected, [...extras, 'archive.pak'].sort());
});

test('an expected name must not hide a link or a folder in place of a payload file', async t => {
  const { root, install, payload, check } = await fixture(t);
  await mkdir(path.join(root, 'map'));
  await symlink(path.join(root, 'map'), path.join(install, 'locales'), process.platform === 'win32' ? 'junction' : 'dir');
  await mkdir(path.join(payload, 'locales'));
  await writeFile(path.join(payload, 'LICENSE'), 'old');
  await mkdir(path.join(install, 'LICENSE'));
  assert.deepEqual((await check()).unexpected, ['LICENSE', 'locales']);
});
