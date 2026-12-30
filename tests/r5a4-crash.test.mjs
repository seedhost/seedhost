import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { diagnoseCrashText, diagnoseConsoleLines, listCrashReports } from '../dist/src/core/crash-reports.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { OwnershipLedger } from '../dist/src/core/ownership.js';

async function world(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r5a4-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const id = randomUUID().replaceAll('-', '');
  const server = { id, name: 'Orchard', serverDir: path.join(root, 'world'), snapshotId: 'b'.repeat(64),
    ledgerFile: path.join(root, 'ledger.sqlite'), storeDir: path.join(root, 'store') };
  await fs.mkdir(server.serverDir);
  const identity = { fingerprint: 'a'.repeat(64) };
  const app = new SeedHostApplication(root, identity, { groupHandbackCheckMs: 0 });
  app.saved = { servers: [server], activeServerId: id, peers: [] };
  const ledger = new OwnershipLedger(server.ledgerFile, identity.fingerprint);
  await ledger.initialize(server.snapshotId);
  return { root, server, app, ledger, id };
}

const damage = '[09:42:10] [Server thread/ERROR]: Failed to load level.dat';
for (const secondary of ['Suspected Mods: LibraryX', 'java.lang.OutOfMemoryError: Java heap space', 'net.minecraft.server.dedicated.ServerHangWatchdog', 'Caused by: java.lang.NoClassDefFoundError: old.plugin.Config']) {
  test(`An explicit save read failure cannot trigger automatic restart through a second diagnostic: ${secondary}`, async t => {
    const { app, server, id } = await world(t);
    app.serverHostingPrefs = () => ({ autoRestartOnCrash: true });
    const attempts = [];
    app.scheduleCrashRestart = target => attempts.push(target);
    app.log(secondary,id); app.log(damage,id);
    await app.handleUnexpectedCrash(id, server.serverDir, false, Date.now() - 1000);
    const crash = app.lastCrashByServer.get(id);
    t.diagnostic(`category=${crash.category}, restart count=${attempts.length}`);
    assert.equal(attempts.length, 0);
    assert.equal(crash.category, 'world-corrupt');
    assert.equal(diagnoseConsoleLines([damage, secondary]).category, 'world-corrupt');
  });
}

for (const issue of ['Exception ticking world', 'Ticking block entity', 'Ticking entity']) {
  test(`A ${issue} report retains its safety diagnosis and its suspected mods`, async t => {
    const { server } = await world(t);
    const folder = path.join(server.serverDir, 'crash-reports');
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, 'latest.txt'), `Description: ${issue}\nSuspected Mods: LibraryX\n`);
    const [report] = await listCrashReports(server.serverDir);
    t.diagnostic(`report=${report.category}, suspects=${report.suspectedMods}`);
    assert.equal(report.category, 'world-corrupt');
    assert.deepEqual(report.suspectedMods, ['LibraryX']);
  });
}

test('A general mod error, a memory failure and a real watchdog freeze remain distinct', () => {
  assert.equal(diagnoseCrashText('Description: Exception in server tick loop\nSuspected Mods: LibraryX').category, 'mod-conflict');
  assert.equal(diagnoseCrashText('java.lang.OutOfMemoryError: Java heap space').category, 'oom');
  assert.equal(diagnoseCrashText('Description: Watching Server\nA single server tick took 72 seconds').category, 'watchdog');
});
