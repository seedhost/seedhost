import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { addPackToLauncher, instanceName, launcherEnvironment } from '../dist/src/core/launchers.js';
import { PACK_MARKER, markerData } from '../dist/src/core/launcher-sync.js';

async function scratch(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'r6a4-'));
  t.after(() => fs.rm(root, { recursive:true, force:true, maxRetries:5 }));
  return root;
}
async function put(file, bytes) {
  await fs.mkdir(path.dirname(file), {recursive:true});
  await fs.writeFile(file, bytes);
  return file;
}
const exists = file => fs.lstat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
const redirect = (target, link) => fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');

async function setup(t) {
  const home = await scratch(t), prompts = [];
  const host = launcherEnvironment({platform:'win32',home,env:{APPDATA:home,LOCALAPPDATA:home},cores:4,totalMiB:8192,
    isRunning:async()=>false, open:async () => { prompts.push('would open'); }, fetchJson:async () => ({id:'fabric-fixture',inheritsFrom:'1.21.1'})});
  const data = path.join(home,'PrismLauncher');
  const cfg = await put(path.join(data,'prismlauncher.cfg'),'[General]\nInstanceDir=Custom\n');
  await put(path.join(home,'Programs/Minecraft Launcher/MinecraftLauncher.exe'),'');
  const mc = path.join(home,'.minecraft');
  const profiles = await put(path.join(mc,'launcher_profiles.json'),JSON.stringify({profiles:{old:{name:'Existing'}}}));
  const pack = { name:'Lake', gameVersion:'1.21.1', loader:'fabric',loaderVersion:'0.16.9',
    files:[{name:'config/level.txt',path:await put(path.join(home,'source'),'preset')}],
    extra:[{name:PACK_MARKER,data:markerData(randomUUID())}] };
  const name = instanceName(pack.name);
  const add = (id,register) => addPackToLauncher(id,pack,{register,handoverDir:home,downloadsDir:home,
    writeMrpack:async () => assert.fail('not a Modrinth handoff')},host);
  const target = path.join(data,'Custom',name);
  const temp = path.join(data,'Custom','.tmp');
  const stage = async () => path.join(temp,(await fs.readdir(temp))[0]);
  return {home, data, cfg, mc, profiles, pack, name, add, prompts, target, stage};
}

for (const change of ['extra file during veto','edited preset during veto','manual instance.cfg','changed manifest','opt out','unchanged']) {
  test(`Prism interrupted handoff: ${change}`, async t => {
    const {add,target,stage} = await setup(t);
    const manual = 'player decision';
    let original, relative;
    const result = await add('prism',async () => {
      original = await stage();
      if (change === 'unchanged') return;
      if (change === 'opt out') return fs.rm(path.join(original,'minecraft',PACK_MARKER));
      relative = { 'extra file during veto':'minecraft/notes.txt', 'edited preset during veto':'minecraft/config/level.txt',
        'manual instance.cfg':'instance.cfg', 'changed manifest':'mmc-pack.json' }[change];
      await put(path.join(original,relative),manual);
      if (change.includes('veto')) throw new Error('fixture registration interrupted');
    }).catch(error=>error);
    const published = await exists(target);
    const retained = !relative || (await fs.readFile(path.join(published?target:original,relative),'utf8').catch(()=>null)) === manual;
    t.diagnostic(`published=${published} retained=${retained} result=${result.state ?? result.message}`);
    if (change === 'unchanged') {
      assert.equal(result.state,'done'); assert.ok(published); assert.equal(await exists(original),false);
      assert.equal(await fs.readFile(path.join(target,'minecraft/config/level.txt'),'utf8'),'preset');
      return;
    }
    assert.ok(retained,'the player file must survive the failed registration');
    assert.ok(result instanceof Error,'a changed handoff must not be published');
    assert.equal(published,false);
    const retry = await add('prism',async()=>{});
    assert.equal(retry.state,'done');
    assert.equal(await fs.readFile(path.join(target,'minecraft/config/level.txt'),'utf8'),'preset');
    if (relative) assert.equal(await fs.readFile(path.join(original,relative),'utf8'),manual);
  });
}

