import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
const base = process.cwd();
const core = name => import(pathToFileURL(path.join(base,'dist/src/core',name+'.js')));
const { resolveImportTarget } = await core('server-zip');
const { validateCall } = await core('ipc-policy');
const { readWorldHandoff, forgetWorldHandoff, parseWorldHandoffLink, copyClosedWorld } = await core('world-handoff');
const { importServer, materializeSnapshot } = await core('snapshots');
const main = await fs.readFile(path.join(base,'dist/apps/desktop/main.js'),'utf8');
function slice(source, a, b) {
  const start = source.indexOf(a), end = source.indexOf(b, start);
  assert.ok(start >= 0 && end > start, a);
  return source.slice(start, end);
}
const maps = slice(main, 'const pickedServerZips =', 'const pickedLocations =');
const cases = slice(main, "case 'chooseServerImport':", "case 'importServer':");
async function profile(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'selection-'));
  t.after(() => fs.rm(root, { recursive:true, force:true, maxRetries:5 }));
  return root;
}
for (const mode of ['unchanged','replace root','replace selected file','remove selected file','late file']) {
  test('folder token after selecting nested player data: '+mode, async t => {
    const root = await profile(t), source = path.join(root,'Harbor');
    const rel = path.join('world','playerdata','guest.dat'), file = path.join(source,rel);
    const populate = async value => {
      await fs.mkdir(path.dirname(file),{recursive:true});
      await fs.writeFile(path.join(source,'server.properties'),'level-name=world');
      await fs.writeFile(path.join(source,'world/level.dat'),'map');
      await fs.writeFile(file,value);
    };
    await populate('original');
    const calls = [];
    const deps = { path, randomUUID, lstat:fs.lstat, resolveImportTarget, backend:{
      async importServerFolder(selected,input,_checkAccount,recheck) {
        if(mode==='late file') await fs.writeFile(file,'modified');
        await recheck?.();
        assert.equal(input.eulaAccepted,false);
        const result = await importServer(selected,path.join(root,'managed'));
        const restore = path.join(root,randomUUID());
        await materializeSnapshot(result.storeDir,result.snapshot.id,restore);
        calls.push([input.name,await fs.readFile(path.join(restore,rel),'utf8').catch(e=>e.code)]);
        return {serverId:'stand-in'};
      }, async getState(){return {servers:[]};}
    }};
    const dispatch = new Function(...Object.keys(deps), maps+';return async (method,p)=>{switch(method){'+cases+'}}')(...Object.values(deps));
    const call = (name,p)=>dispatch(name, validateCall(name,p,'file:///test','file:///test',{senderId:1,expectedSenderId:1,isMainFrame:true}));
    const {token,filename} = await call('chooseServerImport',{path:file});
    assert.equal(filename,'Harbor');
    if (mode === 'replace root') { await fs.rename(source,source+'-saved'); await populate('modified'); }
    if (mode === 'replace selected file') { await fs.rename(file,file+'.old'); await fs.writeFile(file,'modified'); }
    if (mode === 'remove selected file') await fs.rm(file);
    const submit = await call('importServerFolder',{token,name:'Harbor A',eulaAccepted:false}).catch(e=>e);
    if (mode === 'unchanged') assert.deepEqual(calls,[['Harbor A','original']]);
    else { assert.deepEqual(calls,[]); assert.match(submit.message,/choose.*again/i); }
  });
}
const handlers = slice(main,'/** The singleplayer world','captureProtocolDeepLink(extractProtocolUrlFromArgv(');
for (const mode of ['unchanged','new level','changed guest','removed guest','edited request','late guest','extra guest']) {
  test('two queued requests: first preview then '+mode, async t => {
    const root = await profile(t), calls = [], signals=[];
    const inbox = path.join(root,'inbox');
    await fs.mkdir(inbox);
    async function send(name){
      const id = randomUUID(), worldDir = path.join(root,name);
      const req = path.join(inbox,id+'.json');
      await fs.mkdir(path.join(worldDir,'playerdata'),{recursive:true});
      await fs.writeFile(path.join(worldDir,'level.dat'),name);
      const guest = path.join(worldDir,'playerdata/guest.dat');
      await fs.writeFile(guest,name);
      const body = {format:1,createdAt:Date.now(),gameVersion:'1.21.4',loader:'fabric',worldDir,worldName:name,mods:[]};
      await fs.writeFile(req,JSON.stringify(body));
      return {id,worldDir,req,guest,body,url:'seedhost://import-world?id='+id};
    }
    const deps = {handoffDir:inbox,path,lstat:fs.lstat,readWorldHandoff,forgetWorldHandoff,parseWorldHandoffLink,
      parsePremiumReturnDeepLink:()=>null,captureGroupDeepLink:()=>false,
      window:{isDestroyed:()=>false, webContents:{isDestroyed:()=>false,send:(...args)=>signals.push(args)}},
      backend:{async importSingleplayerWorld(world,input) {
        assert.equal(input.eulaAccepted,false);
        const copy = path.join(root,'copy-'+world.id);
        if (mode==='late guest' && input.name==='A') await fs.writeFile(path.join(world.worldDir,'playerdata','guest.dat'),'late');
        await copyClosedWorld(world.worldDir,copy,undefined,world.playerRevision);
        calls.push([input.name,await fs.readFile(path.join(copy,'playerdata/guest.dat'),'utf8').catch(e=>e.code)]);
      }}
    };
    const queue = new Function(...Object.keys(deps), handlers + `return { arrive:captureProtocolDeepLink, preview:worldHandoffView, submit:importPreviewedWorld };`)(...Object.values(deps));
    const a=await send('Ocean'),b=await send('River');
    assert.ok(queue.arrive(a.url));
    assert.equal((await queue.preview()).token,a.id);
    assert.ok(queue.arrive(b.url));
    assert.equal((await queue.preview()).token,a.id);
    if (mode === 'changed guest') { await fs.rename(a.guest,a.guest+'.old'); await fs.writeFile(a.guest,'Beach'); }
    if (mode === 'removed guest') await fs.rm(a.guest);
    if (mode === 'extra guest') await fs.writeFile(path.join(a.worldDir,'playerdata','other.dat'),'unknown');
    if (mode === 'new level') await fs.writeFile(path.join(a.worldDir,'level.dat'),'other level');
    if (mode === 'edited request') await fs.writeFile(a.req,JSON.stringify({...a.body,gameVersion:'1.21.3'}));
    const one = await queue.submit(a.id,'A',false).catch(e=>e);
    const next = await queue.preview();
    assert.equal(next.token,b.id);
    await queue.submit(b.id,'B',false);
    assert.equal(await queue.preview(),null);
    if (mode === 'unchanged') assert.deepEqual(calls,[['A','Ocean'],['B','River']]);
    else { assert.deepEqual(calls,[['B','River']]); assert.match(one.message,/changed/i); }
  });
}
