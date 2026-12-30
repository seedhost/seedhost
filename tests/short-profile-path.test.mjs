import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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
      await app.importExisting(source, true);
      const world = app.activeServer();
      await app.saveServerHostingPrefs(world.id, { autoRestartOnCrash: false });
      await fs.writeFile(path.join(world.serverDir, 'note.txt'), 'two');
      await app.createSnapshot();
      assert.equal((await app.listSnapshots()).length, 2);
      await app.cleanUp();
      assert.equal((await readHostingPrefs(path.join(root, 'app'))).servers[world.id].autoRestartOnCrash, false);
      assert.deepEqual(await readSchedules(path.join(root, 'app')), []);
    } finally { await app.close(); }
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