for (const veto of [false,true]) {
  test(`A swapped staging folder is not a Prism handoff or rollback target (veto=${veto})`, async t => {
    const {home,add,target,stage} = await setup(t);
    let current;
    const original = path.join(home,'previous staging');
    const result = await add('prism',async () => {
      current = await stage();
      await fs.rename(current, original);
      await put(path.join(current,'private.txt'),'another folder');
      if (veto) throw new Error('veto');
    }).catch(error=>error);
    t.diagnostic(`published=${await exists(target)}, player folder remains=${await exists(current)}`);
    assert.ok(result instanceof Error);
    assert.equal(await exists(target),false);
    assert.deepEqual(await fs.readdir(current),['private.txt']);
    assert.equal(await fs.readFile(path.join(current,'private.txt'),'utf8'),'another folder');
    assert.equal(await fs.readFile(path.join(original,'minecraft/config/level.txt'),'utf8'),'preset');
    assert.equal((await add('prism',async()=>{})).state,'done');
  });
}

for (const change of ['new preferred profile','preset edited','marker removed','replaced games folder','unchanged']) {
  test(`Minecraft profile awaiting publication: ${change}`,async t=>{
    const {home,mc,profiles,pack,name,add}=await setup(t);
    const preferred=path.join(mc,'launcher_profiles_microsoft_store.json');
    const games=path.join(mc,'seedhost'), target=path.join(games,name);
    const data=path.join(target,'config/level.txt'), marker=path.join(target,PACK_MARKER);
    const original=await fs.readFile(profiles,'utf8');
    const write=fs.writeFile;
    let changed=false;
    fs.writeFile=async (file,...args)=>{
      await write(file,...args);
      if (!file.startsWith(profiles+'.seedhost-')) return;
      changed=true;
      if(change==='new preferred profile')await write(preferred,original);
      if(change==='preset edited')await write(data,'player override');
      if(change==='marker removed')await fs.unlink(marker);
      if(change==='replaced games folder'){
        await fs.rename(games,path.join(home,'original instances'));
        await put(data,'personal pack');
      }
    };
    syncBuiltinESMExports();
    let result;
    try { result=await add('minecraft',async()=>{}).catch(error=>error); }
    finally {fs.writeFile=write;syncBuiltinESMExports();}
    assert.ok(changed);
    const profile=await fs.readFile(profiles,'utf8');
    t.diagnostic(`profile changed=${original!==profile}; state=${result.state??'refused'}`);
    if(change==='unchanged') {
      assert.equal(result.state,'done');
      assert.equal(Object.keys(JSON.parse(profile).profiles).length,2);
      return;
    }
    assert.ok(result instanceof Error);
    assert.equal(profile,original);
    if(change==='preset edited')assert.equal(await fs.readFile(data,'utf8'),'player override');
    if(change==='replaced games folder')assert.equal(await fs.readFile(data,'utf8'),'personal pack');
    if(change==='new preferred profile')assert.equal(await fs.readFile(preferred,'utf8'),original);
    const retry=await add('minecraft',async()=>{});
    assert.equal(retry.state,'done');
    const chosen=change==='new preferred profile'?preferred:profiles;
    const saved=Object.values(JSON.parse(await fs.readFile(chosen,'utf8')).profiles);
    const added=saved.find(row=>row.name===retry.instance);
    assert.equal(await fs.readFile(path.join(added.gameDir,'config/level.txt'),'utf8'),'preset');
    assert.deepEqual(await fs.readFile(path.join(added.gameDir,PACK_MARKER)),pack.extra[0].data);
  });
}

