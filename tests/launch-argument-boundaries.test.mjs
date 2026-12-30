import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
const base = process.cwd();
const from = p => import(pathToFileURL(path.resolve(base,p)));
const { SeedHostApplication } = await from('dist/src/core/application.js');
const { detectServer } = await from('dist/src/core/server-zip.js');
const { versionJar } = await from('tests/zip-fixture.mjs');
const app = SeedHostApplication.prototype;
// Windows stamps files once per clock tick (about 15 ms) and copying keeps the source's time, so two jars of one size
// made in the same tick can't be told apart afterwards. Real ones are never made together.
const nextTick = () => new Promise(done => setTimeout(done, 50));
async function profile(t){
  const root = await fs.mkdtemp(path.join(tmpdir(),'r6a2-shared-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5}));
  const serverDir=path.join(root,'server');
  await fs.mkdir(path.join(serverDir,'bin'),{recursive:true});
  const executable=path.join(root,'java');
  await fs.writeFile(executable,'21');
  await fs.writeFile(path.join(serverDir,'server.jar'),versionJar('26.4'));
  return {root,serverDir,executable};
}
for(const mode of ['canonical','relative','absolute','extra RAM after option file','missing option file','clean']) {
  test(`simple launch save: ${mode}`,async t => {
    const {serverDir,executable} = await profile(t);
    const original = child.execFile;
    const major = ['canonical','relative','absolute'].includes(mode) ? 21 : 25;
    child.execFile = (file,args,opts,cb)=>{
      assert.equal(file,executable);
      assert.deepEqual(args,['-version']);
      cb(null,'',`openjdk version "${major}.0.1"`);
    };
    syncBuiltinESMExports();
    t.after(()=>{child.execFile=original;syncBuiltinESMExports();});
    const jar = mode === 'relative' ? './server.jar' : mode === 'absolute' ? path.join(serverDir,'server.jar') : 'server.jar';
    const args = ['-jar',jar,'nogui'];
    if(mode === 'extra RAM after option file') {
      await fs.writeFile(path.join(serverDir,'user_jvm_args.txt'),'-Dlabel=host');
      args.unshift('@user_jvm_args.txt','-Xmx8G');
    }
    if(mode === 'missing option file') args.unshift('@missing.txt');
    const selected={serverDir,profile:{executable,args}}, saved=[];
    const receiver={assertStopped(){},operation:(_name,fn)=>fn(),activeServer:()=>selected,saveServerChoice:async(_server,update)=>saved.push(update.profile.args)};
    const err=await app.configureSimpleProfile.call(receiver,{javaExecutable:executable,memoryMiB:2048}).catch(e=>e);
    t.diagnostic(JSON.stringify({major,mode,saved,message:err?.message}));
    if (mode === 'clean') assert.deepEqual(saved,[['-Xms512M','-Xmx2048M',...args]]);
    else if (mode === 'extra RAM after option file' && saved.length) assert.equal(saved[0].filter(x=>x.startsWith('-Xmx')).length,1);
    else { assert.deepEqual(saved,[]); assert.match(err.message,/Java 25|argument|advanced/i); }
  });
}
test('return to Overview after same-size server.jar replacement with restored timestamp',async t=>{
  const {serverDir}=await profile(t), file=path.join(serverDir,'server.jar');
  await fs.writeFile(file,versionJar('1.21.4'));
  await fs.utimes(file,1_700_000_000,1_700_000_000);
  const state={},view=()=>app.serverKind.call(state,{serverDir},{loader:null,gameVersion:null});
  assert.equal((await view()).gameVersion,'1.21.4');
  await nextTick();
  await fs.writeFile(file,versionJar('1.21.5'));
  await fs.utimes(file,1_700_000_000,1_700_000_000);
  assert.equal((await detectServer(serverDir,'folder')).gameVersion,'1.21.5');
  assert.equal((await view()).gameVersion,'1.21.5');
});

for(const change of ['replaced','in-place edit','unchanged']) {
  test(`Simple launch settings keep the Java verified during Save: ${change}`,async t=>{
    const {serverDir,executable}=await profile(t);
    const saved=[], server={serverDir,profile:{executable,args:['-jar','server.jar','nogui']}};
    const receiver={assertStopped(){},operation:(_name,work)=>work(),activeServer:()=>server,saveServerChoice:async(_,p)=>saved.push(p.profile.args)};
    const original=child.execFile;
    await fs.writeFile(executable,'25');await fs.utimes(executable,1000,1000);
    child.execFile=(_file,_args,_opts,cb)=>{
      const changeFile=async()=>{
        if (change==='unchanged') return;
        if (change==='replaced') await fs.rename(executable,executable+'.old');
        await fs.writeFile(executable,'17');await fs.utimes(executable,1000,1000);
      };
      changeFile().then(()=>cb(null,'','openjdk version "25.0.1"'),cb);
    };
    syncBuiltinESMExports();
    t.after(()=>{child.execFile=original;syncBuiltinESMExports();});
    const result=await app.configureSimpleProfile.call(receiver,{javaExecutable:executable,memoryMiB:2048}).catch(e=>e);
    if(change==='unchanged')assert.equal(saved.length,1);
    else {assert.deepEqual(saved,[]);assert.match(result.message,/Java.*changed|select.*again/i);}
  });
}

for(const mode of ['unchanged','switch serverJar','replace nested game']) {
  test('return to Overview after '+mode,async t => {
    const {serverDir}=await profile(t);
    const properties=path.join(serverDir,'fabric-server-launcher.properties');
    await fs.writeFile(path.join(serverDir,'fabric-server-launch.jar'),'split');
    await fs.writeFile(properties,'serverJar=bin/one.jar');
    await fs.writeFile(path.join(serverDir,'bin/one.jar'),versionJar('1.21.4'));
    await nextTick();
    await fs.writeFile(path.join(serverDir,'bin/two.jar'),versionJar('1.21.5'));
    const state={}, overview = receiver=>app.serverKind.call(receiver,{serverDir},{loader:null,gameVersion:null});
    assert.equal((await overview(state)).gameVersion,'1.21.4');
    if (mode === 'switch serverJar') await fs.writeFile(properties,'serverJar=bin/two.jar');
    if (mode === 'replace nested game') await fs.copyFile(path.join(serverDir,'bin/two.jar'),path.join(serverDir,'bin/one.jar'));
    const actual = await detectServer(serverDir,'folder');
    const warm = await overview(state), cold = await overview({});
    t.diagnostic(JSON.stringify({launcher:actual.gameVersion,warm:warm.gameVersion,cold:cold.gameVersion}));
    assert.equal(actual.gameVersion, mode==='unchanged' ? '1.21.4':'1.21.5');
    assert.equal(cold.gameVersion,actual.gameVersion);
    assert.equal(warm.gameVersion,actual.gameVersion);
  });
}

const {createIdentity}=await from('dist/src/core/peer-transport.js');
for(const mode of ['relative','heap after file','clean']) test('real library across reopen: '+mode,async t=>{
  const root = await fs.mkdtemp(path.join(tmpdir(),'r6a2-reopen-'));
  const dir = path.join(root,'server'), data = path.join(root,'profile'), identity=await createIdentity();
  const older = path.join(root,'java-old'), next = path.join(root,'java-next');
  const original = child.execFile;
  let host;
  t.after(async()=>{
    try { await host?.close(); }
    finally {child.execFile=original;syncBuiltinESMExports();await fs.rm(root,{recursive:true,force:true,maxRetries:5});}
  });
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir,'server.jar'),versionJar('26.4'));
  await fs.writeFile(path.join(dir,'user_jvm_args.txt'),'-Dlabel=host');
  await fs.writeFile(older,'25');
  await fs.writeFile(next,mode==='relative'?'21':'25');
  child.execFile=(file,args,opts,done)=>{
    assert.ok(file===older || file===next);
    assert.deepEqual(args,['-version']);
    fs.readFile(file,'utf8').then(v=>done(null,'',`openjdk version "${v}.0.1"`),done);
  };
  syncBuiltinESMExports();
  const reopen = async()=>{
    await host?.close();
    host = new SeedHostApplication(data,identity,{groupHandbackCheckMs:0});
    await host.open();
  };
  await reopen();
  await host.importExisting(dir,true);
  const args = ['-jar',mode==='relative'?'./server.jar':'server.jar','nogui'];
  if (mode==='heap after file') args.unshift('@user_jvm_args.txt','-Xmx8G');
  await host.saveProfile({executable:older,args});
  await reopen();
  const saved = (await host.getState()).server.profile;
  assert.deepEqual(saved.args,args);
  const err = await host.configureSimpleProfile({javaExecutable:next,memoryMiB:2048}).catch(e=>e);
  await reopen();
  const final = (await host.getState()).server.profile;
  t.diagnostic(JSON.stringify({mode,before:saved.args,after:final.args,changed:final.executable===next,message:err?.message}));
  if (mode === 'clean') assert.deepEqual(final.args,['-Xms512M','-Xmx2048M',...args]);
  else if (mode==='heap after file' && !err) assert.deepEqual(final.args.filter(a=>a.startsWith('-Xmx')),['-Xmx2048M']);
  else assert.deepEqual(final,saved);
});

