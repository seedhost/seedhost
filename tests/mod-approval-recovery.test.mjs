import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { readModIndex, sourceMatches } from '../dist/src/core/mod-index.js';
import { materializeSnapshot } from '../dist/src/core/snapshots.js';
import { fakeModrinth, fabricServerDir, modJar } from '../tests/fabric-fixtures.mjs';
import { writePcRecord, readPcRecord, OPTIMIZE_LEVEL } from '../dist/src/core/optimize-service.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'caller-'));
  const identity = await createIdentity();
  const source = await fabricServerDir(root, path.join(root, 'A'));
  const projects = [];
  for (const title of ['Light','Trees']) {
    const slug = title.toLowerCase(), versions = [];
    for (const number of ['1','2']) {
      versions.push({ id: title+'v0'+number, number, date: `2026-0${number}-01T00:00:00Z`, bytes: await modJar(root, { id: slug, name: title, version: number+'.0.0' }) });
    }
    projects.push({ id: title+'123', slug, title, client_side: 'unsupported', versions });
  }
  const { client } = await fakeModrinth(t, projects);
  client.projects = async ids => projects.filter(p => ids.includes(p.id));
  const open = () => new SeedHostApplication(path.join(root, 'profile'), identity, { groupHandbackCheckMs: 0, modrinth: client });
  let app = open();
  t.after(async () => { await app.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  await app.open(); await app.importExisting(source, true);
  const { serverDir, id } = app.activeServer();
  return { app, client, projects, root, serverDir, id,
    install: i => app.installMod({ serverId: id, projectId: projects[i].id, versionId: projects[i].versions[0].id }),
    async reopen() { await app.close(); app = open(); await app.open(); return app; },
    async check() {
      const records = (await readModIndex(serverDir)).mods;
      for (const record of records) {
        assert.ok(await sourceMatches(serverDir, record));
        const project = projects.find(p => p.id === record.source.projectId);
        const version = project.versions.find(v => v.id === record.source.versionId);
        assert.ok((await fs.readFile(path.join(serverDir, 'mods', record.name))).equals(version.bytes));
      }
      return records.map(record => record.source.versionId).sort();
    },
  };
}
async function approve(app, name, args={}) {
  const helper = new AgenticHelper(app, { async chatAgent() { return { content: '', model: 'fixture', quota: null, toolCalls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }; } });
  const proposal = (await helper.sendUserMessage(name)).reply.proposals[0];
  return helper.approveProposal(proposal.id);
}
for (const mode of ['offline', 'partial', 'healthy']) {
  test('Engineer update scan: '+mode, async t => {
    const { app, client, install, reopen, check } = await fixture(t);
    await install(0); await install(1);
    assert.deepEqual(await check(), ['Lightv01','Treesv01']);
    const update = client.updateFor.bind(client);
    const hook = t.mock.method(client,'updateFor',async (id,...rest) => {
      if (mode==='offline' || (mode==='partial' && id==='Light123')) throw new Error('fixture metadata offline');
      return update(id,...rest);
    });
    const scan = await app.describeInstalledMods();
    const outcome = await approve(app,'update_all_mods');
    const first = await check();
    hook.mock.restore();
    const again = await reopen();
    const retry = await approve(again,'update_all_mods');
    const final = await check();
    t.diagnostic(JSON.stringify({ mode, scan:scan.error, status:outcome.status, message:outcome.resultMessage, first, retry:retry.resultMessage, final }));
    assert.deepEqual(final, ['Lightv02','Treesv02']);
    assert.equal(retry.status,'applied');
    assert.equal(outcome.status, mode==='healthy'?'applied':'failed');
  });
}
for (const change of [true,false]) test('Engineer removal at guard; late replacement='+change, async t => {
  const { app, serverDir, root, projects, reopen } = await fixture(t);
  const name='manual.jar', file=path.join(serverDir,'mods',name);
  const original=projects[0].versions[0].bytes, later=projects[1].versions[0].bytes;
  await fs.mkdir(path.dirname(file),{recursive:true}); await fs.writeFile(file,original);
  const guard=app.guardModChange.bind(app);
  let changed=false;
  t.mock.method(app,'guardModChange', async (...args)=>{
    if (args[1]==='remove' && change) { changed=true; await fs.writeFile(file,later); }
    return guard(...args);
  });
  const result=await approve(app,'remove_minecraft_mod',{filename:name});
  const again=await reopen();
  const { storeDir, snapshotId }=again.activeServer();
  await materializeSnapshot(storeDir,snapshotId,path.join(root,'readback'));
  const backed=await fs.readFile(path.join(root,'readback','mods',name));
  const current=await fs.readFile(file).catch(()=>null);
  t.diagnostic(JSON.stringify({changed,status:result.status,message:result.resultMessage,backedOriginal:backed.equals(original),backedLater:backed.equals(later),keptReplacement:!!current?.equals(later)}));
  assert.ok(backed.equals(original)); assert.equal(changed,change);
  if (change) { assert.ok(current?.equals(later)); assert.equal(result.status,'failed'); }
  else { assert.equal(current,null); assert.equal(result.status,'applied'); }
});
for (const mode of ['download error','intact']) test('Bulk update auto-retry '+mode, async t=>{
  const { app, client, install, reopen, check }=await fixture(t);
  await install(0); await install(1);
  const download=client.download.bind(client);
  let lightCalls=0;
  t.mock.method(client,'download',async (file,...args)=>{
    if (file.filename==='light-2.jar' && ++lightCalls===1 && mode==='download error') throw new Error('File integrity check failed');
    return download(file,...args);
  });
  const outcome=await app.updateAllMods();
  const first=await check(), callsBeforeRetry=lightCalls;
  const again=await reopen();
  const retry=await again.updateAllMods();
  t.diagnostic(JSON.stringify({mode,callsBeforeRetry,outcome,first,retry,final:await check()}));
  assert.deepEqual(await check(),['Lightv02','Treesv02']);
  assert.equal(callsBeforeRetry,1);assert.equal(outcome.failed.length,mode==='intact'?0:1);
});

for (const swap of [true,false]) test('same filename and size in Mods, external swap='+swap, async t=>{
  const { app, projects, serverDir, reopen, check } = await fixture(t);
  const name='alias.jar', file=path.join(serverDir,'mods',name);
  await fs.mkdir(path.dirname(file),{recursive:true});
  // Make both synthetic archives the same size via a valid ZIP comment.
  const size=Math.max(...projects.map(p=>p.versions[0].bytes.length));
  for (const p of projects) {
    const v=p.versions[0], needed=size-v.bytes.length;
    assert.equal(v.bytes.readUInt32LE(v.bytes.length-22),0x06054b50);
    v.bytes.writeUInt16LE(needed,v.bytes.length-2);
    v.bytes=Buffer.concat([v.bytes,Buffer.alloc(needed,65)]);
  }
  await fs.writeFile(file,projects[0].versions[0].bytes);
  const before=await app.describeInstalledMods();
  assert.equal(before.mods[0].projectId,'Light123');
  if (swap) await fs.writeFile(file,projects[1].versions[0].bytes);
  const displayed=await app.describeInstalledMods();
  const result=await app.updateAllMods();
  await reopen();
  const actual=await check();
  t.diagnostic(JSON.stringify({swap, size, before:before.mods[0].title, displayed:displayed.mods[0].title, result, actual}));
  assert.deepEqual(actual,[swap?'Treesv02':'Lightv02']);
  assert.equal(displayed.mods[0].projectId,swap?'Trees123':'Light123');
});

for (const swap of [true,false]) test('bulk selection changes between the scan and snapshot, external swap='+swap, async t=>{
  const { app, projects, serverDir, reopen, check }=await fixture(t);
  const name='chosen.jar', file=path.join(serverDir,'mods',name);
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file,projects[0].versions[0].bytes);
  const scan=app.describeInstalledMods.bind(app);
  let first;
  t.mock.method(app,'describeInstalledMods',async ()=>{
    const result=await scan();
    first=result.mods[0].projectId;
    if (swap) await fs.writeFile(file,projects[1].versions[0].bytes);
    return result;
  },{times:1});
  let outcome;
  try { outcome=await app.updateAllMods(); } catch(error) { outcome={error:error.message}; }
  await reopen();
  const actual=await check(), after=await fs.readFile(file).catch(()=>null);
  t.diagnostic(JSON.stringify({swap,first,outcome,actual,kept:!!after?.equals(projects[1].versions[0].bytes)}));
  assert.equal(first,'Light123');
  if (swap) {
    assert.ok(after?.equals(projects[1].versions[0].bytes));
    assert.ok(outcome.error||outcome.failed.length);
  } else assert.deepEqual(actual,['Lightv02']);
});

