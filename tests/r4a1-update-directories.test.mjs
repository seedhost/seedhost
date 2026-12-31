import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import fs, { mkdtemp, mkdir, readdir, readFile, writeFile, rename, rm, symlink, lstat } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { Updater, selectUpdate, APPLY_UPDATE_SCRIPT, APPLY_LINUX_UPDATE_SCRIPT, APPLY_LINUX_SOURCE_UPDATE_SCRIPT } from '../dist/src/core/updater.js';

// Byte transport and extraction are stand-ins. Never invoke an executable, tar, apply script, or public service.
const tag='v2.3.4', name='SeedHost-2.3.4-win32-x64.zip';
async function setup(t) {
  const home=await mkdtemp(path.join(process.env.TMPDIR,'r4-updates-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:5}));
  const root=path.join(home,'updates');await mkdir(root);
  const release={bytes:Buffer.from('fixture archive'),available:true,fail:false};
  const put=async (relative,bytes='other data')=>{
    const file=path.join(root,relative);await mkdir(path.dirname(file),{recursive:true});await writeFile(file,bytes);return file;
  };
  const create=async()=>{
    const updater=new Updater({root,currentVersion:'2.3.3',platform:'win32',arch:'x64',packaged:true,executablePath:path.join(home,'app','SeedHost.exe')});
    t.mock.method(updater,'readBounded',async()=>Buffer.from(JSON.stringify(release.available?[{tag_name:tag,assets:[{name,size:release.bytes.length,browser_download_url:'http://127.0.0.1:0/'+name}]}]:[])));
    t.mock.method(updater,'streamToFile',async(_url,destination)=>{await writeFile(destination,release.bytes,{flag:'wx'});});
    t.mock.method(updater,'expectedDigest',async()=>createHash('sha256').update(release.bytes).digest('hex'));
    t.mock.method(updater,'extract',async(archive,destination)=>{
      await mkdir(destination);
      await writeFile(path.join(destination,'marker'),await readFile(archive));
      if(release.fail)throw Error('fixture interrupted');
      return destination;
    });
    assert.equal((await updater.check()).latest.tag,tag);
    return updater;
  };
  return {home,root,put,release,create,updater:await create()};
}

test('a successful download never recursively prunes unrelated siblings, older custom installs or a waiting newer package',async t=>{
  const {root,put,updater}=await setup(t);
  const keep=[];
  for(const entry of ['SeedHost mirror/personal.zip','v0.9.0/resources/app/old-settings.json','v2.4.0/staged/pending','other/custom.txt','logs/previous.log'])keep.push(await put(entry));
  await mkdir(path.join(root,'v0.1.0-alpha'));
  const ready=await updater.download();
  for(const file of keep)assert.equal(await readFile(file,'utf8'),'other data');
  assert.ok(ready.staged.payloadRoot);
  await assert.rejects(lstat(path.join(root,'v0.1.0-alpha')),{code:'ENOENT'});
});

test('never reuse an occupied update tag as a disposable installation or cleanup directory',async t=>{
  const {root,put,updater,release}=await setup(t);
  const files=await Promise.all(['staged/SeedHost.exe','staged/resources/personal.txt',name,'notes.txt'].map(n=>put(tag+'/'+n)));
  const {staged}=await updater.download();
  assert.notEqual(staged.directory,path.join(root,tag));
  assert.equal(await readFile(path.join(staged.payloadRoot,'marker'),'utf8'),'fixture archive');
  release.available=false;
  assert.equal((await updater.check()).staged,null);
  for(const file of files)assert.equal(await readFile(file,'utf8'),'other data');
  await assert.rejects(lstat(staged.directory),{code:'ENOENT'});
});

test('parallel profiles using one updates folder cannot consume one another’s staged package',async t=>{
  const {updater,create,release}=await setup(t);
  const first=(await updater.download()).staged;
  release.bytes=Buffer.from('new revision');
  const other=await create();
  const next=(await other.download()).staged;
  assert.notEqual(first.directory,next.directory);
  assert.equal(await readFile(path.join(first.payloadRoot,'marker'),'utf8'),'fixture archive');
  assert.equal(await readFile(path.join(next.payloadRoot,'marker'),'utf8'),'new revision');
  release.available=false;await other.check();
  assert.equal(await readFile(path.join(first.payloadRoot,'marker'),'utf8'),'fixture archive');
});

for (const which of ['tag','root']) {
  test(`a redirected ${which} cannot turn download into writes or cleanup in another folder`,async t=>{
    const {home,root,updater}=await setup(t);
    const destination=path.join(home,'player');await mkdir(destination);
    const target=which==='root'?root:path.join(root,tag);
    if(which==='root')await rm(root,{recursive:true});
    await symlink(destination,target,process.platform==='win32'?'junction':'dir');
    const outcome=await updater.download().catch(e=>e);
    assert.deepEqual(await readdir(destination),[]);
    if(!(outcome instanceof Error))assert.notEqual(outcome.staged.directory,path.join(root,tag));
    else assert.match(outcome.message,/update|link|folder/i);
  });
}

for(const change of ['added file','replaced folder']){
  test(`a later metadata check cannot erase a changed stage: ${change}`,async t=>{
    const {home,release,updater}=await setup(t);
    const {staged}=await updater.download();
    if(change==='replaced folder'){
      await rename(staged.directory,path.join(home,'aside'));await mkdir(staged.directory);
    }
    const manual=path.join(staged.directory,'manual.txt');await writeFile(manual,'kept');
    release.available=false;assert.equal((await updater.check()).staged,null);
    assert.equal(await readFile(manual,'utf8'),'kept');
  });
}

test('an incomplete old stage stays recoverable outside the new payload; failed retry cannot leave Restart enabled',async t=>{
  const {root,put,updater,release}=await setup(t);
  const old=await put(tag+'/staged/stale-leftover.txt','old');
  const first=await updater.download();
  await assert.rejects(readFile(old),{code:'ENOENT'});
  const stale=(await readdir(root,{recursive:true})).filter(p=>path.basename(p)==='stale-leftover.txt');
  assert.equal(stale.length,1,'previous loose cache content must not be destroyed');
  assert.equal(await readFile(path.join(root,stale[0]),'utf8'),'old');
  assert.deepEqual(await readdir(first.staged.payloadRoot),['marker']);
  release.fail=true;await assert.rejects(updater.download(),/interrupted/);
  assert.equal(updater.status().staged,null);assert.equal(updater.status().busy,null);
  release.fail=false;const next=await updater.download();
  assert.equal(await readFile(path.join(next.staged.payloadRoot,'marker'),'utf8'),'fixture archive');
  assert.equal(await readFile(path.join(root,stale[0]),'utf8'),'old');
});

test('a download retry cannot race a restart of the previous staged package',async t=>{
  const {updater}=await setup(t);
  await updater.download();
  const gate=Promise.withResolvers(), started=Promise.withResolvers();
  const stream=updater.streamToFile.bind(updater);
  t.mock.method(updater,'streamToFile',async(...args)=>{started.resolve();await gate.promise;return stream(...args);});
  let starts=0;
  // The only install boundary is a counter. No installer, subprocess or script execution.
  t.mock.method(updater,'startInstaller',async()=>{starts++;return {};});
  const current=updater.download();await started.promise;
  let result;
  try {result=await updater.install().catch(e=>e);}finally{gate.resolve();await current;}
  assert.equal(starts,0,'must not claim a staging folder that is being replaced');
  assert.match(result.message,/download|already|busy/i);
});

test('a new file deep in an already-downloaded package must stop installation before dispatch',async t=>{
  const {updater}=await setup(t);
  t.mock.method(updater,'extract',async(archive,destination)=>{
    await mkdir(path.join(destination,'resources/app/client'),{recursive:true});
    await writeFile(path.join(destination,'marker'),await readFile(archive));
    return destination;
  });
  const {staged}=await updater.download();
  const file=path.join(staged.payloadRoot,'resources/app/client/my-world.zip');await writeFile(file,'hand-made copy');
  let starts=0;
  t.mock.method(updater,'startInstaller',async()=>{starts++;return {};});
  const result=await updater.install().catch(e=>e);
  assert.equal(starts,0);
  assert.match(result.message,/changed|again|download/i);
  assert.equal(await readFile(file,'utf8'),'hand-made copy');
});

for(const platform of ['linux','win32']) {
  test(`renamed ${platform} release assets must be filenames, not paths`,()=>{
    const suffix=platform==='linux'?'linux-x64.tar.gz':'win32-x64.zip';
    const select=extra=>selectUpdate([{tag_name:tag,assets:[{name:`SeedHost-2.3.4-${extra}-${suffix}`,size:42,browser_download_url:'http://127.0.0.1:0/fixture'}]}],'2.3.3',platform,'x64');
    assert.ok(select('renamed'));
    for(const extra of ['variant/sub','variant\\sub','variant:sub'])assert.equal(select(extra),null);
  });
}

test('the download writer never unlinks a name claimed while waiting for the response',async t=>{
  const {root,updater}=await setup(t);
  const destination=path.join(root,'current.part');
  const url=new URL('http://127.0.0.1:0/stub');
  t.mock.method(globalThis,'fetch',async()=>{
    await writeFile(destination,'my data',{flag:'wx'});
    return new Response('fixture');
  });
  const result=await updater.streamToFileWith(url,destination,7,()=>{},new AbortController().signal,()=>{}).catch(e=>e);
  assert.equal(await readFile(destination,'utf8'),'my data');
  assert.equal(result.code,'EEXIST');
});

for(const stop of ['before open','awaiting checksum','during extraction']) {
  test(`an interrupted update preserves a late file (${stop}) and can retry`,async t=>{
    const {root,updater}=await setup(t);
    const userPath=path.join(root,tag,stop==='during extraction'?'personal.txt':name+'.part');
    const original=updater.extract.bind(updater);
    let first=true;
    if(stop==='before open') {
      const stream=updater.streamToFile.bind(updater);
      t.mock.method(updater,'streamToFile',async(...args)=>{
        if(first)await writeFile(args[1],'my data',{flag:'wx'});
        return stream(...args);
      });
    }else if(stop==='awaiting checksum') {
      const digest=updater.expectedDigest.bind(updater);
      t.mock.method(updater,'expectedDigest',async(...args)=>{
        if(first){await writeFile(userPath,'my data');throw Error('fixture checksum missing');}
        return digest(...args);
      });
    }else {
      t.mock.method(updater,'extract',async(...args)=>{
        if(first)await writeFile(userPath,'my data');
        return original(...args);
      });
    }
    const failed=await updater.download().catch(e=>e);
    assert.equal(await readFile(userPath,'utf8'),'my data');
    assert.ok(failed instanceof Error,'a changed stage is not eligible for automatic cleanup');
    assert.equal(updater.status().staged,null);
    first=false;
    const next=await updater.download();
    assert.equal(await readFile(path.join(next.staged.payloadRoot,'marker'),'utf8'),'fixture archive');
    assert.equal(await readFile(userPath,'utf8'),'my data');
  });
}

test('a checksum failure still cleans its own unchanged partial archive',async t=>{
  const {root,updater}=await setup(t);
  t.mock.method(updater,'expectedDigest',async()=>'0'.repeat(64));
  await assert.rejects(updater.download(),/SHA-256/);
  assert.deepEqual((await readdir(root,{recursive:true})).filter(n=>n.endsWith('.part')),[]);
});

// Inspect the actual emitted templates only. Never run the helpers or a subprocess in this suite.
test('Windows update must not erase an old rollback copy after a PID is reused',()=>{
  const beforeCopy=APPLY_UPDATE_SCRIPT.split('$null = & $robocopyExe $Target $backup')[0];
  assert.doesNotMatch(beforeCopy,/Remove-Item -LiteralPath \$backup/);
  assert.match(beforeCopy,/Test-Path -LiteralPath \$backup\) \{ throw/);
});

test('Linux packaged update keeps any existing rollback and staging folders',()=>{
  const beforeCopy=APPLY_LINUX_UPDATE_SCRIPT.split('if command -v rsync')[0];
  assert.doesNotMatch(beforeCopy,/rm -rf "\$staging" "\$backup"/);
  for(const slot of ['$staging','$backup'])assert.ok(beforeCopy.includes(`[ -L "${slot}" ]`));
  assert.doesNotMatch(APPLY_LINUX_UPDATE_SCRIPT,/mv "\$backup" "\$target_real"[^\n]*\|\| true/);
});

test('source update leaves old rollback slots out of this retry’s cleanup and rollback',()=>{
  const beforeCheckout=APPLY_LINUX_SOURCE_UPDATE_SCRIPT.split('apply_source() {')[1].split('git checkout --quiet "$TAG"')[0];
  for(const key of ['nm','dist'])assert.ok(beforeCheckout.includes(`.seedhost-update-${key}-backup.$$`));
  assert.doesNotMatch(APPLY_LINUX_SOURCE_UPDATE_SCRIPT.split('if apply_source; then')[0],/rm -rf "\$(NM|DIST)_BACKUP"/);
});

test('old stage cleanup cannot recurse over a file created after the directory scan',async t=>{
  const {updater,release}=await setup(t);
  const {staged}=await updater.download();
  const personal=path.join(staged.directory,'added-late.txt');
  const original=fs.readdir;
  let injected=false;
  fs.readdir=async (directory,...args)=>{
    const entries=await original(directory,...args);
    if(!injected&&directory===staged.payloadRoot){
      injected=true;
      await writeFile(personal,'my late change',{flag:'wx'});
    }
    return entries;
  };
  syncBuiltinESMExports();
  release.available=false;
  try { assert.equal((await updater.check()).staged,null); }
  finally { fs.readdir=original;syncBuiltinESMExports(); }
  assert.ok(injected,'the fixture must cover the actual scan');
  assert.equal(await readFile(personal,'utf8'),'my late change');
});

test('pruning an old empty tag never removes an empty *newer* slot still waiting to download',async t=>{
  const {root,updater}=await setup(t);
  const newer=path.join(root,'v2.3.5');await mkdir(newer);
  await updater.download();
  assert.ok((await lstat(newer)).isDirectory());
});

test('verified stage accepts the same helper left by a failed attempt, then coalesces concurrent retry clicks',async t=>{
  const {updater}=await setup(t);
  const {staged}=await updater.download();
  const helper=path.join(staged.directory,'apply-update.ps1');
  let invoked=0;
  // Simulate the caller's dispatch result. No installer or subprocess is started.
  t.mock.method(updater,'startInstaller',async()=>{
    invoked++;
    if(invoked===1){await writeFile(helper,APPLY_UPDATE_SCRIPT);throw Error('fixture not dispatched');}
    return {fake:true};
  });
  await assert.rejects(updater.install(),/not dispatched/);
  const [first,second]=await Promise.all([updater.install(),updater.install()]);
  assert.equal(invoked,2);assert.deepEqual(first,{fake:true});assert.deepEqual(second,first);
});

test('a late file added during the final staged payload scan must prevent dispatch',async t=>{
  const {updater}=await setup(t);
  const {staged}=await updater.download();
  const personal=path.join(staged.directory,'added-late.txt');
  const original=fs.readdir;
  let injected=false,started=0;
  t.mock.method(updater,'startInstaller',async()=>{started++;return {};});
  fs.readdir=async (directory,...args)=>{
    const entries=await original(directory,...args);
    if(!injected&&directory===staged.payloadRoot){
      injected=true;
      await writeFile(personal,'my late change',{flag:'wx'});
    }
    return entries;
  };
  syncBuiltinESMExports();
  try { await updater.install().catch(()=>{}); }
  finally { fs.readdir=original;syncBuiltinESMExports(); }
  assert.ok(injected);
  assert.equal(started,0);
  assert.equal(await readFile(personal,'utf8'),'my late change');
});

for (const fault of ['checksum','extraction']) {
  test(`an occupied old loose stage stays in place after a failed ${fault}`,async t=>{
    const {updater,release,put}=await setup(t);
    const previous=await put(tag+'/staged/my notes.txt','do not move');
    if(fault==='checksum')t.mock.method(updater,'expectedDigest',async()=>'0'.repeat(64));
    else release.fail=true;
    await assert.rejects(updater.download(),fault==='checksum'?/SHA-256/:/interrupted/);
    assert.equal(await readFile(previous,'utf8'),'do not move');
    assert.equal(updater.status().staged,null);
  });
}
