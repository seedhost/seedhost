import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as application from '../dist/src/core/application.js';

// A friend's first Start of a group world: the launch plan comes from the world's own files and the Java from the same
// automatic step Create and Import use. Folders are synthetic; Java itself is a recorded stand-in.
const argsFile = process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt';
async function folder(t, files) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'group-java-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) { await mkdir(path.dirname(path.join(dir, name)), { recursive: true }); await writeFile(path.join(dir, name), text); }
  return dir;
}
const neoforge = { [`libraries/net/neoforged/neoforge/26.4.1.5-beta/${argsFile}`]: '-p x', 'run.bat': 'x', 'run.sh': 'x', 'user_jvm_args.txt': '' };
const deps = (installed = {}) => {
  const asked = [];
  return { asked, runtimeRoot: path.resolve('runtimes'), probe: async (executable) => { if (!installed[executable]) throw new Error('Java probe failed'); return { executable, major: installed[executable], version: String(installed[executable]) }; },
    javaForRelease: async (version) => { asked.push(version); return { executable: '/managed/java', major: 25, version: '25' }; }, discover: async () => Object.entries(installed).map(([executable, major]) => ({ executable, major, version: String(major) })) };
};
const fresh = { executable: '', args: [] };

test('a friend without Java gets the one this Minecraft version needs', async (t) => {
  const dir = await folder(t, { 'server.jar': 'x', 'versions/26.4.1/server-26.4.1.jar': 'x' }), d = deps();
  const plan = await application.resolveGroupLaunch(dir, fresh, d);
  assert.deepEqual(d.asked, ['26.4.1']);
  assert.equal(plan.executable, '/managed/java');
  assert.deepEqual(plan.args.slice(-3), ['-jar', 'server.jar', 'nogui']);
});

test('several Javas on the friend’s PC are not an error', async (t) => {
  const dir = await folder(t, { 'server.jar': 'x', 'versions/26.4.1/server-26.4.1.jar': 'x' }), d = deps({ '/a': 21, '/b': 25 });
  assert.equal((await application.resolveGroupLaunch(dir, fresh, d)).executable, '/managed/java');
});

test('a saved Java that is too old for the world, or gone, is replaced; one that fits is kept', async (t) => {
  const dir = await folder(t, { 'server.jar': 'x', 'versions/26.4.1/server-26.4.1.jar': 'x' }), args = ['-Xmx3072M', '-jar', 'server.jar', 'nogui'];
  const old = await application.resolveGroupLaunch(dir, { executable: '/a', args }, deps({ '/a': 21 }));
  assert.equal(old.executable, '/managed/java');
  assert.deepEqual(old.args, args, 'the memory chosen on this PC stays');
  assert.equal((await application.resolveGroupLaunch(dir, { executable: '/gone', args }, deps())).executable, '/managed/java');
  const kept = deps({ '/mine': 25 });
  assert.equal((await application.resolveGroupLaunch(dir, { executable: '/mine', args }, kept)).executable, '/mine');
  assert.deepEqual(kept.asked, [], 'nothing is looked up when the saved Java fits');
});

test('when the Minecraft version is unknown, the saved Java or the only one on this PC is used', async (t) => {
  const dir = await folder(t, { 'server.jar': 'x' });
  assert.equal((await application.resolveGroupLaunch(dir, fresh, deps({ '/only': 21 }))).executable, '/only');
  await assert.rejects(application.resolveGroupLaunch(dir, fresh, deps({ '/a': 21, '/b': 25 })), /which Minecraft version/i);
});

test('NeoForge and Forge worlds start in a group, for the owner and for a friend', async (t) => {
  const plan = `@libraries/net/neoforged/neoforge/26.4.1.5-beta/${argsFile}`;
  const dir = await folder(t, neoforge), d = deps();
  assert.deepEqual((await application.resolveGroupLaunch(dir, fresh, d)).args.slice(-2), [plan, 'nogui']);
  assert.deepEqual(d.asked, ['26.4.1']);
  assert.deepEqual(await application.groupJavaLaunchArgs(dir, ['-Xms512M', '-Xmx4096M', plan, 'nogui']), ['-Xms512M', '-Xmx4096M', plan, 'nogui']);
  // The owner's PC runs the other system: its argument file is swapped for this PC's.
  const other = plan.replace(argsFile, argsFile === 'win_args.txt' ? 'unix_args.txt' : 'win_args.txt');
  assert.deepEqual(await application.groupJavaLaunchArgs(dir, ['-Xmx4096M', other, 'nogui']), ['-Xmx4096M', plan, 'nogui']);
  const forge = await folder(t, { [`libraries/net/minecraftforge/forge/26.4.1-68.0.2/${argsFile}`]: 'x', 'forge-26.4.1-68.0.2-shim.jar': 'x', 'run.bat': 'x' });
  assert.deepEqual(await application.groupJavaLaunchArgs(forge), [`@libraries/net/minecraftforge/forge/26.4.1-68.0.2/${argsFile}`, 'nogui']);
});

test('imported servers with a start script or a versioned Paper jar start in a group; the script never runs', async (t) => {
  assert.deepEqual(await application.groupJavaLaunchArgs(await folder(t, { 'paper-1.20.4-496.jar': 'x', 'start.bat': 'x' })), ['-jar', 'paper-1.20.4-496.jar', 'nogui']);
});

test('a world with mods gets modpack-sized memory on a friend’s PC, never more than half of what it has', async (t) => {
  const dir = await folder(t, { ...neoforge, 'mods/a.jar': 'x' });
  assert.ok((await application.resolveGroupLaunch(dir, fresh, { ...deps(), systemMemoryMiB: 32768 })).args.includes('-Xmx4096M'));
  assert.ok((await application.resolveGroupLaunch(dir, fresh, { ...deps(), systemMemoryMiB: 6144 })).args.includes('-Xmx3072M'));
});

test('an unclear folder uses the jar this PC was told to run, and is refused on a PC that was not', async (t) => {
  const dir = await folder(t, { 'server.jar': 'x', 'custom-core.jar': 'x' });
  assert.deepEqual(await application.groupJavaLaunchArgs(dir, ['-Xmx2048M', '-jar', 'custom-core.jar', 'nogui']), ['-Xmx2048M', '-jar', 'custom-core.jar', 'nogui']);
  await assert.rejects(application.groupJavaLaunchArgs(dir), /unambiguous/);
});
