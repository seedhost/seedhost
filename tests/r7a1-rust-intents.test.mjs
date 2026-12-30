// Node-only event model. Real rust.js controller, compiled IPC case bodies and core;
// no browser, window, UI driver, real public-address lookup, process or game.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';
import { readRustConfig } from '../dist/src/core/rust-config.js';

const code=await fs.readFile('dist/apps/desktop/main.js','utf8');
const controller=await fs.readFile('apps/desktop/rust.js','utf8');
const page=await fs.readFile('apps/desktop/index.html','utf8');
const read=file=>fs.readFile(file,'utf8').catch(err=>{if(err.code==='ENOENT')return null;throw err;});
const turn=()=>new Promise(resolve=>setImmediate(resolve));
class Control {
  disabled=false; hidden=false; open=false; type='text'; checked=false; value=''; returnValue='';
  textContent=''; children=[]; dataset={}; handlers=new Map(); classList={add(){},toggle(){},remove(){}};
  addEventListener(type,fn){this.handlers.set(type,fn);}
  fire(type,detail){return this.handlers.get(type)?.({target:this,detail,preventDefault(){}});}
  click(){if(!this.disabled&&!this.hidden)return this.fire('click');}
  replaceChildren(...children){this.children=children;}
  append(...children){this.children.push(...children);}
  removeAttribute(key){delete this[key];}
  showModal(){this.open=true;}
  close(){this.open=false;return this.fire('close');}
  reportValidity(){return true;}
  get valueAsNumber(){return Number(this.value);}
}
async function fixture(t){
  const root=await fs.mkdtemp(path.join(tmpdir(),'r7-intent-'));
  const ident=await createIdentity();
  const make=()=>new SeedHostApplication(root,ident,{groupHandbackCheckMs:0,groupDisbandCheckMs:0});
  let backend=make();
  t.after(async()=>{try{await backend.close();}finally{await fs.rm(root,{recursive:true,force:true,maxRetries:5});}});
  await backend.open();
  const create=(name,maxPlayers)=>backend.createRustServer({name,seed:82,worldSize:3100,pve:true,maxPlayers,installNow:false,modFramework:'oxide'});
  const {serverId:other}=await create('Other island',28);
  const sibling=backend.activeServer().serverDir;
  const {serverId:id}=await create('Current island',36);
  const dir=backend.activeServer().serverDir;
  const bp=path.join(dir,'server/seedhost/player.blueprints.5.db');
  const plugin=path.join(dir,'oxide/plugins/Reef.cs');
  await backend.installRustPlugin(id,{filename:'Reef.cs',code:'// only on earlier revision'});
  await fs.writeFile(bp,'earlier progress');await backend.createSnapshot(id);
  const earlier=backend.activeServer().snapshotId;
  await backend.installRustPlugin(id,{filename:'Reef.cs',code:'// current'});
  await fs.writeFile(bp,'current progress');
  await backend.updateRustConfig(id,{maxPlayers:52,pve:false,worldSize:4200});
  const current=backend.activeServer().snapshotId;
  assert.notEqual(current,earlier);
  const controls=new Map();
  for (const [,name] of page.matchAll(/id="(rust-(?:cfg-|wipe-)[a-z0-9-]+|rust-plugin-list|rust-workspace|rust-runtime-status)"/g))controls.set(name,new Control());
  const $=name=>controls.get(name)??null;
  $('rust-cfg-pve').type='checkbox';
  const window=new Control(),document={body:{dataset:{}},activeElement:null,getElementById:$,querySelectorAll:()=>[],createElement:()=>new Control()};
  const messages=[],calls=[],errors=[],tasks=[];
  window.seedToast=(text,kind)=>messages.push({text,kind});
  window.dispatchEvent=ev=>window.fire(ev.type,ev.detail);
  const invoke=async(method,payload)=>{
    const p=validateCall(method,structuredClone(payload),'file:///index.html','file:///index.html',{senderId:1,expectedSenderId:1,isMainFrame:true});
    const body=code.split(`case '${method}':`)[1].split(/\bcase '/)[0];
    return vm.runInNewContext(`(async()=>{${body}})()`,{backend,p});
  };
  const state={};
  window.seedhost={call(method,payload){
    if(method==='rustPublicAddressStatus')return Promise.resolve({state:'off'});
    if(method!=='getRustInfo')calls.push({method,payload:structuredClone(payload)});
    const task=(async()=>{
      try{
        const result=await invoke(method,payload);
        if(method==='getRustInfo'&&state.gate){
          const gate=state.gate;state.gate=null;gate.started.resolve();await gate.release.promise;
        }
        return result;
      }catch(e){errors.push(e.message);throw e;}
    })();
    tasks.push(task);return task;
  }};
  vm.runInNewContext(controller,{window,document,CustomEvent,setTimeout,clearTimeout});
  const refresh=async()=>window.fire('seedhost-state-read',await backend.getState());
  const settle=async()=>{do{await Promise.allSettled(tasks.splice(0));await turn();}while(tasks.length);};
  const delayed=async()=>{
    const gate=state.gate={started:Promise.withResolvers(),release:Promise.withResolvers()};
    await refresh();await gate.started.promise;return gate.release.resolve;
  };
  const reopen=async()=>{await backend.close();backend=make();await backend.open();return backend;};
  await refresh();await settle();
  assert.deepEqual(errors,[]);assert.equal($('rust-cfg-maxplayers').value,'52');
  assert.equal($('rust-plugin-list').children.length,1);
  return {$,backend,other,sibling,id,dir,bp,plugin,earlier,current,refresh,delayed,settle,reopen,messages,calls,errors};
}

for(const [action,phase] of [['settings','normal'],['settings','new revision'],['settings','refresh complete'],
  ['remove','normal'],['remove','new revision'],['full wipe','normal'],['full wipe','cancel'],['full wipe','other island'],['full wipe','new revision']]){
  test(`Rust ${action} must not use controls from another revision: ${phase}`,{timeout:30000},async t=>{
    const f=await fixture(t),{$,backend}=f;
    const old=phase==='new revision'||phase==='refresh complete';
    if(action==='full wipe'){
      $('rust-wipe-seed').value='100';$('rust-wipe-full-btn').click();
      assert.ok($('rust-wipe-confirm').open);
    }
    if(action==='settings')$('rust-cfg-hostname').value='Island renamed';
    if(old){await backend.restoreSnapshot(f.earlier);assert.notEqual(backend.activeServer().snapshotId,f.current);}
    if(phase==='other island')await backend.selectServer(f.other);
    let release;
    if(phase==='new revision')release=await f.delayed();
    else if(phase!=='normal'){await f.refresh();await f.settle();}
    try{
      if(action==='full wipe'){
        const dialog=$('rust-wipe-confirm');
        if(dialog.open){dialog.returnValue=phase==='cancel'?'cancel':'wipe';dialog.close();}
      }else if(!$('rust-workspace').hidden){
        if(action==='settings'&&!$('rust-cfg-save').disabled)$('rust-cfg-form').fire('submit');
        if(action==='remove')$('rust-plugin-list').children[0]?.children[1]?.children.find(btn=>btn.textContent==='Remove')?.click();
      }
    }finally{release?.();}
    await f.settle();
    const reopened=await f.reopen();
    const {worldSize,maxPlayers,pve,hostname}=await readRustConfig(f.dir);
    const bp=await read(f.bp),plugin=await read(f.plugin);
    t.diagnostic(JSON.stringify({action,phase,methods:f.calls.map(c=>c.method),messages:f.messages,worldSize,maxPlayers,pve,hostname,bp,plugin}));
    assert.equal((await readRustConfig(f.sibling)).maxPlayers,28);
    assert.equal(reopened.activeServer().id,phase==='other island'?f.other:f.id);
    if(phase==='normal'||phase==='refresh complete'){assert.equal(f.calls.length,1);assert.deepEqual(f.errors,[]);}
    if(phase==='other island'||phase==='cancel')assert.deepEqual(f.calls,[]);
    assert.deepEqual([worldSize,maxPlayers,pve],old?[3100,36,true]:[4200,52,false], 'an unrelated settings save must not roll back the newer configuration');
    if(action==='settings'&&(phase==='normal'||phase==='refresh complete'))assert.equal(hostname,'Island renamed');
    assert.equal(bp,action==='full wipe'&&phase==='normal'?null:old?'earlier progress':'current progress');
    assert.equal(plugin,action==='remove'&&phase==='normal'?null:old?'// only on earlier revision':'// current');
  });
}