test('failed download during update does not erase an unrelated newly created manual jar', async t=>{
  const { app, projects, serverDir, client, reopen, check, install }=await fixture(t);
  await install(0);
  const name='new.jar', file=path.join(serverDir,'mods',name);
  let injected=false;
  t.mock.method(client,'download',async ()=>{
    await fs.writeFile(file,projects[1].versions[0].bytes,{flag:'wx'});
    injected=true;
    throw Error('fixture unavailable');
  },{times:1});
  const result=await app.updateMod({kind:'server',name:'light-1.jar'}).catch(error=>error);
  await reopen();
  const actual=await check(), after=await fs.readFile(file).catch(()=>null);
  t.diagnostic(JSON.stringify({injected,receipt:result.message,actual,kept:!!after?.equals(projects[1].versions[0].bytes)}));
  assert.ok(injected);assert.ok(result instanceof Error);
  assert.ok(actual.includes('Lightv01'));
  assert.ok(after?.equals(projects[1].versions[0].bytes));
});

for (const sameTime of [true,false]) test('manual single update after metadata outage: preserve timestamp='+sameTime, async t=>{
  const { app, client, projects, serverDir, reopen, check }=await fixture(t);
  const name='alias.jar', file=path.join(serverDir,'mods',name);
  await fs.mkdir(path.dirname(file),{recursive:true});
  const size=Math.max(...projects.map(p=>p.versions[0].bytes.length));
  for(const p of projects){
    const v=p.versions[0], needed=size-v.bytes.length;
    assert.equal(v.bytes.readUInt32LE(v.bytes.length-22),0x06054b50);
    v.bytes.writeUInt16LE(needed,v.bytes.length-2);
    v.bytes=Buffer.concat([v.bytes,Buffer.alloc(needed,65)]);
  }
  const first=new Date('2026-01-01T00:00:00Z');
  await fs.writeFile(file,projects[0].versions[0].bytes);
  await fs.utimes(file,first,first);
  const before=await app.describeInstalledMods();
  assert.equal(before.mods[0].projectId,'Light123');
  await fs.rm(file);
  await fs.writeFile(file,projects[1].versions[0].bytes);
  if(sameTime) await fs.utimes(file,first,first);
  // The bulk projects endpoint is temporarily unavailable, so adoption leaves this manual.
  t.mock.method(client,'projects',async ()=>{throw Error('fixture projects unavailable');});
  const result=await app.updateMod({kind:'server',name}).catch(error=>({error:error.message}));
  await reopen();
  const actual=await check(), preserved=(await fs.readFile(file).catch(()=>null))?.equals(projects[1].versions[0].bytes);
  t.diagnostic(JSON.stringify({sameTime,result,actual,preserved}));
  if(result.error) assert.ok(preserved);
  else assert.deepEqual(actual,['Treesv02']);
});