for (const [kind,args,valid] of [
  ['missing launch file',['-Xms1G','-Xmx2G','-Dthing=unchanged','@unix_args.txt','nogui'],false],
  ['program flags',['-jar','server.jar','@admin','-Xmx9G'],true],
  ['classpath main',['-cp','libs','my.Main','-jar','./server.jar','@missing.txt','-Xmx4G'],true],
  ['class module',['--module','my/app','-jar','server.jar','@user_jvm_args.txt'],true],
  ['opaque JVM flags',['@user_jvm_args.txt','-XX:MaxHeapSize=4G','-jar','server.jar'],false],
  ['clean option file',['@user_jvm_args.txt','-jar','server.jar','-Xmx2G'],true],
  ['file short read',['@short.txt','-jar','server.jar'],false],
]) test('Simple Java saves target only JVM options: '+kind, async t=>{
  const {serverDir,executable}=await profile(t);
  await fs.writeFile(path.join(serverDir,'user_jvm_args.txt'),'-Dlabel=host');
  await fs.writeFile(path.join(serverDir,'short.txt'),'-Dopt=valid\n-Xmx9G');
  const original=child.execFile, open=fs.open;
  child.execFile=(_file,_args,_opts,cb)=>cb(null,'',`openjdk version "${kind==='classpath main'||kind==='class module'?21:25}.0.0"`);
  fs.open=async(file,...args)=>{
    const h=await open(file,...args);
    if(kind==='file short read'&&String(file).endsWith('short.txt')){
      const read=h.read.bind(h);h.read=(b,o,l,p)=>read(b,o,Math.min(l,5),p);
    }
    return h;
  };
  syncBuiltinESMExports();
  t.after(()=>{child.execFile=original;fs.open=open;syncBuiltinESMExports();});
  const saved=[],server={serverDir,profile:{executable,args}};
  const receiver={assertStopped(){},operation:(_name,work)=>work(),activeServer:()=>server,saveServerChoice:async(_,p)=>saved.push(p.profile.args)};
  const result=await app.configureSimpleProfile.call(receiver,{javaExecutable:executable,memoryMiB:2048}).catch(e=>e);
  if (valid) assert.deepEqual(saved,[['-Xms512M','-Xmx2048M',...args]],result?.message);
  else {assert.deepEqual(saved,[]);assert.match(result.message,/argument|advanced/i);}
});
