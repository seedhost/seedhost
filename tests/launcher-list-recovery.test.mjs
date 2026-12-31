import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs, { mkdtemp, mkdir, readFile, writeFile, rm, readdir, link, stat } from 'node:fs/promises';
const local = file => import('../' + file);
const core = name => local(`dist/src/core/${name}.js`);
const { randomUUID } = await import('node:crypto');
const { syncBuiltinESMExports } = await import('node:module');
const { launcherEnvironment } = await core('launchers');
const { PACK_MARKER, markerData, syncLauncherPack, reconcileLauncherList } = await core('launcher-sync');
const { readServerList, withServer } = await core('server-list-file');
for (const failRestore of [false, true]) {
  test(`generated list retains linkage after primary rename fault, restore fault=${failRestore}`, async t => {
    const home = await mkdtemp(path.join(process.env.TMPDIR, 'server-list-'));
    t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
    const host = launcherEnvironment({ platform: 'win32', home, cores: 8, totalMiB: 16384, env: { APPDATA: home, LOCALAPPDATA: home }, isRunning: async () => false, open: async () => { throw Error('not allowed'); } });
    const instance = 'Hills', id = randomUUID();
    const folder = path.join(home, 'ModrinthApp', 'profiles', instance);
    const dir = path.join(home, 'ModrinthApp', 'synced-options', 'servers', 'generated', 'local_' + randomUUID());
    const file = path.join(folder, 'servers.dat'), mirror = path.join(dir, 'servers.dat');
    for (const d of [dir, path.dirname(path.join(folder, PACK_MARKER))]) await mkdir(d, { recursive: true });
    const want = { serverName: 'Hills', address: 'next.example', gameVersion: '26.3', loader: 'fabric', loaderVersion: '0.20.1', files: [] };
    const pack = { ...want, id, serverId: 'one', launcher: 'modrinth', instance, addedAt: Date.now(), found: false, files: {}, address: 'old.example', signature: null, syncedAt: null, problem: null };
    await writeFile(path.join(folder, PACK_MARKER), markerData(id));
    await writeFile(file, withServer(withServer(null, { name: 'Friend', address: 'friend.example' }), { name: 'Hills', address: pack.address }));
    await link(file, mirror);
    const observe = async (label, state) => {
      const a = await stat(file, { bigint: true }), b = await stat(mirror, { bigint: true });
      const read = async f => readServerList(await readFile(f)).map(x => x.ip);
      const result = { label, failRestore, sameInode: a.ino === b.ino, primary: await read(file), generated: await read(mirror), problem: state.problem, signature: state.signature, files: await readdir(folder) };
      console.log(JSON.stringify(result));
      for (const list of [result.primary, result.generated]) assert.ok(list.includes('friend.example'));
      return result;
    };
    const { rename } = fs;
    let attempts = 0;
    fs.rename = async (from, to, ...rest) => {
      if (to === file || (failRestore && to === mirror && from.endsWith('.old'))) {
        attempts++; throw Object.assign(new Error('Synthetic rename failure'), { code: 'EIO' });
      }
      return rename(from, to, ...rest);
    };
    syncBuiltinESMExports();
    let result;
    try { result = await syncLauncherPack(pack, want, 'first', host); }
    finally { fs.rename = rename; syncBuiltinESMExports(); }
    assert.equal(attempts, failRestore ? 2 : 1);
    assert.ok(result.pack.problem);
    await observe('after fault', result.pack);
    const retry = await syncLauncherPack(result.pack, want, 'retry', host);
    await observe('after retry', retry.pack);
    const next = await syncLauncherPack(retry.pack, { ...want, address: 'third.example' }, 'third', host);
    const state = await observe('next address', next.pack);
    assert.ok(state.problem || (state.sameInode && state.generated.includes('third.example')), 'must not report success with a stale generated list');
  });
}

test('repair of a stale generated address preserves a friend added while backing up the list', async t => {
  const home = await mkdtemp(path.join(process.env.TMPDIR, 'server-list-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
  const host = launcherEnvironment({ platform: 'win32', home, cores: 8, totalMiB: 16384, env: { APPDATA: home, LOCALAPPDATA: home }, isRunning: async () => false, open: async () => { throw Error('not allowed'); } });
  const instance = 'Hills', id = randomUUID();
  const folder = path.join(home, 'ModrinthApp', 'profiles', instance);
  const dir = path.join(home, 'ModrinthApp', 'synced-options', 'servers', 'generated', 'local_' + randomUUID());
  const file = path.join(folder, 'servers.dat'), mirror = path.join(dir, 'servers.dat');
  for (const d of [dir, path.dirname(path.join(folder, PACK_MARKER))]) await mkdir(d, { recursive: true });
  const importedEntry = { name: 'Hills', address: 'old.example' };
  const pack = { id, instance, launcher: 'modrinth', serverId: 'one', serverName: 'Hills', address: 'next.example', ownsAddress: true, importedEntry };
  await writeFile(path.join(folder, PACK_MARKER), markerData(id));
  await writeFile(file, withServer(null, importedEntry));
  await link(file, mirror);
  const { link: original } = fs;
  let wrote = false;
  fs.link = async (from, to) => {
    await original(from, to);
    if (from === file && to.endsWith('.old')) {
      await writeFile(mirror, withServer(await readFile(mirror), { name: 'New friend', address: 'late.example' }));
      wrote = true;
    }
  };
  syncBuiltinESMExports();
  let result;
  try { result = await reconcileLauncherList(pack, host).catch(error => error.message); }
  finally { fs.link = original; syncBuiltinESMExports(); }
  assert.equal(wrote, true);
  const list = async f => readServerList(await readFile(f)).map(row => row.ip);
  console.log(JSON.stringify({ result, primary: await list(file), mirror: await list(mirror), files: await readdir(folder) }));
  assert.ok((await list(file)).includes('late.example'), 'the user edit was lost');
  await reconcileLauncherList(pack, host);
  assert.deepEqual((await list(mirror)).sort(), ['late.example','next.example']);
  assert.equal((await stat(file)).nlink, 2);
});
