import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { detectServer, resolveImportTarget } from '../dist/src/core/server-zip.js';
import { versionJar } from './zip-fixture.mjs';

async function folder(t, files) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'import-current-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, data] of Object.entries(files)) {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data);
  }
  return root;
}

for (const file of ['versions/1.21.1/server-1.21.1.jar', '.fabric/server/1.21.1-server.jar', 'cache/mojang_1.21.1.jar']) {
  test(`choosing ${file} imports the complete server, not a new world from its cache`, async t => {
    const root = await folder(t, {
      'server.properties': 'level-name=season-two', 'season-two/level.dat': 'existing map',
      'paper-1.21.1-9.jar': versionJar('1.21.1'), [file]: versionJar('1.21.1'),
    });
    const target = await resolveImportTarget(path.join(root, file));
    assert.equal(target.path, root);
    assert.equal((await detectServer(target.path, 'folder')).loader, 'paper');
    assert.equal(await readFile(path.join(target.path, 'season-two/level.dat'), 'utf8'), 'existing map');
  });
}

test('choosing a file in a nested incomplete server never switches to an unrelated outer server', async t => {
  const root = await folder(t, {
    'server.properties': 'level-name=outer', 'server.jar': versionJar('1.21.1'),
    'backup/server.properties': 'level-name=previous', 'backup/previous/level.dat': 'previous map',
  });
  const target = await resolveImportTarget(path.join(root, 'backup/previous/level.dat'));
  assert.equal(target.path, path.join(root, 'backup'));
  await assert.rejects(detectServer(target.path, 'folder'), /No server .jar found/);
});

const forge = 'libraries/net/minecraftforge/forge/1.20.1-47.3.0';
const argsFile = process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt';
for (const other of ['libraries/net/minecraftforge/forge/1.21.1-52.0.1', 'libraries/net/neoforged/neoforge/21.1.77']) {
  test(`a Forge launch script beats stale ${other} argument files`, async t => {
    const root = await folder(t, {
      'run.bat': `@echo off\r\njava @user_jvm_args.txt @${forge.replaceAll('/', '\\')}\\win_args.txt %*`,
      'run.sh': `#!/bin/sh\njava @user_jvm_args.txt @${forge}/unix_args.txt "$@"`,
      'backup.bat': `echo java @${other}/win_args.txt\r\ncopy @${other}/win_args.txt old`,
      [`${forge}/win_args.txt`]: 'current windows', [`${forge}/unix_args.txt`]: 'current unix',
      [`${other}/${argsFile}`]: 'stale', 'mods/marker.jar': 'current',
    });
    const expected = { loader: 'forge', gameVersion: '1.20.1', args: [`@${forge}/${argsFile}`, 'nogui'], mods: 1 };
    assert.deepEqual(await detectServer(root, 'folder'), expected);
    assert.deepEqual(await detectServer(root, 'zip'), expected);
    assert.equal(await readFile(path.join(root, other, argsFile), 'utf8'), 'stale');
  });
}

test('a missing launcher reference is never used as a path or substituted for installed files', async t => {
  const root = await folder(t, {
    'run.bat': 'java @libraries/net/neoforged/neoforge/21.1.77/win_args.txt',
    [`${forge}/${argsFile}`]: 'installed',
  });
  assert.deepEqual((await detectServer(root, 'folder')).args, [`@${forge}/${argsFile}`, 'nogui']);
});

test('a plugin EULA alone does not hide the surrounding complete server', async t => {
  const root = await folder(t, {
    'server.properties': 'level-name=main', 'server.jar': versionJar('1.21.1'),
    'plugins/custom/eula.txt': 'plugin notice', 'plugins/custom/readme.txt': 'notes',
  });
  const target = await resolveImportTarget(path.join(root, 'plugins/custom/readme.txt'));
  assert.equal(target.path, root);
});
