import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const core = name => import(`../dist/src/core/${name}.js`);
const { SeedHostApplication } = await core('application');
const { createIdentity } = await core('peer-transport');
const { createSnapshot, materializeSnapshot } = await core('snapshots');

import os from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
const { uploadServerSnapshotToCloud, downloadCloudSnapshotToFolder } = await core('cloud-sync');
const js = await fs.readFile('dist/apps/desktop/main.js', 'utf8');
const code = js.split(`case 'cloudSyncRestore':`)[1].split(`case 'cloudSyncDelete':`)[0];

for (const mode of ['normal', 'switch', 'copy fails', 'canceled account', 'foreign runtime', 'corrupt metadata', 'switch at destination', 'switch at last good', 'late damage']) {
  test(`Rust Cloud Restore must not overwrite another world or leave a ghost entry: ${mode}`, async t => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'a4-rust-cloud-'));
    const identity = await createIdentity();
    const newApp = () => new SeedHostApplication(root, identity, { groupHandbackCheckMs: 0 });
    let backend = newApp();
    t.after(async () => { await backend.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
    await backend.open();
    const save = dir => path.join(dir, 'server', 'seedhost', 'map.sav');
    await backend.createRustServer({ name: 'Source A', installNow: false, seed: 321 });
    await fs.writeFile(save((await backend.getState()).server.serverDir), 'source A');
    await backend.createSnapshot();
    const source = (await backend.getState()).server;
    // A legacy archive may contain material outside the portable save set. Never publish it as a managed runtime.
    let revision = source.snapshotId;
    if (mode === 'foreign runtime' || mode === 'corrupt metadata') {
      const legacy = path.join(root, 'legacy');
      await materializeSnapshot(source.storeDir, revision, legacy);
      if (mode === 'foreign runtime') {
        await fs.writeFile(path.join(legacy, process.platform === 'win32' ? 'RustDedicated.exe' : 'RustDedicated'), 'unwanted file');
        await fs.writeFile(path.join(legacy, 'unrelated.txt'), 'not portable');
      } else {
        const file = path.join(legacy, 'seedhost-rust.json');
        const raw = JSON.parse(await fs.readFile(file, 'utf8'));
        await fs.writeFile(file, JSON.stringify({ ...raw, version: 99 }));
      }
      revision = (await createSnapshot(legacy, source.storeDir, null)).id;
    }
    const key = randomBytes(32);
    let sealed;
    const premiumClient = {
      accountGeneration: 0, keyReads: 0,
      async getSessionInfo() { return { signedIn: true, username: 'local', baseUrl: 'fixture' }; },
      async listCloudSnapshots() {
        return { snapshots: [{ id: revision, game: 'rust', sha256: createHash('sha256').update(sealed).digest('hex') }] };
      },
      async getOrCreateSyncKey() { this.keyReads++; return key; },
      async uploadCloudSnapshot(meta, archive) {
        sealed = await fs.readFile(archive);
        return { snapshot: meta, usedBytes: sealed.length, quotaBytes: 1e6 };
      },
      async downloadCloudSnapshot(id, file) {
        await fs.writeFile(file, sealed);
        if (mode === 'canceled account') this.accountGeneration++;
        return { game: 'rust', encrypted: true, sha256: createHash('sha256').update(sealed).digest('hex') };
      },
    };
    await uploadServerSnapshotToCloud({ client: premiumClient, serverId: source.id, serverName: source.name, game: 'rust', storeDir: source.storeDir, snapshotId: revision });
    await backend.createRustServer({ name: 'Unrelated B', installNow: false, seed: 987 });
    const B = (await backend.getState()).server;
    await fs.writeFile(save(B.serverDir), 'unrelated B');
    await backend.createSnapshot();
    const revisionB = (await backend.getState()).server.snapshotId;
    const getState = backend.getState.bind(backend);
    let switched = false;
    backend.getState = async () => {
      if (mode === 'switch' && !switched && backend.saved.servers.length === 3) {
        switched = true;
        await backend.selectServer(B.id);
      }
      return getState();
    };
    const cp = async (...args) => {
      if (mode === 'copy fails') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return fs.cp(...args);
    };
    const args = { path, os, mkdtemp: fs.mkdtemp, readFile: fs.readFile, cp, rm: fs.rm, backend, premiumClient, p: { cloudSnapshotId: revision }, downloadCloudSnapshotToFolder };
    const handler = new (async () => {}).constructor(...Object.keys(args), code);
    // Before the fix, only the IPC case used cp. An import through the snapshot store publishes
    // the verified staging directory with a rename; exercise that boundary with the same fault.
    const rename = fs.rename;
    let copyFault = false;
    fs.rename = async (from, to) => {
      if (mode === 'copy fails' && path.basename(from).startsWith('.seedhost-staging-') && path.dirname(to) === path.join(root, 'managed', 'servers')) {
        copyFault = true;
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
      if (mode === 'switch at destination' && path.dirname(to) === path.join(root, 'managed', 'servers')) premiumClient.accountGeneration++;
      if (to === path.join(root, 'state.last-good.json')) {
        if (mode === 'switch at last good') premiumClient.accountGeneration++;
        if (mode === 'late damage') {
          const library = JSON.parse(await fs.readFile(from, 'utf8'));
          if (library.servers.length === 3) await fs.writeFile(save(library.servers[2].serverDir), 'broken A');
        }
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    let result;
    try { result = await handler(...Object.values(args)).catch(error => error); }
    finally { fs.rename = rename; syncBuiltinESMExports(); }
    if (result.restored) {
      // No selection lookup should be necessary after publication. Also try switching immediately on success.
      await backend.selectServer(B.id);
    }
    await backend.close(); backend = newApp(); await backend.open();
    const { servers } = await backend.getState();
    const bBytes = await fs.readFile(save(B.serverDir), 'utf8');
    t.diagnostic(`restored=${result.restored}, error=${result.message}, switched=${switched}, library size=${servers.length}, B marker=${bBytes}`);
    assert.equal(bBytes, 'unrelated B');
    await backend.selectServer(B.id);
    assert.equal((await backend.getState()).server.snapshotId, revisionB);
    if (mode === 'copy fails') {
      assert.match(result.message, /disk full/);
      assert.equal(servers.length, 2);
      assert.ok(copyFault, 'the destination fault occurred before publication');
    } else if (mode === 'late damage') {
      assert.match(result.message ?? '', /backup|restored|changed/i);
      assert.equal(servers.length, 2);
    } else if (mode === 'switch at destination' || mode === 'switch at last good') {
      assert.match(result.message ?? '', /account changed/i);
      assert.equal(servers.length, 2);
    } else if (mode === 'canceled account') {
      assert.match(result.message ?? '', /account changed/i);
      assert.equal(premiumClient.keyReads, 1, 'only the first account’s upload key was requested');
      assert.equal(servers.length, 2);
    } else if (mode === 'corrupt metadata') {
      assert.match(result.message ?? '', /configuration/i);
      assert.equal(servers.length, 2);
    } else {
      assert.equal(servers.length, 3);
      assert.equal(result.restored, true);
      await backend.selectServer(result.serverId);
      const restored = (await backend.getState()).server;
      assert.equal(await fs.readFile(save(restored.serverDir), 'utf8'), 'source A');
      assert.equal(restored.game, 'rust');
      assert.equal(restored.rust.runtimeInstalled, false);
      await assert.rejects(fs.access(path.join(restored.serverDir, 'unrelated.txt')), {code:'ENOENT'});
      assert.equal(restored.rust.config.seed, 321);
      assert.equal(path.dirname(restored.profile.executable), restored.serverDir);
      assert.equal((await backend.ledger().status()).snapshotId, restored.snapshotId);
      const fresh = path.join(root, 'fresh');
      await materializeSnapshot(restored.storeDir, restored.snapshotId, fresh);
      assert.equal(await fs.readFile(save(fresh), 'utf8'), 'source A');
    }
  });
}