for (const change of [true,false]) test('PC Undo record changes during safety backup: '+change,async t=>{
  const { app, id, root, serverDir, reopen }=await fixture(t);
  const profile=path.join(root,'profile');
  const original={executable:process.execPath,args:['-Xmx2G','-jar','server.jar','nogui'],startTimeoutSeconds:90,stopTimeoutSeconds:90};
  const appliedArgs=['-Xmx4G',...original.args.slice(1)];
  await app.saveProfile({...original,args:appliedArgs});
  const record={version:1,level:OPTIMIZE_LEVEL,at:1,serverId:id,previousProfile:original,appliedArgs,loader:'fabric',gameVersion:'26.4',summary:null,before:null,after:null};
  await writePcRecord(profile,record);
  const pin=app.pinNamedBackup.bind(app);
  let fired=false;
  t.mock.method(app,'pinNamedBackup', async(...args)=>{
    await pin(...args);
    if(change) {fired=true; await writePcRecord(profile,{...record,at:2,gameVersion:'26.5'});}
  },{times:1});
  const receipt=await app.undoOptimize(id).catch(error=>({error:error.message}));
  const again=await reopen(), pc=await readPcRecord(profile,id);
  const heap=again.activeServer().profile.args[0];
  t.diagnostic(JSON.stringify({change,fired,receipt,next:pc?.gameVersion,heap}));
  assert.equal(change,fired);
  if(change){assert.equal(pc?.gameVersion,'26.5');assert.equal(heap,'-Xmx4G');assert.ok(receipt.error);}
  else {assert.equal(pc,null);assert.equal(heap,'-Xmx2G');}
});

