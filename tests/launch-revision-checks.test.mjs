import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
const fromRepo = name => import('../' + name);
const { SeedHostApplication }=await fromRepo('dist/src/core/application.js');
const { preflightContext }=await fromRepo('dist/src/core/mod-safety.js');
const { fabricServerDir, jarBytes, loaderJar } = await fromRepo('tests/fabric-fixtures.mjs');
const { versionJar }=await fromRepo('tests/zip-fixture.mjs');
async function setup(t){
  const root = await fs.mkdtemp(path.join(tmpdir(),'caller-proof-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5}));
  const server=await fabricServerDir(root,path.join(root,'server'),{loader:'0.19.5'});
  return {root,server};
}
for(const layout of ['managed','maven']) test(`Overview detects active ${layout} Fabric version`,async t=>{
  const {root,server}=await setup(t);
  if(layout==='maven'){
    const file=v=>`libraries/net/fabricmc/fabric-loader/${v}/fabric-loader-${v}.jar`;
    for(const v of ['0.18.0','0.19.5','0.20.1']){const loc=path.join(server,file(v));await fs.mkdir(path.dirname(loc),{recursive:true});await fs.writeFile(loc,await loaderJar(root,v));}
    const manifest='Manifest-Version: 1.0\r\nMain-Class: net.fabricmc.loader.impl.launch.server.FabricServerLauncher\r\nClass-Path: '+file('0.19.5')+'\r\n\r\n';
    await fs.writeFile(path.join(server,'fabric-server-launch.jar'),await jarBytes(root,{'META-INF/MANIFEST.MF':manifest}));
  }
  assert.equal(await SeedHostApplication.prototype.detectLoaderVersion(server,'fabric'),'0.19.5');
});

test('a Java 21 downgrade must not be reported to Mods as Java 25',async t=>{
  const {root,server}=await setup(t);
  const executable=path.join(root,'fake-java');
  const original=child.execFile;
  child.execFile=(file,args,opts,cb)=>{
    assert.equal(file,executable); assert.deepEqual(args,['-version']);
    fs.readFile(file,'utf8').then(v=>cb(null,'',`openjdk version "${v}.0.1"`),cb);
  };
  syncBuiltinESMExports();
  try {
    for(const v of ['25','21']){
      await fs.writeFile(executable,v);
      await fs.utimes(executable,1700000000,1700000000);
      assert.equal((await preflightContext(server,executable)).context.javaMajor,Number(v));
      await fs.rename(executable,executable+'.old-'+v);
    }
  }finally{child.execFile=original;syncBuiltinESMExports();}
});

for(const kind of ['vanilla','fabric','paper','healthy']) test(`server selection before the EULA prompt: ${kind}`,async t=>{
  const {root}=await setup(t);
  const file=kind==='fabric'?'fabric-server-launch.jar':kind==='paper'?'paper-1.21.1.jar':'server.jar';
  await fs.writeFile(path.join(root,file),kind==='healthy'?versionJar('1.21.1'):'');
  if(kind==='fabric')await fs.writeFile(path.join(root,'server.jar'),versionJar('1.21.1'));
  const pending=SeedHostApplication.prototype.planImport(root,'folder',undefined,false);
  await assert.rejects(pending,kind==='healthy'?/EULA/:/empty|incomplete|missing .*jar/i);
});

for(const kind of ['wrong release','32-bit','hidden heap','valid'])test(`Save Java and RAM: ${kind}`,async t=>{
  const {root,server}=await setup(t);
  const executable=path.join(root,'selected-java');
  await fs.writeFile(path.join(server,'server.jar'),versionJar('26.4'));
  const original=child.execFile;
  child.execFile=(file,args,opts,cb)=>{
    assert.equal(file,executable);assert.deepEqual(args,['-version']);
    cb(null,'',`openjdk version "${kind==='wrong release'?21:25}.0.1"\nOpenJDK ${kind==='32-bit'?'32':'64'}-Bit Server VM (build fixture)`);
  };
  syncBuiltinESMExports();
  try {
    const args=['-jar','fabric-server-launch.jar','nogui'];
    if(kind==='hidden heap'){
      args.unshift('@user_jvm_args.txt');
      await fs.writeFile(path.join(server,'user_jvm_args.txt'),'-XX:MaxHeapSize=8G');
    }
    const selected={serverDir:server,profile:{executable,args}}, saved=[];
    const app={assertStopped(){}, operation:(_name,fn)=>fn(),activeServer:()=>selected,saveServerChoice:async (_server,update)=>saved.push(update.profile)};
    const result=SeedHostApplication.prototype.configureSimpleProfile.call(app,{javaExecutable:executable,memoryMiB:2048});
    if(kind==='valid'){
      await result;
      assert.deepEqual(saved[0].args,['-Xms512M','-Xmx2048M',...args]);
    } else {
      const error=await result.then(()=>null,e=>e);
      assert.deepEqual(saved,[],'do not save unsupported settings');
      assert.match(error?.message??'',kind==='32-bit'?/64.bit/:kind==='hidden heap'?/argument file|advanced/i:/Java 25/);
    }
  }finally{child.execFile=original;syncBuiltinESMExports();}
});
