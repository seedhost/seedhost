import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkInstallFolder } from '../dist/src/core/install-folder-guard.js';
import { entriesOf } from '../dist/src/core/storage-cleanup.js';
import { loadManifest } from '../dist/src/core/snapshots.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { readHostingPrefs, writeHostingPrefs, defaultHostingPrefs } from '../dist/src/core/hosting-prefs.js';
import { readSchedules } from '../dist/src/core/server-scheduler.js';

async function folder(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(process.env.TMPDIR, 'a long profile folder ')));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

// Windows gives long names a second, short spelling (C:\\Users\\RUNNER~1). It is the same folder, not a link.
function shortName(root) {
  const script = '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:SEEDHOST_LONG).ShortPath';
  return execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', env: { ...process.env, SEEDHOST_LONG: root } }).trim();
}

test('a profile reached by its short Windows name keeps backups, preferences and automation working',
  { skip: process.platform !== 'win32' && 'Windows short names' }, async t => {
    const long = await folder(t), root = shortName(long);
    if (root.toLowerCase() === long.toLowerCase()) return t.skip('short names are off on this drive');
    const app = new SeedHostApplication(path.join(root, 'app'), await createIdentity(), { groupHandbackCheckMs: 0, groupDisbandCheckMs: 0 });
    await app.open();
    try {
      const source = path.join(long, 'world');
      await fs.mkdir(source);
      await fs.writeFile(path.join(source, 'server.properties'), 'server-port=45871\nmotd=x\n');
      await fs.writeFile(path.join(source, 'note.txt'), 'one');
      await fs.writeFile(path.join(source, 'eula.txt'), 'eula=true\n');
      await app.importExisting(source, true);
      const world = app.activeServer();
      await app.saveServerHostingPrefs(world.id, { autoRestartOnCrash: false });
      await app.saveProfile({ executable: process.execPath, args: [path.resolve('tools/fake-java-server.mjs'), '--lifetime-ms=30000'] });
      await app.startServer(async () => true);
      await app.stopServer();
      await fs.writeFile(path.join(world.serverDir, 'note.txt'), 'two');
      const before = app.activeServer().snapshotId;
      await app.createSnapshot();
      const { snapshotId, storeDir } = app.activeServer();
      assert.notEqual(snapshotId, before);
      const note = (await loadManifest(storeDir, snapshotId)).files.find(file => file.path === 'note.txt');
      assert.equal(await fs.readFile(path.join(storeDir, 'objects', note.hash), 'utf8'), 'two');
      assert.ok((await app.listSnapshots()).length >= 2);
      await app.cleanUp();
      assert.equal((await readHostingPrefs(path.join(root, 'app'))).servers[world.id].autoRestartOnCrash, false);
      assert.deepEqual(await readSchedules(path.join(root, 'app')), []);
      assert.ok((await entriesOf(path.join(root, 'app'))).length > 0, 'Free up space can look inside');
    } finally { await app.close(); }
    await fs.mkdir(path.join(long, 'install')); await fs.mkdir(path.join(long, 'payload'));
    assert.deepEqual(await checkInstallFolder(path.join(root, 'install'), path.join(long, 'payload')), { ok: true });
  });

test('a profile inside a linked folder is still refused', async t => {
  const root = await folder(t), real = path.join(root, 'real'), link = path.join(root, 'link');
  await fs.mkdir(path.join(real, 'app'), { recursive: true });
  await fs.symlink(real, link, process.platform === 'win32' ? 'junction' : 'dir');
  for (const target of [path.join(link, 'app'), link]) {
    await assert.rejects(readHostingPrefs(target), /not ordinary/);
    await assert.rejects(writeHostingPrefs(target, defaultHostingPrefs()), /not ordinary/);
    await assert.rejects(readSchedules(target), /not ordinary/);
  }
  assert.deepEqual(await fs.readdir(path.join(real, 'app')), []);
});
