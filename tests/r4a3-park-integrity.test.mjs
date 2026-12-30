import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { beginModInstall, assertModInstallComplete } from '../dist/src/core/mod-transaction.js';
import { repairModInstall } from '../dist/src/core/mod-install.js';
import { modsDirectory } from '../dist/src/core/mods.js';
import { writeModIndex } from '../dist/src/core/mod-index.js';

// Non-linking drives use COPYFILE_EXCL. A successful copy is not proof of the final bytes.
for (const [loader, kind, fault] of [
  ['fabric', 'client', 'same-size damage'], ['paper', 'server', 'short copy'],
  ['fabric', 'server', 'new active'], ['fabric', 'client', 'new parked'],
  ['paper', 'server', 'normal copy'], ['fabric', 'server', 'normal link'],
]) {
  test(`repair and retry keep disabled and active bytes: ${loader} ${kind}, ${fault}`, async t => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'park-integrity-'));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const name = 'lighting.jar';
    const active = path.join(modsDirectory(root, kind, loader), name);
    const parked = path.join(root, 'mods-turned-off', kind === 'client' ? 'client' : '');
    await fs.mkdir(path.dirname(active), { recursive: true });
    await fs.mkdir(parked, { recursive: true });
    await fs.writeFile(path.join(parked, name), 'older disabled');
    await fs.writeFile(active, 'candidate A');
    await writeModIndex(root, { version: 1, target: { loader, gameVersion: '1.21.1' }, mods: [] });
    await beginModInstall(root, [{ kind, name }]);
    const { link, copyFile } = fs;
    let fired = false;
    fs.link = async (from, to) => {
      if (from !== active) return link(from, to);
      if (['normal copy', 'short copy', 'same-size damage'].includes(fault)) throw Object.assign(Error('links unavailable'), { code: 'ENOTSUP' });
      await link(from, to);
      fired = true;
      if (fault.startsWith('new ')) {
        const changed = fault === 'new active' ? active : to;
        await fs.unlink(changed); await fs.writeFile(changed, 'candidate B', { flag: 'wx' });
      }
    };
    fs.copyFile = async (from, to, ...args) => {
      await copyFile(from, to, ...args);
      if (from !== active) return;
      fired = true;
      if (fault === 'same-size damage') await fs.writeFile(to, 'candidate X');
      if (fault === 'short copy') await fs.truncate(to, 1);
    };
    syncBuiltinESMExports();
    let result;
    try { result = await repairModInstall(root).catch(error => error); }
    finally { fs.link = link; fs.copyFile = copyFile; syncBuiltinESMExports(); }
    assert.ok(fired);
    const present = await fs.readFile(active, 'utf8').catch(() => 'gone');
    t.diagnostic(`repair=${result.message || 'success'}, active=${present}`);
    assert.equal(await fs.readFile(path.join(parked, name), 'utf8'), 'older disabled');
    if (!fault.startsWith('normal')) {
      assert.equal(present, fault === 'new active' ? 'candidate B' : 'candidate A');
      assert.ok(result instanceof Error);
      await assert.rejects(assertModInstallComplete(root), /interrupted/);
      result = await repairModInstall(root);
    }
    assert.equal(result.length, 1);
    assert.equal(await fs.readFile(path.join(parked, result[0]), 'utf8'), fault === 'new active' ? 'candidate B' : 'candidate A');
    const bytes = await Promise.all((await fs.readdir(parked)).map(file => fs.readFile(path.join(parked, file), 'utf8')));
    assert.ok(bytes.includes('candidate A'));
    if (fault.startsWith('new ')) assert.ok(bytes.includes('candidate B'));
    assert.ok(bytes.includes('older disabled'));
    await assertModInstallComplete(root);
    assert.equal(await repairModInstall(root), null);
  });
}
