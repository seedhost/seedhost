import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { buildZip, versionJar } from './zip-fixture.mjs';
import { extractZip, findServerRoot, detectServer } from '../dist/src/core/server-zip.js';
import { importServer, materializeSnapshot } from '../dist/src/core/snapshots.js';

for (const fault of ['remove', 'same length', 'extra', 'rename directory', 'control']) {
  test(`ZIP must confirm the final nested selection after progress callbacks: ${fault}`, async t => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'r6a2-zip-'));
    t.after(() => fs.rm(root, { recursive:true, force:true, maxRetries:5 }));
    const file = 'Harbor/world/playerdata/guest.dat';
    const entries = [
      { name:file, data:'before', method:8 },
      { name:'Harbor/world/level.dat', data:'save marker' },
      { name:'Harbor/server.properties', data:'level-name=world' },
      { name:'Harbor/server.jar', data:versionJar('1.21.4') },
    ];
    const archive = path.join(root,'server.zip'), dest = path.join(root,'out');
    const bytes = buildZip(entries);
    await fs.writeFile(archive, bytes);
    await fs.mkdir(dest);
    const guest = path.join(dest, file), extra = path.join(path.dirname(guest),'private.dat');
    let reached = false;
    const failure = await extractZip(archive, dest, { onProgress(p) {
      if (reached || p.doneFiles !== entries.length) return;
      reached = true;
      if (fault === 'remove') unlinkSync(guest);
      if (fault === 'same length') writeFileSync(guest, 'custom');
      if (fault === 'extra') writeFileSync(extra, 'other user');
      if (fault === 'rename directory') renameSync(path.dirname(guest), path.dirname(guest) + '-aside');
    }}).then(() => '', e => e.message);
    assert.ok(reached);
    assert.ok((await fs.readFile(archive)).equals(bytes));
    if (fault !== 'control') {
      assert.match(failure, /changed|missing|incomplete/i);
      if (fault === 'same length') assert.equal(await fs.readFile(guest,'utf8'), 'custom');
      if (fault === 'extra') assert.equal(await fs.readFile(extra,'utf8'), 'other user');
      if (fault === 'rename directory') assert.equal(await fs.readFile(path.join(path.dirname(guest)+'-aside','guest.dat'),'utf8'), 'before');
      await assert.rejects(fs.stat(path.join(dest,'Harbor/server.jar')), {code:'ENOENT'});
    } else assert.equal(failure, '');
    const retry = path.join(root, 'clean');
    await fs.mkdir(retry);
    assert.equal((await extractZip(archive, retry)).files, entries.length);
    const detected = await findServerRoot(retry);
    assert.equal((await detectServer(detected)).gameVersion, '1.21.4');
    const imported = await importServer(detected, path.join(root, 'managed'));
    const fresh = path.join(root, 'fresh');
    await materializeSnapshot(imported.storeDir, imported.snapshot.id, fresh);
    assert.equal(await fs.readFile(path.join(fresh,'world/playerdata/guest.dat'),'utf8'), 'before');
    assert.equal(await fs.readFile(path.join(fresh,'world/level.dat'),'utf8'), 'save marker');
  });
}