for (const kind of ['remove','update','bulk']) for (const changed of [true,false]) {
  test(`Installed list binding: ${kind} after replacing the displayed jar=${changed}`, async t=>{
    const { app, projects, serverDir, reopen } = await fixture(t);
    const name = 'clicked.jar', file = path.join(serverDir,'mods',name);
    await fs.mkdir(path.dirname(file),{recursive:true});
    await fs.writeFile(file,projects[0].versions[0].bytes);
    const before = await app.describeInstalledMods();
    assert.equal(before.mods[0].title,'Light');
    const old = (await app.getState()).server.mods.server[0];
    if (changed) await fs.writeFile(file,projects[1].versions[0].bytes);
    const seen = (await app.getState()).server.mods.server[0];
    const action = kind==='remove' ? app.removeMod('server',name,undefined,before.revision)
      : kind==='update' ? app.updateMod({kind:'server',name,revision:before.revision})
      : app.updateAllMods(undefined,before.revision);
    const error = await action.then(()=>null,e=>e);
    await reopen();
    const kept = await fs.readFile(file).catch(()=>null);
    if(changed) {
      assert.ok(kept?.equals(projects[1].versions[0].bytes), 'the replacement was not the file the player saw');
      assert.match(error?.message,/changed/i);
      assert.notEqual(old.fileRevision,seen.fileRevision);
    } else {
      assert.equal(error,null);
      assert.equal(kept,null);
      const index = await readModIndex(serverDir);
      if (kind==='remove') assert.equal(index.mods.length,0);
      else assert.equal(index.mods[0]?.source.versionId,'Lightv02');
    }
    assert.match(before.revision,/^[a-f0-9]{64}$/);
  });
}

test('Bulk update: do not retry a bad download silently or hide it on the next click',async t=>{
  const {app, install, client, check} = await fixture(t);
  await install(0);await install(1);
  const orig = client.download.bind(client);
  let downloads=0;
  t.mock.method(client,'download',async (file,...rest)=>{
    if(file.filename==='light-2.jar' && ++downloads===1)throw new Error('File integrity check failed');
    return orig(file,...rest);
  });
  const first=await app.updateAllMods();
  const initial=await check(), firstCount=downloads;
  const available=(await app.describeInstalledMods()).mods.filter(m=>m.update).map(m=>m.title);
  const second=await app.updateAllMods();
  assert.deepEqual(initial,['Lightv01','Treesv02']);
  assert.equal(firstCount,1);assert.equal(first.failed.length,1);
  assert.deepEqual(available,['Light']);assert.equal(second.updated.length,1);
  assert.deepEqual(await check(),['Lightv02','Treesv02']);
});

test('A PC-only Undo cannot replace launch settings edited while the safety copy was being pinned',async t=>{
  const {app,id,root,reopen}=await fixture(t);
  const profile=path.join(root,'profile');
  const original={executable:process.execPath,args:['-Xmx2G','-jar','server.jar','nogui'],startTimeoutSeconds:90,stopTimeoutSeconds:90};
  const args=heap=>['-Xmx'+heap+'G',...original.args.slice(1)];
  await app.saveProfile({...original,args:args(4)});
  const record={version:1,level:OPTIMIZE_LEVEL,at:1,serverId:id,previousProfile:original,appliedArgs:args(4),loader:'fabric',gameVersion:'26.4',summary:null,before:null,after:null};
  await writePcRecord(profile,record);
  const pin=app.pinNamedBackup.bind(app);
  t.mock.method(app,'pinNamedBackup',async(...a)=>{
    await pin(...a);
    app.activeServer().profile={...original,args:args(6)};
    await app.persist();
  },{times:1});
  const error=await app.undoOptimize(id).then(()=>null,e=>e);
  const again=await reopen();
  assert.equal(again.activeServer().profile.args[0],'-Xmx6G');
  assert.deepEqual(await readPcRecord(profile,id),record);
  assert.match(error?.message,/changed/i);
});

