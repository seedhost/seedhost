import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';

const original = { step: 'server', dismissed: false, completed: false, skipped: [], draft: {
  name: 'First season', loader: 'fabric', gameVersion: '1.21.1', memoryMiB: 2048, seed: 'marker-1', worldType: 'flat', hardcore: true,
} };
const edited = { ...original, draft: { ...original.draft, name: 'Second season', seed: 'marker-2' } };

for (const operation of ['writeFile', 'sync']) {
  test(`setup ${operation} failure retains only the previous draft and can be retried after reopening`, async t => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'setup-write-'));
    const identity = await createIdentity();
    let app = new SeedHostApplication(root, identity, { groupHandbackCheckMs: 0 });
    t.after(async () => { await app.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
    await app.open();
    assert.equal((await app.getState()).servers.length, 0);
    await app.saveOnboarding(original, undefined, null);
    const old = await fs.readFile(path.join(root, 'onboarding-new.json'));
    const open = fs.open;
    fs.open = async (file, ...args) => {
      const handle = await open(file, ...args);
      if (path.dirname(file) === root && /^onboarding-.*\.tmp$/.test(path.basename(file))) {
        handle[operation] = async () => { throw new Error('setup drive full'); };
      }
      return handle;
    };
    syncBuiltinESMExports();
    try { await assert.rejects(app.saveOnboarding(edited, undefined, null), /setup drive full/); }
    finally { fs.open = open; syncBuiltinESMExports(); }
    assert.ok(old.equals(await fs.readFile(path.join(root, 'onboarding-new.json'))));
    await app.close();
    app = new SeedHostApplication(root, identity, { groupHandbackCheckMs: 0 });
    await app.open();
    assert.deepEqual((await app.getState()).newServerOnboarding.draft, original.draft);
    await app.saveOnboarding(edited, undefined, null);
    const state = await app.getState();
    assert.deepEqual(state.newServerOnboarding.draft, edited.draft);
    assert.equal(state.servers.length, 0);
    assert.deepEqual((await fs.readdir(root)).filter(file => /^onboarding-.*\.tmp$/.test(file)), []);
  });
}
