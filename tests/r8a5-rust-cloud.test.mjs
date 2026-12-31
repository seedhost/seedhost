// R8 A5: the Cloud restore of a Rust backup names the new library entry from the server's own hostname.
// The name is later sent to the service (URI-encoded) and shown in the library, so it must stay well-formed.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { defaultRustConfig, writeRustConfig } from '../dist/src/core/rust-config.js';

for (const [mode, hostname] of [['ends exactly before the emoji', 'H'.repeat(71) + '🌲 Lake'], ['cuts through the emoji', 'H'.repeat(71) + '🌲🌲 Lake'], ['plain long name', 'H'.repeat(90)]]) {
  test(`Rust Cloud restore keeps a well-formed library name when the hostname ${mode}`, async t => {
    const root = await mkdtemp(path.join(process.env.TMPDIR, 'r8a5-rust-name-'));
    const cloud = path.join(root, 'portable');
    let app;
    t.after(async () => { try { await app?.close(); } finally { await rm(root, { recursive: true, force: true, maxRetries: 6 }); } });
    await writeRustConfig(cloud, defaultRustConfig({ hostname, identity: 'port_A', seed: 1, modFramework: 'vanilla' }));
    const open = async () => {
      await app?.close();
      app = new SeedHostApplication(path.join(root, 'profile'), await createIdentity(), { groupHandbackCheckMs: 0 });
      await app.open();
    };
    await open();
    const { serverId } = await app.restoreRustCloudBackup(cloud);
    await open();
    const entry = (await app.getState()).servers.find(server => server.id === serverId);
    t.diagnostic(`name length=${entry.name.length}, well-formed=${entry.name.isWellFormed()}`);
    assert.equal(entry.name.isWellFormed(), true, 'a half emoji in a name makes every later Cloud upload of this world fail');
    assert.ok(entry.name.length <= 80);
    assert.ok(entry.name.endsWith('(Cloud)'));
  });
}
