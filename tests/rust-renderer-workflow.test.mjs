import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import fs, { mkdir, mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
const local = name => import(`../dist/src/core/${name}.js`);
const { SeedHostApplication } = await local('application');
const { createIdentity } = await local('peer-transport');
const { validateCall } = await local('ipc-policy');
const { readRustConfig } = await local('rust-config');
const code = await readFile('dist/apps/desktop/main.js', 'utf8');
const renderer = (await readFile('apps/desktop/rust.js', 'utf8')).replaceAll('\r\n','\n');
const pause = () => new Promise(resolve => setImmediate(resolve));
const drive = async until => { for (let i=0; i<300 && !until(); i++) await new Promise(resolve => setTimeout(resolve,10)); assert.ok(until(), 'renderer condition missing'); };
class Field {
  disabled = false; value = ''; hidden = true; textContent = ''; open = false; checked = false;
  dataset = {}; children = []; listeners = new Map(); classList = { add(){}, remove(){}, toggle(){} };
  addEventListener(type, fn) { this.listeners.set(type,fn); }
  fire(type, detail) { return this.listeners.get(type)?.({ detail, target:this, preventDefault(){} }); }
  click() { if (!this.disabled) return this.fire('click'); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  removeAttribute(key) { delete this[key]; }
  showModal() { this.open = true; }
  close() { this.open = false; this.fire('close'); }
}
const caseBlock = (method, next) => code.split(`case '${method}':`)[1].split(`case '${next}':`)[0];
async function setup(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'rust-renderer-'));
  const identity = await createIdentity();
  const backend = new SeedHostApplication(root, identity, { groupHandbackCheckMs:0 });
  t.after(async () => { try { await backend.close(); } finally { await rm(root,{ recursive:true,force:true,maxRetries:5 }); } });
  await backend.open();
  const ids = [], dirs = [];
  for(const name of ['Harbor A','Harbor B']) {
    const { serverId } = await backend.createRustServer({ name, seed: ids.length+22, installNow:false, modFramework:'oxide' });
    ids.push(serverId); dirs.push((await backend.getState()).server.serverDir);
    for(const plugin of ['Lights','Sky']) {
      await backend.installRustPlugin(serverId, {filename:plugin, code:'// placeholder'});
      await backend.writeRustPluginConfig(serverId, plugin, JSON.stringify({marker:name+' '+plugin}));
    }
  }
  const elements = new Map('rust-plugin-list rust-plugin-config-save rust-plugin-config-dialog rust-plugin-config-title rust-plugin-config-text rust-plugin-config-error rust-plugin-config-close rust-update-btn rust-runtime-status rust-install-progress rust-progress-label rust-progress-pct rust-progress-bar setup-rust-form setup-rust-name setup-rust-feedback setup-rust-install-now setup-rust-progress setup-rust-progress-label setup-rust-progress-pct setup-rust-progress-bar setup-rust-create rust-wipe-seed rust-wipe-worldsize rust-cfg-form rust-cfg-seed'.split(' ').map(id => [id,new Field()]));
  const $ = id => elements.get(id) ?? null;
  const window = new Field(), document = { body:{dataset:{}}, getElementById: $, querySelectorAll: () => [], createElement: () => new Field() };
  const toasts = [], writes = [], delays = new Map(), timers = new Map();
  window.seedToast = (message,kind) => toasts.push({message,kind});
  window.dispatchEvent = event => window.fire(event.type,event.detail);
  const bridge = { backend, window, dialog:{ showOpenDialog:()=>controls.pick() }, helperForSelected:async()=>({ status: async()=>({}) }), helpers:{runningGamePorts:async()=>[]}, syncHolderEndpoint(){}, publicAddress:{agentApproved:async()=>false, status:()=>({state:'off'})}, onboardingChecks:()=>({}), appNotice:null,appNoticeAction:null, incomingHandoff:{status:()=>({})},app:{getVersion:()=> 'fixture'} };
  const invoke = async (method, next, payload) => {
    const p = validateCall(method, structuredClone(payload), 'file:///index.html','file:///index.html', { senderId:1, expectedSenderId:1, isMainFrame:true });
    return vm.runInNewContext('(async () => {'+caseBlock(method,next)+'})()', {...bridge,p});
  };
  const controls = { onProgress:null, update:null, create:null };
  window.seedhost = { onEvent: cb => { controls.onProgress = cb; }, async call(method, payload) {
    if (method === 'rustPublicAddressStatus') return { state:'off' };
    if (method === 'getRustInfo') return invoke(method, 'updateRustConfig',payload);
    if (method === 'readRustPluginConfig') {
      const response = await invoke(method,'writeRustPluginConfig',payload);
      const delay = delays.get(payload.pluginName);
      if (delay) { delay.started.resolve(); await delay.gate.promise; }
      return response;
    }
    if (method === 'writeRustPluginConfig') {
      writes.push({world:ids.indexOf(payload.id), name:payload.pluginName, marker:JSON.parse(payload.content).marker});
      return invoke(method,'reloadRustPlugin',payload);
    }
    if (method === 'updateRustServer') return controls.update();
    if (method === 'createRustServer') return controls.create();
    throw new Error('Unexpected call '+method);
  } };
  const delayed = name => { const d = { started:Promise.withResolvers(), gate:Promise.withResolvers() };delays.set(name,d);return d; };
  const select = async index => {
    await backend.selectServer(ids[index]);
    const state = await backend.getState();
    const list = $('rust-plugin-list');
    list.replaceChildren();
    window.fire('seedhost-state-read',state);
    await drive(()=>list.children.length === 2);
  };
  vm.runInNewContext(renderer, { window, document, CustomEvent, setTimeout(fn) {timers.set(fn, fn);return fn;}, clearTimeout(id){timers.delete(id);} });
  await select(0);
  const edit = which => $('rust-plugin-list').children[which].children[1].children[1].click();
  const marker = async (index, plugin) => JSON.parse(await readFile(path.join(dirs[index],'oxide','config',plugin+'.json'),'utf8')).marker;
  return { $, edit, marker, ids, dirs, backend, select, delayed, writes, toasts, timers, controls, invoke };
}

