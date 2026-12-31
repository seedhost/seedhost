import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtemp, readFile, rm, writeFile, mkdir, readdir } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { readRustConfig, RUST_CONFIG_FILE } from '../dist/src/core/rust-config.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'r5a2-restore-'));
  const identity = await createIdentity();
  let app;
  const reopen = async () => {
    await app?.close();
    app = new SeedHostApplication(root, identity, { groupHandbackCheckMs: 0 });
    await app.open();
    return app;
  };
  t.after(async () => {
    try { await app?.close(); } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
  });
  await reopen();
  const { serverId } = await app.createRustServer({ name: 'Delta', seed: 19, installNow: false, modFramework: 'oxide' });
  const { serverDir } = (await app.getState()).server;
  const files = ['server/seedhost/delta.sav', 'server/seedhost/player.blueprints.5.db', 'oxide/data/user.json'];
  const at = name => path.join(serverDir, name);
  const record = async revision => {
    for (const file of files) {
      await mkdir(path.dirname(at(file)), { recursive: true });
      await writeFile(at(file), JSON.stringify({ file, revision }));
    }
  };
  const check = async revision => {
    assert.equal((await readRustConfig(serverDir))?.seed, revision);
    for (const file of files) assert.equal(JSON.parse(await readFile(at(file), 'utf8')).revision, revision);
    assert.equal(await readFile(at('runtime.bin'), 'utf8'), 'local');
  };
  await record(19);
  await app.createSnapshot();
  const snapshot = (await app.getState()).server.snapshotId;
  await record(23);
  await app.updateRustConfig(serverId, { seed: 23 });
  await writeFile(at('runtime.bin'), 'local');
  return { app, snapshot, at, serverDir, reopen, check };
}

for (const direction of ['old', 'new']) for (const part of ['server', 'oxide', RUST_CONFIG_FILE]) {
  test(`ambiguous restore move (${direction} ${part}) keeps the previous world and permits retry`, async t => {
    const f = await fixture(t);
    const rename = fs.rename;
    let fired = false;
    fs.rename = async (from, to) => {
      await rename(from, to);
      const [current, staged] = direction === 'old' ? [from, to] : [to, from];
      if (!fired && current === f.at(part) && path.basename(path.dirname(staged)) === direction) {
        fired = true;
        throw Object.assign(Error('interrupted root swap'), { code: 'EIO' });
      }
    };
    syncBuiltinESMExports();
    try { await assert.rejects(f.app.restoreSnapshot(f.snapshot), /interrupted/i); }
    finally { fs.rename = rename; syncBuiltinESMExports(); }
    assert.ok(fired);
    const reopened = await f.reopen();
    await f.check(23);
    assert.ok(!(await readdir(f.serverDir)).some(name => name.startsWith('.seedhost-rust-restore-')));
    await reopened.restoreSnapshot(f.snapshot);
    await f.check(19);
  });
}

for (const fault of ['missing', 'same size']) {
  test(`a ${fault} staged database fault cannot silently publish a partial restore`, async t => {
    const f = await fixture(t);
    const rename = fs.rename;
    let fired = false;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (!fired && from === f.at('server') && path.basename(path.dirname(to)) === 'old') {
        fired = true;
        const staged = path.join(to, '../../new/server/seedhost/player.blueprints.5.db');
        if (fault === 'missing') await rm(staged);
        else {
          const bytes = await readFile(staged);
          bytes[0] ^= 1;
          await writeFile(staged, bytes);
        }
      }
    };
    syncBuiltinESMExports();
    let result;
    try { result = await f.app.restoreSnapshot(f.snapshot).then(() => 'success', e => e.message); }
    finally { fs.rename = rename; syncBuiltinESMExports(); }
    assert.ok(fired);
    const reopened = await f.reopen();
    const db = await readFile(f.at('server/seedhost/player.blueprints.5.db')).catch(e => { if (e.code !== 'ENOENT') throw e; return null; });
    assert.deepEqual({ success: result === 'success', present: !!db, valid: db?.[0] === 123 }, { success: false, present: true, valid: true });
    await f.check(23);
    await reopened.restoreSnapshot(f.snapshot);
    await f.check(19);
  });
}

for (const outcome of ['acknowledgement lost', 'next move failed', 'next move pending']) {
  test(`restore never overwrites a newly recreated admin file (${outcome})`, async t => {
    const f = await fixture(t);
    const json = f.at(RUST_CONFIG_FILE);
    const independent = JSON.parse(await readFile(json, 'utf8'));
    independent.config.hostname = 'Operator copy';
    const rename = fs.rename;
    let fired = false;
    fs.rename = async (from, to) => {
      if (to === json && path.basename(path.dirname(from)) === 'new' && outcome === 'next move failed') {
        throw Object.assign(Error('activation interrupted'), { code: 'EIO' });
      }
      await rename(from, to);
      if (!fired && from === json && path.basename(path.dirname(to)) === 'old') {
        fired = true;
        await writeFile(json, JSON.stringify(independent));
        if (outcome === 'acknowledgement lost') throw Object.assign(Error('stage interrupted'), { code: 'EIO' });
      }
    };
    syncBuiltinESMExports();
    let message;
    try { message = await f.app.restoreSnapshot(f.snapshot).then(() => 'published', e => e.message); }
    finally { fs.rename = rename; syncBuiltinESMExports(); }
    assert.ok(fired);
    const stage = (await readdir(f.serverDir)).find(name => name.startsWith('.seedhost-rust-restore-'));
    const current = await readRustConfig(f.serverDir);
    assert.deepEqual([!!stage, current.hostname, current.seed], [true, 'Operator copy', 23]);
    assert.ok(message.includes(stage));
    assert.equal((await readRustConfig(path.join(f.serverDir, stage, 'old'))).hostname, 'Delta');
    await f.check(23);
  });
}
