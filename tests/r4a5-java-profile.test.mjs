import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { resolveJavaAotArgs } from '../dist/src/core/java-aot.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { customJavaArgsFromProfile, withoutJvmHeapArgs, withCustomJavaArgs } from '../dist/src/core/java-arguments.js';

// A previous release could leave a Java 25 startup cache. No real runtime is used.
async function setup(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'profile-cache-'));
  const executable = path.join(root, 'java'), cacheRoot = path.join(root, 'cache'), serverDir = path.join(root, 'server');
  await fs.mkdir(cacheRoot);
  await fs.mkdir(serverDir);
  const args = ['-Xmx4G', '-jar', 'fabric-server-launch.jar', 'nogui'];
  const original = child.execFile;
  child.execFile = (file, command, options, done) => {
    assert.equal(file, executable);
    assert.deepEqual(command, ['-version']);
    fs.readFile(file, 'utf8').then(version => done(null, '', `openjdk version "${version}.0.1"`), done);
  };
  syncBuiltinESMExports();
  t.after(async () => {
    child.execFile = original;
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const write = async (file, text) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
    await fs.utimes(file, 1700000000, 1700000000);
  };
  await write(executable, '25');
  const inputs = ['fabric-server-launch.jar', 'server.jar', 'libraries/lib-1.jar', 'mods/tools.jar'];
  for (const file of inputs) await write(path.join(serverDir, file), 'A');
  const plan = () => resolveJavaAotArgs({ executable, cacheRoot, serverDir, args });
  const first = await plan();
  await fs.writeFile(first.aotPath, 'existing cache');
  assert.equal((await plan()).mode, 'use');
  return { plan, executable, serverDir, write, args, file: first.aotPath };
}

test('a launcher replacing Java 25 with Java 21 at the same path must not inherit AOT flags', async t => {
  const f = await setup(t);
  await fs.rename(f.executable, f.executable + '.old');
  await f.write(f.executable, '21');
  const plan = await f.plan();
  assert.deepEqual(plan.args, f.args);
  assert.equal(plan.mode, 'none');
  assert.equal(await fs.readFile(f.file, 'utf8'), 'existing cache');
});

for (const changed of ['server.jar', 'fabric-server-launch.jar', 'libraries/lib-1.jar', 'mods/tools.jar']) {
  test(`an old startup cache cannot outlive a same-size replacement ${changed} with preserved mtime`, async t => {
    const f = await setup(t);
    const file = path.join(f.serverDir, changed);
    // Ensure the change falls after the cache timestamp even on a coarse filesystem clock.
    await new Promise(resolve => setTimeout(resolve, 25));
    await fs.rename(file, path.join(f.serverDir, 'previous-file'));
    await f.write(file, 'B');
    assert.equal((await f.plan()).mode, 'none');
    assert.equal(await fs.readFile(f.file, 'utf8'), 'existing cache');
  });
}

test('unchanged Fabric launch material can reuse the old cache after a world settings edit', async t => {
  const f = await setup(t);
  await fs.writeFile(path.join(f.serverDir, 'server.properties'), 'level-name=season-2');
  const plan = await f.plan();
  assert.equal(plan.mode, 'use');
  assert.equal(plan.aotPath, f.file);
});

for (const prefix of [
  ['-cp', 'libraries/*'], ['-classpath', 'C:/Program Files/Mods/*'], ['--class-path=libs/*'],
  ['-p', 'modules'], ['--module-path', 'modules'], ['--add-opens', 'java.base/java.lang=ALL-UNNAMED'],
]) {
  test(`saving RAM after ${prefix[0]} leaves one heap choice and keeps program flags`, async t => {
    const f = await setup(t);
    const game = ['example.Server', 'nogui', '-Xmx8G', '-Dlabel=game'];
    const server = { serverDir: f.serverDir, profile: { executable: f.executable,
      args: [...prefix, '-Xms2G', '-Xmx6G', '-Dlabel=jvm', ...game], startTimeoutSeconds: 120, stopTimeoutSeconds: 60 } };
    const calls = [];
    const app = { assertStopped() {}, operation: (_name, run) => run(), activeServer: () => server,
      saveServerChoice: async (target, payload) => { assert.equal(target, server); calls.push(payload.profile); } };
    await SeedHostApplication.prototype.configureSimpleProfile.call(app, { javaExecutable: f.executable, memoryMiB: 1024 });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, ['-Xms512M', '-Xmx1024M', ...prefix, '-Dlabel=jvm', ...game]);
    assert.equal(calls[0].stopTimeoutSeconds, 60);
    assert.deepEqual(customJavaArgsFromProfile(calls[0].args), ['-Dlabel=jvm']);
    assert.deepEqual(withCustomJavaArgs(calls[0].args, ['-Dlabel=new']), ['-Dlabel=new', '-Xms512M', '-Xmx1024M', ...prefix, ...game]);
  });
}

test('heap aliases do not override the new RAM amount before -jar', () => {
  const args = ['-XX:InitialHeapSize=256M', '-XX:MaxHeapSize=2G', '-Dkey=preserve', '-jar', 'server.jar', '-XX:MaxHeapSize=4G'];
  assert.deepEqual(withoutJvmHeapArgs(args), args.slice(2));
});

test('option values, module commands and opaque argument files keep their original tokens', () => {
  for (const args of [['-cp', '-Xmx4G', 'example.Server', '-Xmx1G'], ['-m', 'my/module', '-Xmx4G'],
    ['--module=my/module', '-Dlabel=game'], ['@args.txt', '-Xms1G'], ['-jar', 'server.jar', '-Dkey=game']]) {
    assert.deepEqual(withoutJvmHeapArgs(args), args);
    assert.deepEqual(withCustomJavaArgs(args, []), args);
    assert.deepEqual(customJavaArgsFromProfile(args), []);
  }
  assert.deepEqual(withCustomJavaArgs(['-cp', '-Dkeep=path', 'Main'], []), ['-cp', '-Dkeep=path', 'Main']);
});