for (const target of ['normal', 'other world', 'other plugin', 'new revision', 'switch back']) {
  test(`delayed Rust plugin editor: ${target}`, async t => {
    const { $, edit, marker, select, delayed, writes, backend, ids } = await setup(t);
    const slow = delayed('Lights');
    const first = edit(0);
    await slow.started.promise;
    if (target === 'other world') await select(1);
    if (target === 'other plugin') await edit(1);
    if (target === 'switch back') { await select(1); await select(0); }
    if (target === 'new revision') { await backend.wipeRustServer(ids[0], { mode:'map', seed:123 }); await select(0); }
    slow.gate.resolve(); await first;
    if ($('rust-plugin-config-dialog').open) await $('rust-plugin-config-save').click();
    console.log(JSON.stringify({ target, writes, A:await marker(0,'Lights'), B:await marker(1,'Lights'), sky:await marker(0,'Sky') }));
    if (target === 'normal') assert.deepEqual(writes,[{ world:0,name:'Lights',marker:'Harbor A Lights' }]);
    if (target === 'switch back' || target === 'new revision') assert.equal(writes.length,0);
    assert.equal(await marker(1,'Lights'),'Harbor B Lights');
    assert.equal(await marker(0,'Sky'),'Harbor A Sky');
  });
}

test('Rust IPC: status and wipe results expose only the public configuration', async t => {
  const { invoke, ids, dirs } = await setup(t);
  // All identifiers and local secrets are generated for this empty scratch world; never print any values.
  const synthetic = (await readRustConfig(dirs[0])).rconPassword;
  const contains = obj => JSON.stringify(obj).includes(synthetic);
  const info = await invoke('getRustInfo','updateRustConfig',{id:ids[0]});
  const state = await invoke('getState','groupAddressSetup',undefined);
  const wipe = await invoke('wipeRustServer','listRustPlugins',{id:ids[0],mode:'map',seed:81});
  const found = { info:contains(info), state:contains(state), wipe:contains(wipe) };
  console.log(JSON.stringify({ syntheticSecretInIpc:found }));
  assert.equal(wipe.config.seed,81);
  assert.deepEqual(found,{info:false,state:false,wipe:false});
});

for(const kind of ['update','create']) {
  test(`progress and controls after ${kind} failure`, async t => {
    const { $, controls, ids, toasts } = await setup(t);
    const setupMode = kind === 'create';
    const btn = $(setupMode ? 'setup-rust-create' : 'rust-update-btn');
    const progress = $(setupMode ? 'setup-rust-progress':'rust-install-progress');
    const other = $(setupMode ? 'rust-install-progress':'setup-rust-progress');
    const status = $(setupMode ? 'setup-rust-feedback':'rust-runtime-status');
    controls[kind] = () => {
      controls.onProgress({type:'rust-progress', ...(!setupMode && {serverId:ids[0]}),progress:{phase:'rust-download', percent:63, detail:'Downloading…'}});
      throw new Error('Fixture drive full');
    };
    $('setup-rust-name').value = 'New Island'; $('setup-rust-install-now').checked = true;
    if (setupMode) await $('setup-rust-form').fire('submit'); else btn.click();
    await pause();
    console.log(JSON.stringify({kind, text:status.textContent, stuck:!progress.hidden, leaked:!other.hidden, disabled:btn.disabled, toasts}));
    assert.equal(btn.disabled,false);
    assert.equal(progress.hidden,true);
    assert.equal(other.hidden,true);
    assert.match(status.textContent,/drive full/);
  });
}