test('Changed Minecraft library during registration: leave the replacement and its version directory alone',async t=>{
  const {home,mc,profiles,add}=await setup(t);
  const original=await fs.readFile(profiles,'utf8');
  const result=await add('minecraft',async()=>{
    await fs.rename(mc,path.join(home,'old-launcher'));
    await put(profiles,original);
    await fs.mkdir(path.join(mc,'seedhost'));
  }).catch(e=>e);
  t.diagnostic(`new root entries: ${await fs.readdir(mc)}, would publish=${result.state==='done'}`);
  assert.ok(result instanceof Error);
  assert.equal(await fs.readFile(profiles,'utf8'),original);
  assert.deepEqual(await fs.readdir(path.join(mc,'seedhost')),[]);
  assert.equal(await exists(path.join(mc,'versions')),false);
  assert.equal((await add('minecraft',async()=>{})).state,'done');
});

for (const route of ['original','redirected','changed during registration','changed after compression']) {
  test(`CurseForge download location: ${route}`,async t=>{
    const {home,pack}=await setup(t);
    const downloads=path.join(home,'downloads'), alternate=path.join(home,'player files');
    await fs.mkdir(alternate);await fs.mkdir(downloads);
    await put(path.join(home,'Programs/CurseForge Windows/CurseForge.exe'),'');
    const opened=[];
    const host=launcherEnvironment({platform:'win32',home,env:{APPDATA:home,LOCALAPPDATA:home},cores:4,totalMiB:8192,
      isRunning:async()=>false,open:async (...args)=>{opened.push(args);},fetchJson:async()=>assert.fail('no network')});
    const redirectNow=async()=>{
      await fs.rename(downloads,path.join(home,'before'));
      await redirect(alternate,downloads);
    };
    if (route==='redirected') await redirectNow();
    const rename=fs.rename;
    let replacement;
    if(route==='changed after compression'){
      fs.rename=async(from,to)=>{
        await rename(from,to);
        if(path.dirname(to)===downloads && to.endsWith('.tmp')) {
          await redirectNow();replacement=await put(to,'notes');
        }
      };
      syncBuiltinESMExports();
    }
    const add=(register)=>addPackToLauncher('curseforge',pack,{downloadsDir:downloads,handoverDir:home,register,
      writeMrpack:async()=>assert.fail('no mrpack')},host);
    let result;
    try { result=await add(async()=>{if(route==='changed during registration') await redirectNow();}).catch(e=>e); }
    finally { fs.rename=rename;syncBuiltinESMExports(); }
    t.diagnostic(`result=${result.state??'failed'} opened=${opened.length} alternate=${await fs.readdir(alternate)}`);
    if(route.startsWith('changed')){
      if(route==='changed after compression') {
        assert.ok(replacement);assert.equal(await fs.readFile(replacement,'utf8'),'notes');
      }
      assert.equal(opened.length,0);
      assert.ok(result instanceof Error);
      assert.equal((await fs.readdir(alternate)).some(n=>n.endsWith('.zip')),false);
      result=await add();
    }
    assert.equal(result.state,'pick');assert.equal(opened.length,1);
    assert.equal((await fs.readFile(result.file)).subarray(0,2).toString(),'PK');
  });
}

for (const choice of ['redirect','ordinary','hard link']) {
  test(`Modrinth handoff cache: ${choice}`,async t=>{
    const {home,pack}=await setup(t);
    await put(path.join(home,'Modrinth App/Modrinth App.exe'),'');
    let opened=0;
    const host=launcherEnvironment({platform:'win32',home,env:{APPDATA:home,LOCALAPPDATA:home},cores:4,totalMiB:8192,
      isRunning:async()=>false,open:async()=>{opened++;},fetchJson:async()=>assert.fail('no network')});
    const folder=path.join(home,'seedhost-packs'), external=path.join(home,'player');
    await fs.mkdir(external);
    if(choice==='redirect') await redirect(external,folder);
    const dir=path.join(folder,randomUUID());
    const file=await put(path.join(dir,'Lake (SeedHost).mrpack'),'old bytes');
    if(choice==='hard link')await fs.link(file,path.join(external,'copied'));
    const old=new Date(Date.now()-48*60*60*1000);
    await fs.utimes(file,old,old);await fs.utimes(dir,old,old);
    const options={handoverDir:home,downloadsDir:home,writeMrpack:async file=>fs.writeFile(file,'new bytes')};
    const result=await addPackToLauncher('modrinth',pack,options,host).catch(e=>e);
    t.diagnostic(`retained=${await exists(file)} result=${result.state??'failed'} opened=${opened}`);
    if(choice==='ordinary')assert.equal(await exists(file),false);
    else assert.equal(await fs.readFile(file,'utf8'),'old bytes');
    if(choice==='redirect') {
      assert.ok(result instanceof Error);assert.equal(opened,0);
      assert.deepEqual(await fs.readdir(external),[path.basename(dir)]);
      await fs.unlink(folder);
      assert.equal((await addPackToLauncher('modrinth',pack,options,host)).state,'handed');
    } else assert.equal(result.state,'handed');
    assert.equal(opened,1);
  });
}

