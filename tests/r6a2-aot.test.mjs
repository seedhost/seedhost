import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { resolveJavaAotArgs } from '../dist/src/core/java-aot.js';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';

async function profile(t, loader = 'fabric', custom = false) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'r6a2-cache-'));
  const executable = path.join(root,'java'), serverDir = path.join(root,'server');
  const launcher = loader + '-server-launch.jar';
  const args = ['-Xmx3G','-jar',custom ? './' + launcher : launcher,'nogui'];
  const properties = path.join(serverDir,loader + '-server-launcher.properties');
  const game = path.join(serverDir,custom ? 'bin/Current Vanilla.jar' : 'server.jar');
  const saved = child.execFile, hooks = { count: 0 };
  child.execFile = (file, argv, options, done) => {
    assert.equal(file,executable);
    assert.deepEqual(argv,['-version']);
    hooks.count++;
    if (hooks.fail) return done(new Error('synthetic busy file'));
    done(null,'','openjdk version "25.0.1"');
  };
  syncBuiltinESMExports();
  t.after(async () => {
    child.execFile = saved;
    syncBuiltinESMExports();
    await fs.rm(root,{recursive:true,force:true,maxRetries:5});
  });
  async function write(file, content) {
    await fs.writeFile(file,content);
    await fs.utimes(file,1700000000,1700000000);
  }
  await fs.mkdir(path.join(serverDir,'bin'),{recursive:true});
  await write(executable,'vendor A');
  await write(path.join(serverDir,launcher),'split');
  if (custom) await write(properties,'serverJar=bin/Current Vanilla.jar');
  await write(game,'original');
  const plan = () => resolveJavaAotArgs({cacheRoot:root,serverDir,executable,args});
  const seed = async () => {
    const { aotPath } = await plan();
    assert.ok(aotPath, 'this profile has a v2 cache location');
    await fs.writeFile(aotPath,'cache from previous release');
    assert.equal((await plan()).mode,'use');
    return aotPath;
  };
  return { args,serverDir,plan,seed,game,properties,write,executable,hooks };
}

for (const update of ['same-version Java', 'Fabric game', 'Quilt game', 'launcher setting']) {
  test(`old AOT cache is skipped on ${update} replacement with preserved mtime`, async t => {
    const f = await profile(t,update === 'Quilt game' ? 'quilt' : 'fabric',update !== 'same-version Java');
    const file = await f.seed();
    const target = update === 'same-version Java' ? f.executable : update === 'launcher setting' ? f.properties : f.game;
    await pause(30);
    await fs.rename(target,target+'.old');
    if (target === f.properties) await fs.rename(f.game,path.join(f.serverDir,'bin','Changed Vanilla.jar'));
    await f.write(target,target === f.properties ? 'serverJar=bin/Changed Vanilla.jar' : target === f.executable ? 'vendor B' : 'modified');
    const result = await f.plan();
    assert.equal(result.mode,'none');
    assert.deepEqual(result.args,f.args);
    assert.equal(await fs.readFile(file,'utf8'),'cache from previous release');
    assert.equal(await f.seed(),file,'a newer cache using the original v2 name remains usable');
  });
}

test('one transient probe miss does not disable all later Java cache hits for this profile', async t => {
  const f = await profile(t);
  f.hooks.fail = true;
  assert.equal((await f.plan()).mode,'none');
  delete f.hooks.fail;
  assert.ok((await f.plan()).aotPath);
  await f.seed();
  assert.equal(f.hooks.count,2);
});

for (const name of ['libraries','mods']) {
  test(`temporary ${name} listing failure is not proof of an empty tree`, async t => {
    const f = await profile(t);
    await f.seed();
    const dir = path.join(f.serverDir,name);
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir,'new.jar'),'new library');
    const list = fs.readdir;
    let lost = false;
    fs.readdir = async (file,...args) => {
      if (file === dir) { lost = true; throw Object.assign(Error('listing interrupted'),{code:'EIO'}); }
      return list(file,...args);
    };
    syncBuiltinESMExports();
    try { assert.equal((await f.plan()).mode,'none'); }
    finally { fs.readdir = list; syncBuiltinESMExports(); }
    assert.ok(lost);
    assert.equal((await f.plan()).mode,'none');
    await f.seed();
  });
}

test('older standalone Fabric launchers without explicit serverJar still find their v2 cache', async t => {
  const f = await profile(t);
  await fs.rm(f.game);
  const lib = path.join(f.serverDir,'libraries/lib-6.jar');
  await fs.mkdir(path.dirname(lib));
  await fs.writeFile(lib,'old loader');
  const original = await f.seed();
  await fs.writeFile(lib,'new, longer loader');
  const next = await f.plan();
  assert.notEqual(next.aotPath,original);
  assert.equal(next.mode,'none');
});

test('a missing explicitly configured game never inherits a cache from a different target', async t => {
  const f = await profile(t,'fabric',true);
  await f.seed();
  await fs.rm(f.game);
  const next = await f.plan();
  assert.deepEqual(next,{mode:'none',args:f.args});
});
