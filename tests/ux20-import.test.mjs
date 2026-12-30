import { detectServer } from '../dist/src/core/server-zip.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
test('stale Forge library after migration to Paper', async (t) => {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'ux-detect-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'start.bat'), 'java -jar paper-1.21.1.jar nogui');
  for (const file of ['paper-1.21.1.jar', 'minecraft_server.1.20.1.jar', 'eula.txt'])
    await writeFile(path.join(dir, file), '');
  const base = path.join(dir, 'libraries/net/minecraftforge/forge/1.20.1-47.3.0');
  assert.equal((await detectServer(dir, 'folder')).loader, 'paper');
  await mkdir(base, { recursive: true });
  await writeFile(path.join(base, process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt'), '-Xmx2G');
  assert.equal((await detectServer(dir, 'folder')).loader, 'paper');
});

test('active Forge argument-file launch beats a jar mentioned by a backup script', async (t) => {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'ux-forge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const arg = `libraries/net/minecraftforge/forge/1.20.1-47.3.0/${process.platform === 'win32' ? 'win' : 'unix'}_args.txt`;
  await mkdir(path.dirname(path.join(dir, arg)), { recursive: true });
  await writeFile(path.join(dir, arg), '-Xmx2G');
  await writeFile(path.join(dir, 'paper-1.20.1.jar'), 'old jar');
  await writeFile(path.join(dir, 'run.bat'), `java @user_jvm_args.txt @${arg} nogui`);
  assert.equal((await detectServer(dir, 'folder')).loader, 'forge');
  await writeFile(path.join(dir, 'backup.bat'), 'copy paper-1.20.1.jar D:\\backup\\');
  assert.equal((await detectServer(dir, 'folder')).loader, 'forge');
});