test('a previous done timer cannot hide the next update', async t => {
  const { $, controls, ids, timers } = await setup(t);
  const emit = phase => controls.onProgress({type:'rust-progress',serverId:ids[0],progress:{phase,percent:42,detail:phase}});
  emit('done'); emit('oxide-download');
  for(const fn of [...timers.values()]) fn();
  assert.equal($('rust-install-progress').hidden,false);
  assert.equal($('setup-rust-progress').hidden,true);
});

for(const when of ['editing','after a different revision','first save with new file']) {
  test(`Plugin editor will not overwrite newer settings: ${when}`, async t => {
    const { $, edit, marker, dirs, backend, ids } = await setup(t);
    const file = path.join(dirs[0],'oxide','config','Lights.json');
    if (when==='first save with new file') await rm(file);
    await edit(0);
    assert.equal($('rust-plugin-config-dialog').open,true);
    $('rust-plugin-config-text').value = '{"marker":"draft"}';
    if (when==='after a different revision') await backend.wipeRustServer(ids[0],{mode:'map',seed:84});
    else await writeFile(file, '{"marker":"set by plugin"}');
    await $('rust-plugin-config-save').click();
    assert.equal(await marker(0,'Lights'), when==='after a different revision' ? 'Harbor A Lights' : 'set by plugin');
    assert.equal($('rust-plugin-config-dialog').open,true);
    assert.match($('rust-plugin-config-error').textContent,/changed|reopen/i);
    assert.match($('rust-plugin-config-text').value,/draft/);
    assert.equal(await marker(1,'Lights'),'Harbor B Lights');
  });
}

test('Plugin save: preserve an edit arriving while the replacement is being flushed', async t => {
  const { $, edit, marker, dirs } = await setup(t);
  await edit(0);
  $('rust-plugin-config-text').value='{"marker":"my draft"}';
  const file=path.join(dirs[0],'oxide','config','Lights.json');
  const {syncBuiltinESMExports}=await import('node:module');
  const open=fs.open;
  let raced=false;
  fs.open=async (target,...rest)=>{
    const handle=await open(target,...rest);
    if (String(target).startsWith(file+'.') && String(target).endsWith('.tmp')) {
      const sync=handle.sync.bind(handle);
      handle.sync=async()=>{ await sync(); await writeFile(file,'{"marker":"arrived after staging"}'); raced=true; };
    }
    return handle;
  };
  syncBuiltinESMExports();
  try { await $('rust-plugin-config-save').click(); } finally {fs.open=open;syncBuiltinESMExports();}
  assert.equal(raced,true);
  assert.equal(await marker(0,'Lights'),'arrived after staging');
  assert.equal($('rust-plugin-config-dialog').open,true);
  assert.match($('rust-plugin-config-error').textContent,/changed/i);
  assert.deepEqual((await readdir(path.dirname(file))).filter(x=>x.endsWith('.tmp')),[]);
});

for(const mode of ['same','different revision','different world','cancelled']) {
  test(`Rust plugin install checks target again after file dialog: ${mode}`, async t => {
    const {backend,ids,dirs,invoke,controls,select} = await setup(t);
    const incoming=path.join(path.dirname(dirs[0]),'DemoPicker.cs');
    await writeFile(incoming,'//synthetic picker input');
    controls.pick=async()=>{
      if(mode==='different revision') await backend.wipeRustServer(ids[0],{mode:'map',seed:414});
      if(mode==='different world') await select(1);
      return { canceled:mode==='cancelled', filePaths:[incoming] };
    };
    const run=invoke('pickInstallRustPlugin','installRustPluginSource',{id:ids[0]});
    if(mode.startsWith('different')) await assert.rejects(run,/changed|reopen/i);
    else assert.equal((await run).length,Number(mode==='same'));
    for(const [i,dir] of dirs.entries()) assert.equal((await readdir(path.join(dir,'oxide','plugins'))).includes('DemoPicker.cs'),i===0 && mode==='same');
  });
}

for (const field of ['identity','modFramework']) {
  test(`Rust settings do not silently redirect ${field} outside the dedicated flow`,async t=>{
    const {invoke,ids,dirs} = await setup(t);
    const current = await readRustConfig(dirs[0]);
    await assert.rejects(invoke('updateRustConfig','setRustModFramework',{id:ids[0],patch:{[field]:field==='identity'?'other':'vanilla'}}),/Rust|setting/i);
    assert.equal((await readRustConfig(dirs[0]))[field],current[field]);
  });
}
