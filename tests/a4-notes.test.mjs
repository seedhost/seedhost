import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { deleteBackupNotesForServer, readBackupNotes, readOriginalBackupNotes, saveBackupNote } from '../dist/src/core/backup-notes.js';
import { materializeSnapshot } from '../dist/src/core/snapshots.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'a4-notes-'));
  const profile = path.join(root, 'profile'), source = path.join(root, 'source'), drive = path.join(root, 'external');
  const identity = await createIdentity();
  let app;
  const reopen = async () => {
    await app?.close();
    app = new SeedHostApplication(profile, identity, { groupHandbackCheckMs: 0 });
    await app.open();
    return app;
  };
  t.after(async () => {
    await app?.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await reopen();
  await fs.mkdir(drive);
  await fs.mkdir(path.join(source, 'world'), { recursive: true });
  await fs.writeFile(path.join(source, 'world', 'level.dat'), 'map A');
  await app.importExisting(source, true);
  const { server } = await app.getState();
  return { root, profile, app, reopen, source, drive, server };
}

async function failNotes(profile, op, run) {
  const original = fs[op];
  let hits = 0;
  fs[op] = async (...args) => {
    if (args[op === 'rename' ? 1 : 0] === path.join(profile, 'backup-notes.json')) {
      hits++;
      throw Object.assign(new Error('backup notes unavailable'), { code: op === 'rename' ? 'ENOSPC' : 'EIO' });
    }
    return original(...args);
  };
  syncBuiltinESMExports();
  try { await run(); }
  finally { fs[op] = original; syncBuiltinESMExports(); }
  assert.ok(hits);
}

test('Reset on world B cannot overwrite A’s recovery label when the shared file is unreadable', async t => {
  const { root, profile, source, drive, app, server, reopen } = await fixture(t);
  await app.moveServerFiles(server.id, drive);
  const first = await app.resetWorld(server.id, { seedMode: 'custom', customSeed: '123' });
  const safety = first.backupSnapshotId;
  await app.renameSnapshot(server.id, safety, 'Season A');
  await app.pinSnapshot(server.id, safety, false);
  const file = path.join(profile, 'backup-notes.json');
  const read = fs.readFile;
  const before = await read(file);
  await fs.writeFile(path.join(source, 'world', 'level.dat'), 'map B');
  await app.importExisting(source, true);
  const b = (await app.getState()).server;
  await failNotes(profile, 'readFile', async () => {
    await assert.rejects(app.resetWorld(b.id, { seedMode: 'random' }).then(async () => {
      t.diagnostic(`reset unexpectedly succeeded, previous notes intact=${(await read(file, 'utf8')) === before.toString()}`);
    }), /safety backup|backup notes/i);
  });
  assert.ok((await fs.readFile(file)).equals(before));
  assert.equal(await fs.readFile(path.join(b.serverDir, 'world', 'level.dat'), 'utf8'), 'map B');
  const second = await app.resetWorld(b.id, { seedMode: 'random' });
  const next = await reopen();
  await next.restoreSnapshot(second.backupSnapshotId);
  assert.equal(await fs.readFile(path.join((await next.getState()).server.serverDir, 'world', 'level.dat'), 'utf8'), 'map B');
  await next.selectServer(server.id);
  await next.saveServerHostingPrefs(server.id, { backupRetentionCount: 1 });
  await next.createSnapshot();
  assert.equal((await next.listSnapshots()).find(row => row.id === safety)?.note, 'Season A');
  const a = (await next.getState()).server;
  await materializeSnapshot(a.storeDir, safety, path.join(root, 'old-A'));
  assert.equal(await fs.readFile(path.join(root, 'old-A', 'world', 'level.dat'), 'utf8'), 'map A');
});

test('Backup labels survive failed publication without leaking temporary files; retry still works', async t => {
  const { profile, server } = await fixture(t);
  const save = name => saveBackupNote(profile, server.id, server.snapshotId, name);
  await save('Before');
  await failNotes(profile, 'rename', () => assert.rejects(save('After'), /unavailable/));
  assert.equal((await readBackupNotes(profile))[server.id][server.snapshotId], 'Before');
  assert.deepEqual((await fs.readdir(profile)).filter(name => name.startsWith('backup-notes.json.')), []);
  await save('After');
  assert.equal((await readBackupNotes(profile))[server.id][server.snapshotId], 'After');
});

test('Delete and relabel fail closed on unreadable recovery metadata without breaking read-only listing', async t => {
  const { profile, server } = await fixture(t);
  const file = path.join(profile, 'backup-notes.json');
  await fs.writeFile(file, '{broken');
  assert.deepEqual(await readBackupNotes(profile), {});
  await assert.rejects(saveBackupNote(profile, server.id, server.snapshotId, 'New'));
  await assert.rejects(deleteBackupNotesForServer(profile, server.id));
  assert.equal(await fs.readFile(file, 'utf8'), '{broken');
  const legacy = { version: 1, servers: { [server.id]: { [server.snapshotId]: 'Legacy' } } };
  await fs.writeFile(file, JSON.stringify(legacy));
  await saveBackupNote(profile, 'b'.repeat(32), 'c'.repeat(64), 'Other');
  assert.equal((await readOriginalBackupNotes(profile))[server.id][server.snapshotId], 'Legacy');
});
