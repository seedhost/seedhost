import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { writePcRecord, OPTIMIZE_LEVEL } from '../dist/src/core/optimize-service.js';

async function world(t) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'edit-guard-'));
  const source = path.join(dir, 'original'), root = path.join(dir, 'profile');
  const identity = await createIdentity();
  const open = async () => {
    const app = new SeedHostApplication(root, identity, { groupHandbackCheckMs: 0 });
    await app.open();
    return app;
  };
  let app = await open();
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(source);
  await writeFile(path.join(source, 'server.properties'), 'motd=initial\nmax-players=12\n');
  await app.importExisting(source, true);
  const current = async () => (await app.getState()).server;
  return { app, root, source, current, reopen: async () => { await app.close(); app = await open(); return app; } };
}

for (const scenario of ['unchanged', 'new JVM flags', 'new version', 'new Java', 'changed timeouts']) {
  test(`Undo honors later launch choices: ${scenario}`, async t => {
    const { app, root, current, reopen } = await world(t);
    const { id } = await current();
    await app.saveModTarget({ loader: 'fabric', gameVersion: '1.21.1' });
    const previous = { executable: 'java', args: ['-Xmx2G', '-jar', 'fabric-server-launch.jar', 'nogui'], startTimeoutSeconds: 90, stopTimeoutSeconds: 90 };
    const optimized = { ...previous, args: ['-Xmx4G', '-jar', 'fabric-server-launch.jar', 'nogui'] };
    await app.saveProfile(optimized);
    await writePcRecord(root, { version: 1, level: OPTIMIZE_LEVEL, at: Date.now(), serverId: id, previousProfile: previous,
      appliedArgs: optimized.args, loader: 'fabric', gameVersion: '1.21.1', summary: null, before: null, after: null });
    if (scenario === 'new version') await app.saveModTarget({ loader: 'paper', gameVersion: '1.21.4' });
    if (scenario === 'new Java') await app.saveProfile({ ...optimized, executable:'personal-java' });
    else if (scenario === 'changed timeouts') await app.saveProfile({ ...optimized, startTimeoutSeconds:181, stopTimeoutSeconds:220 });
    else if (scenario !== 'unchanged') await app.saveProfile({ executable: 'java-new', args: ['-Xmx6G', '-jar', scenario === 'new version' ? 'paper-server.jar' : 'fabric-server-launch.jar', 'nogui'] });
    const before = await current();
    const reopened = await reopen();
    const outcome = await reopened.undoOptimize(id).catch(e => e.message);
    await reopen();
    console.log({ scenario, optimized: before.optimized, before: before.profile, outcome, after: (await current()).profile });
    const after = await current();
    if (scenario === 'new Java' || scenario === 'changed timeouts') {
      assert.equal(after.profile.executable, before.profile.executable);
      assert.equal(after.profile.startTimeoutSeconds, before.profile.startTimeoutSeconds);
      assert.equal(after.profile.stopTimeoutSeconds, before.profile.stopTimeoutSeconds);
    } else assert.deepEqual(after.profile, scenario === 'unchanged' ? previous : before.profile);
    if (scenario === 'new version') {
      assert.match(String(outcome), /version|loader/i);
      assert.equal(after.snapshotId, before.snapshotId, 'refuse before mutating or pinning');
    }
  });
}
