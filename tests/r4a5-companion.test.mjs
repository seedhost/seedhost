import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { copyClosedWorld, copyServerSideMods, forgetWorldHandoff, parseWorldHandoffLink, readWorldHandoff } from '../dist/src/core/world-handoff.js';
import { modJar, jarBytes } from './fabric-fixtures.mjs';

async function incoming(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'fabric-profile-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const worldDir = path.join(root, 'saves/A'), inbox = path.join(root, 'world-handoff');
  const jar = path.join(root, 'tools.jar'), out = path.join(root, 'server/mods');
  await fs.mkdir(worldDir, { recursive: true });
  await fs.mkdir(inbox);
  await fs.writeFile(path.join(worldDir, 'level.dat'), 'world A');
  const version = n => modJar(root, { id: 'tools', name: 'Tools', version: `${n}.0.0`, depends: { minecraft: '26.4' } });
  await fs.writeFile(jar, await version(1));
  const send = async () => {
    const token = randomUUID();
    const request = path.join(inbox, token + '.json');
    await fs.writeFile(request + '.tmp', JSON.stringify({ format: 1, createdAt: Date.now(), worldDir, worldName: 'World A', gameVersion: '26.4', loader: 'fabric', mods: [jar], gameMode: 'creative', difficulty: 'normal', hardcore: false }));
    await fs.rename(request + '.tmp', request);
    return token;
  };
  const replace = async () => {
    const old = await fs.stat(jar);
    await fs.rename(jar, jar + '.old');
    await fs.writeFile(jar, await version(2));
    await fs.utimes(jar, old.atime, old.mtime);
  };
  return { root, worldDir, inbox, jar, out, send, replace };
}

// Exercise the compiled preview and submit logic. Nothing starts and no license is accepted.
for (const change of ['same path update', 'removed', 'missing restored', 'unchanged']) {
  test(`pending Minecraft link: ${change} before confirmation`, async t => {
    const f = await incoming(t);
    const token = await f.send();
    if (change === 'missing restored') await fs.rename(f.jar, f.jar + '.backup');
    const main = await fs.readFile('dist/apps/desktop/main.js', 'utf8');
    const start = main.indexOf('/** The singleplayer world'), end = main.indexOf('function captureProtocolDeepLink(', start);
    assert.ok(start > 0 && end > start);
    const calls = [];
    const deps = { handoffDir: f.inbox, path, readWorldHandoff, forgetWorldHandoff, lstat: fs.lstat, window: null,
      backend: { async importSingleplayerWorld(world, input) { assert.equal(input.eulaAccepted, false); calls.push(world.id); } } };
    const queue = new Function(...Object.keys(deps), main.slice(start, end) + `
      return { arrive: token => queuedWorldHandoffs.set(token, { busy:false }), preview:worldHandoffView, submit:importPreviewedWorld };`)(...Object.values(deps));
    queue.arrive(parseWorldHandoffLink(`seedhost://import-world?id=${token}&path=ignored`));
    assert.equal((await queue.preview()).name, 'World A');
    if (change === 'same path update') await f.replace();
    if (change === 'removed') await fs.rm(f.jar);
    if (change === 'missing restored') await fs.rename(f.jar + '.backup', f.jar);
    const submit = id => queue.submit(id, 'World A', false);
    if (change === 'unchanged') {
      await submit(token);
      assert.deepEqual(calls, [token]);
    } else {
      await assert.rejects(submit(token), /changed.*Minecraft/i);
      assert.deepEqual(calls, []);
      assert.match((await queue.preview()).error, /changed/i);
      const fresh = await f.send();
      queue.arrive(fresh);
      assert.equal((await queue.preview()).token, fresh);
      await submit(fresh);
      assert.deepEqual(calls, [fresh]);
    }
    assert.equal(await fs.readFile(path.join(f.worldDir, 'level.dat'), 'utf8'), 'world A');
  });
}

for (const change of ['replaced', 'deleted']) {
  test(`mod ${change} while the server downloads must not change the agreed pack`, async t => {
    const f = await incoming(t);
    const world = await readWorldHandoff(f.inbox, await f.send());
    if (change === 'replaced') await f.replace(); else await fs.rm(f.jar);
    await assert.rejects(copyServerSideMods(world.mods, f.out, world), /tools.jar.*changed/i);
    const retry = await readWorldHandoff(f.inbox, await f.send());
    const result = await copyServerSideMods(retry.mods, f.out, retry);
    assert.deepEqual(result.missing, change === 'deleted' ? ['tools.jar'] : []);
    assert.equal(result.copied, change === 'deleted' ? 0 : 1);
  });
}