for(const launcher of ['minecraft','prism','curseforge']) for(const applied of [false,true]) {
  test(`${launcher} final publication: ${applied?'reply lost':'blocked before write'}`,async t=>{
    const {home,mc,profiles,add,target,name,pack}=await setup(t);
    await put(path.join(home,'Programs/CurseForge Windows/CurseForge.exe'),'');
    const curse=launcher==='curseforge', game=launcher==='minecraft'?path.join(mc,'seedhost',name):path.join(target,'minecraft');
    const final=curse?path.join(home,name+' for CurseForge.zip'):launcher==='minecraft'?profiles:target;
    const method=curse?'link':'rename', original=fs[method];
    let hit=false;
    fs[method]=async(from,to)=>{
      if (to!==final)return original(from,to);
      hit=true;
      if(applied) await original(from,to);
      throw Object.assign(Error('publication interrupted'),{code:'EIO'});
    };
    syncBuiltinESMExports();
    const call=()=>curse?addPackToLauncher('curseforge',pack,{downloadsDir:home,handoverDir:home,writeMrpack:async()=>assert.fail()},
      launcherEnvironment({platform:'win32',home,env:{APPDATA:home,LOCALAPPDATA:home},open:async()=>{},isRunning:async()=>false,fetchJson:async()=>assert.fail()})):add(launcher,async()=>{});
    let result;
    try {result=await call().catch(e=>e);}finally {fs[method]=original;syncBuiltinESMExports();}
    assert.ok(hit);
    const count=Object.keys(JSON.parse(await fs.readFile(profiles,'utf8')).profiles).length;
    t.diagnostic(`profiles=${count}, instance=${await exists(curse?final:game)}, state=${result.state??'failed'}`);
    if(!applied){
      assert.ok(result instanceof Error);assert.equal(count,1);
      assert.equal(await exists(curse?final:game),false);
      result=await call();
    }
    assert.equal(result.state,curse?'pick':'done');
    if(curse)assert.equal((await fs.readFile(final)).subarray(0,2).toString(),'PK');
    else {
      assert.equal(await fs.readFile(path.join(game,'config/level.txt'),'utf8'),'preset');
      assert.deepEqual(await fs.readFile(path.join(game,PACK_MARKER)),pack.extra[0].data);
    }
  });
}

test('A profile edit observed before final rename cannot be overwritten by the staged profile',async t=>{
  const {add,profiles}=await setup(t);
  const stat=fs.lstat;
  const edit=JSON.stringify({profiles:{old:{name:'Player edit'}}});
  let changed=false;
  fs.lstat=async(file,...args)=>{
    const info=await stat(file,...args);
    if(!changed&&file.startsWith(profiles+'.seedhost-')) {changed=true;await fs.writeFile(profiles,edit);}
    return info;
  };
  syncBuiltinESMExports();
  let out;
  try {out=await add('minecraft',async()=>{}).catch(e=>e);}finally {fs.lstat=stat;syncBuiltinESMExports();}
  assert.ok(changed,'must exercise staged profile identity check');
  assert.equal(await fs.readFile(profiles,'utf8'),edit);
  assert.ok(out instanceof Error);
});
