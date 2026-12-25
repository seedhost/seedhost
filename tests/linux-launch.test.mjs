import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';

// The Linux launcher when the system blocks the app's sandbox (Ubuntu 23.10 and newer): the app aborts without a
// window, so the launcher says what to do. Stand-in app and dialog programs; no root and no AppArmor.
const linux = process.platform === 'linux';
async function setup(t, { exit = 0, restrict = '1\n' } = {}) {
  const root = await mkdtemp(path.join(process.env.TMPDIR || '/tmp', 'linux-launch-')), dir = path.join(root, 'Seed Host'), bin = path.join(root, 'bin');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(dir); await mkdir(bin);
  const script = async (file, text) => { await writeFile(file, '#!/usr/bin/env bash\n' + text); await chmod(file, 0o755); };
  await copyFile(new URL('../tools/linux-launch.sh', import.meta.url), path.join(dir, 'seedhost-launch.sh')); await chmod(path.join(dir, 'seedhost-launch.sh'), 0o755);
  await script(path.join(dir, 'SeedHost'), `printf '%s\\n' "$@" > "${root}/args"\nexit ${exit}\n`);
  await writeFile(path.join(dir, 'chrome-sandbox'), '');
  await script(path.join(bin, 'zenity'), `printf '%s\\n' "$@" > "${root}/dialog"\n`);
  await writeFile(path.join(root, 'restrict'), restrict);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SEEDHOST_USERNS_SETTING: path.join(root, 'restrict'), SEEDHOST_APPARMOR_DIR: root };
  const run = (...args) => spawnSync(path.join(dir, 'seedhost-launch.sh'), args, { env, encoding: 'utf8' });
  return { root, dir, run, read: (name) => readFile(path.join(root, name), 'utf8').catch(() => null) };
}

test('an app the system won’t let start is explained, with the one command that allows it', { skip: !linux }, async (t) => {
  const f = await setup(t, { exit: 133 });
  const result = f.run('seedhost://x');
  assert.equal(result.status, 133);
  assert.equal(await f.read('args'), '--password-store=gnome-libsecret\nseedhost://x\n');
  for (const text of [result.stderr, await f.read('dialog')]) assert.ok(text.includes(`sudo '${f.dir}/seedhost-launch.sh' --allow-sandbox`), text);
});

test('an app that opens, or stops for another reason, shows nothing', { skip: !linux }, async (t) => {
  for (const options of [{ exit: 0 }, { exit: 1 }, { exit: 0, restrict: '0\n' }]) {
    const f = await setup(t, options), result = f.run();
    assert.equal(result.status, options.exit);
    assert.equal(await f.read('dialog'), null);
    assert.equal(result.stderr, '');
  }
});

test('allowing it needs an administrator, and writes a profile for this app only', { skip: !linux }, async (t) => {
  const f = await setup(t);
  if (process.getuid() !== 0) {
    const refused = f.run('--allow-sandbox');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /sudo/);
    assert.equal(await f.read('seedhost'), null);
  }
  const text = await readFile(path.join(f.dir, 'seedhost-launch.sh'), 'utf8');
  const profile = spawnSync('bash', ['-c', `${/^profile\(\) \{[\s\S]*?^EOF\n\}/m.exec(text)[0]}\ndir=${JSON.stringify(f.dir)}; profile`], { encoding: 'utf8' }).stdout;
  assert.match(profile, new RegExp(`^profile seedhost "${f.dir}/SeedHost" flags=\\(unconfined\\) \\{\\n  userns,\\n\\}`, 'm'));
});

test('the Linux package uses this launcher, also from the app menu', async () => {
  const [pack, install] = await Promise.all(['package-linux.mjs', 'install-linux-launcher.sh'].map((name) => readFile(new URL('../tools/' + name, import.meta.url), 'utf8')));
  assert.match(pack, /linux-launch\.sh/);
  assert.match(install, /exec "\$project\/seedhost-launch\.sh"/);
});