for (const type of ['truncated', 'quilt', 'wrong release', 'standalone server', 'dual loader']) {
  test(`Fabric mods from a launcher: ${type}`, async t => {
    const f = await incoming(t);
    const quilt = { 'quilt.mod.json': JSON.stringify({ quilt_loader: { id: 'tools', version: '2.0' } }) };
    const fabric = { 'fabric.mod.json': JSON.stringify({ schemaVersion: 1, id: 'tools', version: '2.0' }) };
    const bytes = type === 'truncated' ? Buffer.from('PK') : type === 'wrong release'
      ? await modJar(f.root, { id: 'tools', name: 'Tools', depends: { minecraft: '1.19.2' } })
      : await jarBytes(f.root, type === 'quilt' ? quilt : type === 'dual loader' ? { ...quilt, ...fabric } : { 'version.json': '{"id":"26.4"}' });
    await fs.writeFile(f.jar, bytes);
    const world = await readWorldHandoff(f.inbox, await f.send());
    const result = copyServerSideMods(world.mods, f.out, world);
    if (type === 'dual loader') assert.equal((await result).copied, 1);
    else await assert.rejects(result, /tools.jar.*(Fabric|launcher|Minecraft|damaged)/i);
    assert.deepEqual(await fs.readFile(f.jar), bytes);
  });
}

test('busy launcher storage does not downgrade to a missing-mod warning', async t => {
  const f = await incoming(t);
  const stat = fs.lstat;
  fs.lstat = async (file, ...args) => {
    if (file === f.jar) throw Object.assign(Error('busy'), { code: 'EBUSY' });
    return stat(file, ...args);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(copyServerSideMods([f.jar], f.out), /busy|launcher/i); }
  finally { fs.lstat = stat; syncBuiltinESMExports(); }
  assert.equal((await copyServerSideMods([f.jar], f.out)).copied, 1);
});

for (const mode of ['occupied', 'redirected']) {
  test(`preserve unrelated mods: ${mode} destination`, async t => {
    const f = await incoming(t);
    const other = mode === 'occupied' ? f.out : path.join(f.root, 'other');
    await fs.mkdir(path.dirname(f.out), { recursive: true });
    await fs.mkdir(other);
    if (mode === 'redirected') await fs.symlink(other, f.out, 'junction');
    await fs.writeFile(path.join(other, 'tools.jar'), 'other world');
    await fs.writeFile(path.join(other, 'hud.jar'), await modJar(f.root, { id: 'hud', environment: 'client' }));
    const result = await copyServerSideMods([f.jar], f.out).then(() => null, e => e);
    assert.equal(await fs.readFile(path.join(other, 'tools.jar'), 'utf8'), 'other world');
    assert.deepEqual((await fs.readdir(other)).sort(), ['hud.jar', 'tools.jar']);
    assert.match(result.message, /folder|changed|empty/i);
  });
}

for (const payload of ['broken', 'legacy']) {
  test(`Fabric descriptor: ${payload === 'legacy' ? 'accept a valid older schema' : 'refuse unreadable JSON'}`, async t => {
    const f = await incoming(t);
    const bytes = await jarBytes(f.root, { 'fabric.mod.json': payload === 'broken' ? '{' : '{"id":"tools","version":"1.0"}' });
    await fs.writeFile(f.jar, bytes);
    const copying = copyServerSideMods([f.jar], f.out);
    if (payload === 'broken') await assert.rejects(copying, /readable Fabric mod|launcher/i);
    else assert.equal((await copying).copied, 1);
  });
}

test('the first preview rejects a newer mod installed after the game handed over its list', async t => {
  const f = await incoming(t);
  const token = await f.send();
  await f.replace();
  const updated = new Date(Date.now() + 5000);
  await fs.utimes(f.jar, updated, updated);
  await assert.rejects(readWorldHandoff(f.inbox, token), /changed.*Minecraft/i);
  await fs.utimes(f.jar, new Date(), new Date());
  assert.equal((await readWorldHandoff(f.inbox, await f.send())).mods.length, 1);
});

test('a save restored during the initial session lock check does not become the agreed map', async t => {
  const f = await incoming(t);
  const world = await readWorldHandoff(f.inbox, await f.send());
  const original = fs.open;
  const target = path.join(f.root, 'copy');
  let switched = false;
  fs.open = async (name, ...args) => {
    if (!switched && name === path.join(f.worldDir, 'session.lock')) {
      switched = true;
      await fs.rename(f.worldDir, f.worldDir + '-old');
      await fs.mkdir(f.worldDir);
      await fs.writeFile(path.join(f.worldDir, 'level.dat'), 'world B');
    }
    return original(name, ...args);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(copyClosedWorld(world.worldDir, target), /changed|open/i); }
  finally { fs.open = original; syncBuiltinESMExports(); }
  assert.equal(switched, true);
  assert.equal(await fs.readFile(path.join(f.worldDir + '-old', 'level.dat'), 'utf8'), 'world A');
  assert.equal(await fs.readFile(path.join(f.worldDir, 'level.dat'), 'utf8'), 'world B');
});
