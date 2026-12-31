import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { applyPreparedServerUpgrade } from '../dist/src/core/server-upgrade.js';

const profile = { executable: process.execPath, args: ['-Xmx3G', '-jar', 'server.jar', 'nogui'], startTimeoutSeconds: 180, stopTimeoutSeconds: 90 };

for (const fault of ['index rename', 'invalid profile', 'old launcher stat']) {
  test(`an upgrade with ${fault} failure leaves the old launcher intact and retryable`, async t => {
    const root = await mkdtemp(path.join(process.env.TMPDIR, 'server-upgrade-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const server = path.join(root, 'world'), sourceDir = path.join(root, 'incoming');
    for (const dir of [server, sourceDir]) {
      await mkdir(path.join(dir, 'libraries'), { recursive: true });
      const value = dir === server ? 'original' : 'replacement';
      await writeFile(path.join(dir, 'server.jar'), value);
      await writeFile(path.join(dir, 'libraries', 'lib.jar'), value);
    }
    const index = path.join(server, 'seedhost-mods.json');
    const saved = JSON.stringify({ version: 1, mods: [], target: null });
    await writeFile(index, saved);
    await writeFile(path.join(server, 'server.properties'), 'motd=keep');
    const prepared = { sourceDir, loader: 'paper', gameVersion: '1.21.4', profile: { ...profile, args: ['-Xmx1G', '-jar', 'server.jar', 'nogui'] } };
    const { rename, lstat } = fs;
    if (fault === 'index rename') fs.rename = async (from, to, ...rest) => {
      if (to === index) throw Object.assign(new Error('Cannot replace index'), { code: 'EIO' });
      return rename(from, to, ...rest);
    };
    if (fault === 'old launcher stat') fs.lstat = async (file, ...rest) => {
      if (file === path.join(server, 'server.jar')) throw Object.assign(new Error('Cannot inspect original'), { code: 'EIO' });
      return lstat(file, ...rest);
    };
    syncBuiltinESMExports();
    try {
      const candidate = fault === 'invalid profile' ? { ...prepared, profile: { ...profile, executable: '' } } : prepared;
      await assert.rejects(applyPreparedServerUpgrade(server, profile, candidate),
        fault === 'invalid profile' ? /executable|profile|command/i : /Cannot replace index|Cannot inspect original/);
    } finally { fs.rename = rename; fs.lstat = lstat; syncBuiltinESMExports(); }
    assert.equal(await readFile(path.join(server, 'server.jar'), 'utf8'), 'original');
    assert.equal(await readFile(path.join(server, 'libraries', 'lib.jar'), 'utf8'), 'original');
    assert.equal(await readFile(index, 'utf8'), saved);
    assert.deepEqual((await readdir(server)).sort(), ['libraries', 'seedhost-mods.json', 'server.jar', 'server.properties']);
    const result = await applyPreparedServerUpgrade(server, profile, prepared);
    assert.deepEqual(result.args, profile.args);
    assert.equal(await readFile(path.join(server, 'server.jar'), 'utf8'), 'replacement');
    assert.equal(await readFile(path.join(server, 'server.properties'), 'utf8'), 'motd=keep');
    assert.deepEqual(JSON.parse(await readFile(index, 'utf8')).target, { loader: 'paper', gameVersion: '1.21.4' });
  });
}

test('cleaning up a consumed staging name cannot report failure after an index commit', async t => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'server-index-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const { writeModIndex, readModIndex } = await import('../dist/src/core/mod-index.js');
  const saved = { version: 1, target: { loader: 'paper', gameVersion: '1.21.4' }, mods: [] };
  const original = fs.rm;
  fs.rm = async (file, ...rest) => {
    if (path.basename(file).startsWith('seedhost-mods.json.')) throw Object.assign(new Error('Full disk'), { code: 'EIO' });
    return original(file, ...rest);
  };
  syncBuiltinESMExports();
  try { await writeModIndex(root, saved); }
  finally { fs.rm = original; syncBuiltinESMExports(); }
  assert.deepEqual(await readModIndex(root), saved);
  assert.deepEqual(await readdir(root), ['seedhost-mods.json']);
});

for (const customized of [false, true]) {
  test(`a NeoForge switch preserves an existing user_jvm_args.txt (customized: ${customized})`, async t => {
    const root = await mkdtemp(path.join(process.env.TMPDIR, 'loader-upgrade-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const server = path.join(root, 'world'), sourceDir = path.join(root, 'incoming');
    const name = 'user_jvm_args.txt', settings = '# Saved by me\n-Xmx6G\n';
    const args = `libraries/net/neoforged/neoforge/21.1.1/${process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt'}`;
    await mkdir(server);
    if (customized) await writeFile(path.join(server, name), settings);
    await mkdir(path.dirname(path.join(sourceDir, args)), { recursive: true });
    await writeFile(path.join(sourceDir, args), 'new loader arguments');
    await writeFile(path.join(sourceDir, name), '# loader defaults\n');
    const result = await applyPreparedServerUpgrade(server, profile, {
      sourceDir, loader: 'neoforge', gameVersion: '1.21.1', profile: { ...profile, args: ['-Xmx1G', '@' + args, 'nogui'] },
    });
    assert.equal(await readFile(path.join(server, name), 'utf8'), customized ? settings : '# loader defaults\n');
    assert.equal(await readFile(path.join(server, args), 'utf8'), 'new loader arguments');
    assert.deepEqual(result.args, ['-Xmx3G', '@' + args, 'nogui']);
  });
}