for (const inject of ['other server jar','other player jar','related name','refuse after install','dependency plus refusal','edited sibling','new index','control']) {
  test('A failed mod update only rolls back its own files: '+inject, async t=>{
    const {app,projects,serverDir,client,root,install,reopen}=await fixture(t);
    await install(0);
    const mods=path.join(serverDir,'mods'), file=path.join(mods,'light-1.jar');
    const destination=inject==='other player jar'?path.join(serverDir,'seedhost-client-mods','extra.jar'):
      inject==='related name'?file:path.join(mods,'extra.jar');
    const written=await modJar(root,{id:'fern',name:'Fern',version:'3.0.0'});
    const post=inject==='refuse after install'||inject==='dependency plus refusal';
    if(post){
      projects[0].versions[1].bytes=await modJar(root,{id:'light',name:'Light',version:'2.0.0',depends:{minecraft:'>=26.5'}});
      if(inject==='dependency plus refusal') projects[0].versions[1].dependencies=['Trees123'];
    }
    if(inject==='edited sibling') await fs.writeFile(destination,projects[1].versions[0].bytes);
    const download=client.download.bind(client);
    let fired=false, otherIndex;
    t.mock.method(client,'download',async (info,...rest)=>{
      if(info.filename==='light-2.jar' && !fired){
        fired=true;
        if(inject==='new index'){
          const live=await readModIndex(serverDir);
          otherIndex={...live,target:{...live.target,loader:'fabric',gameVersion:'26.5'}};
          await fs.writeFile(path.join(serverDir,'seedhost-mods.json'),JSON.stringify(otherIndex));
        }else if(inject!=='control'){
          await fs.mkdir(path.dirname(destination),{recursive:true});
          if(inject==='edited sibling')await fs.unlink(destination);
          await fs.writeFile(destination,written,{flag:'wx'});
        }
        if(!post)throw new Error('ordinary connection reset');
      }
      return download(info,...rest);
    });
    const outcome=await app.updateMod({kind:'server',name:'light-1.jar'}).catch(error=>({error:error.message}));
    await reopen();
    const current=await fs.readFile(file).catch(()=>null);
    const other=await fs.readFile(destination).catch(()=>null);
    const index=await readModIndex(serverDir);
    t.diagnostic(JSON.stringify({inject,fired,outcome,kept:other?.equals(written),left:await fs.readdir(mods),target:index.target}));
    assert.equal(fired,true);assert.ok(outcome.error);
    if(post)assert.match(outcome.error,/26\.5/);
    if(inject==='new index'){
      assert.deepEqual(index,otherIndex);
      assert.doesNotMatch(outcome.error,/kept the old version/i);
    } else if(inject==='related name') {
      assert.ok(current?.equals(written));
      assert.doesNotMatch(outcome.error,/kept the old version/i);
      const recoveryRoot=path.join(root,'profile','mod-downloads');
      const copies=(await fs.readdir(recoveryRoot,{recursive:true})).filter(f=>path.basename(f)==='light-1.jar');
      assert.ok(copies.length,'retain a recovery copy of the old mod');
      assert.ok((await fs.readFile(path.join(recoveryRoot,copies[0]))).equals(projects[0].versions[0].bytes));
    } else {
      assert.ok(current?.equals(projects[0].versions[0].bytes));
      assert.ok(index.mods.some(m=>m.source.versionId==='Lightv01'));
      if(inject!=='control')assert.ok(other?.equals(written));
      assert.equal((await fs.readdir(mods)).some(name=>name==='light-2.jar'||name.startsWith('trees-')),false);
      assert.ok(!index.mods.some(m=>m.source.versionId==='Lightv02'||m.source.versionId==='Treesv02'));
    }
    assert.equal((await fs.readdir(serverDir)).includes('seedhost-mod-install.json'),false);
  });
}

for (const manual of ['notes.txt','garden.jar','none']) {
  test('A missing dependency with a misleading name never cleans up another file: '+manual, async t=>{
    const {app, client, serverDir, root, projects} = await fixture(t);
    const {runModPreflight}=await import('../dist/src/core/mod-safety.js');
    const dir=path.join(serverDir,'mods');await fs.mkdir(dir,{recursive:true});
    await fs.writeFile(path.join(dir,'base.jar'),await modJar(root,{id:'base',name:'Base',version:'1.0.0',depends:{light:'*'}}));
    // The repository slug matches the dependency, but the jar does not provide it.
    projects[0].versions[1].bytes=await modJar(root,{id:'other',name:'Other',version:'2.0.0'});
    const download=client.download.bind(client);
    const payload=manual.endsWith('jar')?await modJar(root,{id:'manual',version:'1.0.0'}):Buffer.from('keep me');
    let fired=false;
    t.mock.method(client,'download',async(...args)=>{
      if(!fired&&manual!=='none')await fs.writeFile(path.join(dir,manual),payload,{flag:'wx'});
      fired=true;return download(...args);
    });
    const report=await runModPreflight(app.preflightDeps(app.activeServer(),true,null));
    t.diagnostic(JSON.stringify({manual,fired,files:await fs.readdir(dir),blocking:report.blocking.map(i=>i.file)}));
    assert.equal(fired,true);assert.ok(report.blocking.length);
    assert.equal((await fs.readdir(dir)).includes('light-2.jar'),false);
    if(manual!=='none')assert.deepEqual(await fs.readFile(path.join(dir,manual)),payload);
  });
}

test('A detached bulk row is refused at the actual mutation boundary before changing any file',async t=>{
  const {app,install,check}=await fixture(t);
  await install(0);
  const scan=app.describeInstalledMods.bind(app);
  t.mock.method(app,'describeInstalledMods',async()=>structuredClone(await scan()),{times:1});
  const result=await app.updateAllMods();
  assert.deepEqual(result.updated,[]);
  assert.match(result.failed[0].reason,/changed/);
  assert.deepEqual(await check(),['Lightv01']);
});
