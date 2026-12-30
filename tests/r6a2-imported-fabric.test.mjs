import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fabricLauncherClassPath, readInstalledFabricLoader } from '../dist/src/core/fabric-loader.js';
import { clientPackContents } from '../dist/src/core/mrpack.js';
import { preflightContext } from '../dist/src/core/mod-safety.js';
import { detectServer } from '../dist/src/core/server-zip.js';
import { jarBytes, loaderJar, modJar } from './fabric-fixtures.mjs';
import { versionJar } from './zip-fixture.mjs';
import { tmpdir } from 'node:os';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { importServer, materializeSnapshot } from '../dist/src/core/snapshots.js';

const current = '0.16.4', stale = '0.20.1';
const lib = v => `libraries/net/fabricmc/fabric-loader/${v}/fabric-loader-${v}.jar`;
const companion = 'libraries/org/example/helpers/1.0/helpers-1.0.jar';
async function fixture(t, form) {
  const root = await fs.mkdtemp(path.join(tmpdir(),'r6a2-launch-'));
  t.after(() => fs.rm(root,{recursive:true,force:true,maxRetries:5}));
  const server = path.join(root,'Server');
  const name = form.includes('alias') ? 'fabric-server-launcher.jar' : 'fabric-server-launch.jar';
  const direct = form.includes('numbered');
  const target = direct ? 'libraries/lib-1.jar' : lib(current);
  const main = form === 'legacy' ? 'net.fabricmc.loader.launch.server.FabricServerLauncher' : 'net.fabricmc.loader.impl.launch.server.FabricServerLauncher';
  const manifest = ['Manifest-Version: 1.0','Main-Class: '+main,
    'Class-Path: '+(direct ? 'libraries/lib-0.jar' : companion)+' '+target.replace('fabric-loader/', 'fabric-\r\n loader/'),'',''].join('\r\n');
  const all = {
    [name]:await jarBytes(root,{'META-INF/MANIFEST.MF':manifest}),
    'server.jar':versionJar('1.21.4'),
    'server.properties':'level-name=World', 'World/level.dat':'saved world',
    'fabric-server-launcher.properties':'serverJar=server.jar',
    [target]:await loaderJar(root,current), [lib(stale)]:await loaderJar(root,stale),
    [direct ? 'libraries/lib-0.jar' : companion]:await jarBytes(root,{'helper.class':'stand-in'}),
    'mods/map.jar':await modJar(root,{id:'map',name:'Map'}),
    'seedhost-mods.json':JSON.stringify({version:1,target:{loader:'fabric',gameVersion:'1.21.4'},mods:[]}),
  };
  for (const [file,bytes] of Object.entries(all)) {
    const dest = path.join(server,file);
    await fs.mkdir(path.dirname(dest),{recursive:true});
    await fs.writeFile(dest,bytes);
  }
  return { server,root,target,name,all };
}

for (const form of ['alias','legacy','alias numbered','Maven','numbered']) {
  test(`imported Fabric ${form}: restored preflight and friends pack follow the active launcher`, async t => {
    const {server,root,name,all,target} = await fixture(t,form);
    assert.equal((await detectServer(server,'folder')).args[1],name);
    const result = await importServer(server,path.join(root,'managed'));
    const restored = path.join(root,'restored');
    await materializeSnapshot(result.storeDir,result.snapshot.id,restored);
    assert.deepEqual(await fs.readFile(path.join(restored,target)),all[target]);
    const managed = form === 'numbered';
    assert.deepEqual(await fabricLauncherClassPath(restored),managed ? ['libraries/lib-0.jar','libraries/lib-1.jar'] : null);
    assert.deepEqual(await readInstalledFabricLoader(restored),{layout:managed ? 'seedhost':'other',version:current});
    assert.equal(await SeedHostApplication.prototype.detectLoaderVersion(restored,'fabric'),current);
    assert.equal((await preflightContext(restored,null)).context.loaderVersion,current);
    assert.equal((await clientPackContents(restored)).dependencies['fabric-loader'],current);
  });
}

for (const [form,missing] of [['alias',lib(current)],['Maven',companion],['legacy',companion],['alias numbered','libraries/lib-0.jar']]) {
  test(`${form} import cannot ignore the declared library ${missing}`,async t => {
    const {server,all} = await fixture(t,form);
    const file = path.join(server,missing);
    await fs.rm(file);
    await assert.rejects(detectServer(server,'folder'),/incomplete|missing|launcher/i);
    await fs.writeFile(file,all[missing]);
    assert.equal((await detectServer(server,'folder')).gameVersion,'1.21.4');
  });
}

for (const fault of ['replace', 'remove', 'healthy']) {
  test(`fresh loader preparation rechecks its launcher as well as its libraries: ${fault}`, async t => {
    const { syncBuiltinESMExports } = await import('node:module');
    const { fakeFabricMeta } = await import('./fabric-fixtures.mjs');
    const { ServerSetupClient } = await import('../dist/src/core/server-setup.js');
    const root = await fs.mkdtemp(path.join(tmpdir(),'r6a2-prepared-'));
    t.after(() => fs.rm(root,{recursive:true,force:true,maxRetries:5}));
    const { origin } = await fakeFabricMeta(t,root);
    const client = new ServerSetupClient({ testOnly:{origin,operationTimeoutMs:10000} });
    const stage = path.join(root,'stage');
    await fs.mkdir(stage);
    const currentVersion = '0.19.5';
    const update = () => client.prepareFabricLoader(stage,{gameVersion:'26.4',javaMajor:25,choose:()=>currentVersion});
    const stat = fs.lstat;
    let visited = false;
    fs.lstat = async (file,...args) => {
      if (!visited && path.basename(file)==='lib-0.jar') {
        const jar = path.resolve(path.dirname(file),'../fabric-server-launch.jar');
        if ((await stat(jar).catch(()=>null))?.isFile()) {
          visited = true;
          if (fault === 'remove') await fs.rm(jar);
          if (fault === 'replace') {
            await fs.rename(jar,path.join(root,'first.jar'));
            await fs.writeFile(jar,'competing launcher');
          }
        }
      }
      return stat(file,...args);
    };
    syncBuiltinESMExports();
    let result;
    try { result = await update().catch(e=>e); }
    finally { fs.lstat = stat; syncBuiltinESMExports(); }
    assert.ok(visited);
    if (fault !== 'healthy') {
      assert.match(result.message ?? '',/changed|missing|again/i);
      assert.deepEqual(await fs.readdir(stage),[]);
      result = await update();
    }
    assert.equal(result.loaderVersion,currentVersion);
    assert.deepEqual(await readInstalledFabricLoader(result.sourceDir),{layout:'seedhost',version:currentVersion});
    assert.deepEqual(await fabricLauncherClassPath(result.sourceDir),['libraries/lib-0.jar','libraries/lib-1.jar']);
  });
}
