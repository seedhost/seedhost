import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs, { appendFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { defaultRustConfig, readRustConfig, writeRustConfig, RUST_CONFIG_FILE } from '../dist/src/core/rust-config.js';

const fail = () => Object.assign(new Error('simulated directory sync failed'), { code: 'EIO' });
async function fixture(t, existing = true) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'r5a2-pair-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const initial = defaultRustConfig({ hostname: 'Bay', identity: 'bay', seed: 51 });
  const json = path.join(dir, RUST_CONFIG_FILE), cfg = path.join(dir, 'server', 'bay', 'cfg', 'server.cfg');
  if (existing) {
    await writeRustConfig(dir, initial);
    await appendFile(cfg, '// hand edited\r\nserver.stability false\r\n');
  }
  const pair = async () => Promise.all([json, cfg].map(file => readFile(file).catch(e => {
    if (e.code === 'ENOENT') return null;
    throw e;
  })));
  const prior = await pair();
  const save = seed => writeRustConfig(dir, { ...initial, seed });
  const check = async seed => {
    assert.equal((await readRustConfig(dir)).seed, seed);
    const text = await readFile(cfg, 'utf8');
    assert.ok(text.includes(`server.seed ${seed}\n`));
    if (existing) assert.ok(text.endsWith('// hand edited\r\nserver.stability false\r\n'));
  };
  return { dir, json, cfg, pair, prior, save, check };
}

async function withRename(hook, work) {
  const rename = fs.rename;
  fs.rename = (from, to) => hook(from, to, () => rename(from, to));
  syncBuiltinESMExports();
  try { return await work(); } finally { fs.rename = rename; syncBuiltinESMExports(); }
}

for (const existing of [true, false]) for (const part of ['json', 'cfg']) {
  test(`EIO after publishing ${part}: ${existing ? 'restore exact previous files' : 'no partial first save'}`, async t => {
    const f = await fixture(t, existing);
    let fault = false;
    await withRename(async (from, to, rename) => {
      await rename(); // A directory sync can reject after the replacement is already visible.
      if (to === f[part] && !fault) { fault = true; throw fail(); }
    }, () => assert.rejects(f.save(72), /simulated directory sync/));
    assert.ok(fault);
    const after = await f.pair();
    assert.deepEqual(after.map((data, i) => data ? data.equals(f.prior[i] ?? Buffer.alloc(0)) : !f.prior[i]), [true, true]);
    assert.deepEqual((await readdir(f.dir)).filter(name => name.endsWith('.old')), []);
    await f.save(82);
    await f.check(82);
  });
}

test('a second writer between JSON and cfg cannot report success and leave split settings', async t => {
  const f = await fixture(t);
  let nested, ran = false;
  await withRename(async (from, to, rename) => {
    await rename();
    if (!ran && to === f.json) {
      ran = true;
      nested = await f.save(83).then(() => true, e => { assert.match(e.message, /changed|in progress/i); return false; });
    }
  }, async () => {
    const first = await f.save(72).then(() => true, e => { assert.match(e.message, /changed/i); return false; });
    assert.ok(ran);
    assert.notEqual(first, nested);
  });
  await f.check(nested ? 83 : 72);
  await f.save(92);
  await f.check(92);
});

test('a late cfg edit during temporary-file flush survives, JSON rolls back and retry merges the edit', async t => {
  const f = await fixture(t);
  const open = fs.open;
  let edited = false;
  fs.open = async (file, ...args) => {
    const handle = await open(file, ...args);
    if (!edited && file.startsWith(f.cfg + '.') && file.endsWith('.tmp')) {
      edited = true;
      await appendFile(f.cfg, 'server.radiation false\n');
    }
    return handle;
  };
  syncBuiltinESMExports();
  try { await assert.rejects(f.save(72), /changed/i); } finally { fs.open = open; syncBuiltinESMExports(); }
  assert.ok(edited);
  assert.ok((await readFile(f.json)).equals(f.prior[0]));
  assert.ok((await readFile(f.cfg, 'utf8')).includes('server.radiation false'));
  await f.save(84);
  assert.ok((await readFile(f.cfg, 'utf8')).includes('server.radiation false'));
});

test('rollback of a failed cfg publication does not overwrite an independent JSON edit', async t => {
  const f = await fixture(t);
  let edited = false;
  await withRename(async (from, to, rename) => {
    if (!edited && to === f.cfg) {
      edited = true;
      const original = JSON.parse(f.prior[0]);
      original.config.hostname = 'Admin';
      await writeFile(f.json, JSON.stringify(original));
      throw fail();
    }
    return rename();
  }, () => assert.rejects(f.save(72), /changed|simulated directory sync/i));
  assert.ok(edited);
  assert.equal((await readRustConfig(f.dir)).hostname, 'Admin');
  await f.check(51);
});

for (const part of ['json', 'cfg']) {
  test(`a cancelled settings approval while flushing ${part} cannot publish either half`, async t => {
    const f = await fixture(t);
    const initial = await readRustConfig(f.dir);
    const open = fs.open;
    let cancelled = false;
    fs.open = async (file, ...args) => {
      const handle = await open(file, ...args);
      if (file.startsWith(f[part] + '.') && file.endsWith('.tmp')) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { await sync(); cancelled = true; };
      }
      return handle;
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(writeRustConfig(f.dir, { ...initial, seed: 93 }, {
        checkSession() { if (cancelled) throw Error('approval ended'); },
      }), /approval ended/);
    } finally { fs.open = open; syncBuiltinESMExports(); }
    assert.ok(cancelled);
    await f.check(51);
  });
}

test('a lost replacement cannot cause cleanup to destroy the only remaining settings copy', async t => {
  const f = await fixture(t);
  let fired = false;
  const message = await withRename(async (from, to, rename) => {
    await rename();
    if (to === f.json && !fired) {
      fired = true;
      await rm(f.json);
      throw fail();
    }
  }, () => f.save(86).then(() => 'published', e => e.message));
  assert.ok(fired);
  const backup = (await readdir(f.dir)).find(file => file.endsWith('.old'));
  assert.ok(backup && message.includes(backup));
  assert.ok((await readFile(path.join(f.dir, backup))).equals(f.prior[0]));
  assert.ok((await readFile(f.cfg)).equals(f.prior[1]));
});
