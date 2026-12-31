import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import fs, { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { addPackToLauncher, instanceName, launcherEnvironment } from '../dist/src/core/launchers.js';
import { PACK_MARKER, markerData, syncLauncherPack } from '../dist/src/core/launcher-sync.js';
import { readZip } from '../dist/src/core/zip.js';

async function fake(t) {
  const root=await mkdtemp(path.join(process.env.TMPDIR,'launcher-publish-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
  const put=async (name,data)=>{const file=path.join(root,name);await mkdir(path.dirname(file),{recursive:true});await writeFile(file,data);return file;};
  const opened=[];
  const host=launcherEnvironment({platform:'win32',home:root,env:{APPDATA:root,LOCALAPPDATA:root},cores:8,totalMiB:8192,
    open:async (cmd,args)=>{assert.ok(cmd.startsWith(root));opened.push(args);}, isRunning:async()=>false,fetchJson:async()=>({id:'fabric-local',inheritsFrom:'1.21.1'})});
  // Empty files stand in for installed launchers. No executable or OS launcher is used.
  for(const name of ['Programs/Minecraft Launcher/MinecraftLauncher.exe','Programs/PrismLauncher/prismlauncher.exe','Programs/CurseForge Windows/CurseForge.exe','Modrinth App/Modrinth App.exe'])await put(name,'');
  const profiles=await put('.minecraft/launcher_profiles.json',JSON.stringify({profiles:{manual:{name:'Manual'}}}));
  await put('PrismLauncher/prismlauncher.cfg','[General]\nInstanceDir=My custom instances\nIconsDir=My icons\n');
  const id=randomUUID();
  const pack={ name:'Green Fields',gameVersion:'1.21.1',loader:'fabric',loaderVersion:'0.16.9',icon:Buffer.from('fake picture'),
    files:[{name:'config/custom.txt',path:await put('input/config.txt','preset')}],extra:[{name:PACK_MARKER,data:markerData(id)}] };
  const options={ handoverDir:root,downloadsDir:path.join(root,'my downloads'),writeMrpack:async file=>writeFile(file,'synthetic archive') };
  const add=(launcher,register)=>addPackToLauncher(launcher,pack,{...options,register},host);
  const name=instanceName(pack.name);
  const prism=path.join(root,'PrismLauncher/My custom instances',name), minecraft=path.join(root,'.minecraft/seedhost',name);
  const version=path.join(root,'.minecraft/versions/fabric-local/fabric-local.json');
  return {root,put,host,id,pack,profiles,add,options,opened,prism,minecraft,name,version};
}
const entries=async dir=>readdir(dir).catch(e=>{if(e.code!=='ENOENT')throw e;return [];});

for(const launcher of ['minecraft','prism','curseforge','modrinth']) {
  test(`${launcher}: failed registration leaves no published pack or shared assets, retry publishes once`,async t=>{
    const {root,profiles,opened,add,options,prism,minecraft,version}=await fake(t);
    const original=await readFile(profiles);
    await assert.rejects(add(launcher,async()=>{throw Error('registration interrupted');}),/registration interrupted/);
    assert.deepEqual(opened,[]);
    assert.ok((await readFile(profiles)).equals(original));
    assert.deepEqual(await entries(minecraft),[]);assert.deepEqual(await entries(prism),[]);
    assert.deepEqual(await entries(path.join(root,'seedhost-packs')),[]);
    assert.deepEqual(await entries(options.downloadsDir),[]);
    assert.deepEqual(await entries(path.join(root,'PrismLauncher/My icons')),[]);
    await assert.rejects(readFile(version),{code:'ENOENT'});
    const result=await add(launcher,async()=>{});
    assert.equal(opened.length,1);
    if(launcher==='prism')assert.equal(await readFile(path.join(prism,'minecraft/config/custom.txt'),'utf8'),'preset');
    if(launcher==='minecraft')assert.equal(JSON.parse(await readFile(version,'utf8')).id,'fabric-local');
    assert.equal(result.state,launcher==='modrinth'?'handed':launcher==='curseforge'?'pick':'done');
  });
}

test('CurseForge: a concurrent downloads file is never overwritten by a delayed export',async t=>{
  const {add,options,name}=await fake(t);
  const player=path.join(options.downloadsDir,`${name} for CurseForge.zip`);
  const outcome=await add('curseforge',async()=>writeFile(player,'my previous backup')).catch(e=>e);
  assert.equal(await readFile(player,'utf8'),'my previous backup');
  const success=outcome instanceof Error?await add('curseforge',async()=>{}):outcome;
  assert.notEqual(success.file,player);
  assert.ok((await readZip(success.file)).some(file=>file.name==='overrides/config/custom.txt'));
  assert.equal((await entries(options.downloadsDir)).length,2);
});

test('Minecraft: do not delete a player file created during a failed registration',async t=>{
  const {add,profiles,minecraft}=await fake(t);
  const mine=path.join(minecraft,'private.txt');
  await assert.rejects(add('minecraft',async()=>{
    await mkdir(minecraft,{recursive:true}); await writeFile(mine,'manual file');throw Error('session closed');
  }),/session closed/);
  assert.equal(await readFile(mine,'utf8'),'manual file');
  assert.deepEqual(await entries(minecraft),['private.txt']);
  const next=await add('minecraft',async()=>{});
  assert.ok(next.instance.endsWith(' 2'));
  assert.equal(Object.keys(JSON.parse(await readFile(profiles,'utf8')).profiles).length,2);
});

test('Modrinth: cleanup never removes a manual neighbor inside an abandoned handoff folder',async t=>{
  const {root,put,add}=await fake(t);
  const id=randomUUID(), old=`seedhost-packs/${id}`;
  const personal=await put(old+'/manual.txt','keep me');
  const previous=await put(old+'/First (SeedHost).mrpack','early');
  await fs.utimes(path.join(root,old),new Date(0),new Date(0));
  await add('modrinth',async()=>{});
  assert.equal(await readFile(personal,'utf8'),'keep me');
  assert.equal(await readFile(previous,'utf8'),'early');
});

for(const mode of ['change component','stop syncing']) {
  test(`Prism manifest respects a late player choice: ${mode}`,async t=>{
    const {add,host,pack,id,prism}=await fake(t);
    const added=await add('prism',async()=>{});
    const manifest=path.join(prism,'mmc-pack.json'),marker=path.join(prism,'minecraft',PACK_MARKER);
    const original=await readFile(manifest,'utf8');
    const current={id,serverId:'test',launcher:'prism',instance:added.instance,addedAt:Date.now(),found:true,files:{},serverName:pack.name,address:null,
      gameVersion:pack.gameVersion,loader:pack.loader,loaderVersion:pack.loaderVersion,signature:null,syncedAt:null,problem:null};
    const wanted={...current,gameVersion:'1.21.4',files:[]};
    const write=fs.writeFile;
    let changed=false,expected=original;
    fs.writeFile=async(file,...args)=>{
      await write(file,...args);
      if(file.startsWith(manifest+'.')){
        changed=true;
        if(mode==='change component'){
          const mine=JSON.parse(original);mine.components[0].version='1.20.6';expected=JSON.stringify(mine);await write(manifest,expected);
        }else await rm(marker);
      }
    };
    syncBuiltinESMExports();
    let outcome;
    try{outcome=await syncLauncherPack(current,wanted,'next',host);}
    finally{fs.writeFile=write;syncBuiltinESMExports();}
    assert.ok(changed);assert.equal(await readFile(manifest,'utf8'),expected);
    assert.ok(outcome.pack.problem);assert.equal(outcome.pack.signature,null);
    await writeFile(manifest,original);await writeFile(marker,markerData(id));
    assert.equal((await syncLauncherPack(outcome.pack,wanted,'retry',host)).pack.problem,null);
    assert.equal(JSON.parse(await readFile(manifest,'utf8')).components[0].version,'1.21.4');
  });
}

test('failed Modrinth registration removes only the handoff, not files dropped into its directory',async t=>{
  const {root,add,opened}=await fake(t);
  let handoff;
  await assert.rejects(add('modrinth',async()=>{
    const dir=path.join(root,'seedhost-packs');
    handoff=path.join(dir,(await readdir(dir))[0]);
    await writeFile(path.join(handoff,'keep.txt'),'manual');
    throw Error('cancelled registration');
  }),/cancelled registration/);
  assert.equal(await readFile(path.join(handoff,'keep.txt'),'utf8'),'manual');
  assert.deepEqual(await readdir(handoff),['keep.txt']);assert.deepEqual(opened,[]);
});

test('late profile publication failure preserves a file the player put into the new instance',async t=>{
  const {add,minecraft,profiles}=await fake(t);
  const mine=path.join(minecraft,'keep.txt'), original=await readFile(profiles);
  const move=fs.rename;
  fs.rename=async (from,to)=>{
    if(to===profiles){await writeFile(mine,'manual');throw Object.assign(Error('profile locked'),{code:'EBUSY'});}
    return move(from,to);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(add('minecraft',async()=>{}),/profile locked/); }
  finally{fs.rename=move;syncBuiltinESMExports();}
  assert.equal(await readFile(mine,'utf8'),'manual');
  assert.deepEqual(await entries(minecraft),['keep.txt']);
  assert.ok((await readFile(profiles)).equals(original));
});

for (const playerFile of [false,true]) {
  test(`CurseForge: Downloads does not support hard links (late ZIP=${playerFile})`,async t=>{
    const {add,options,name}=await fake(t);
    const target=path.join(options.downloadsDir,`${name} for CurseForge.zip`);
    const link=fs.link;
    fs.link=async(from,to)=>{
      if(to!==target)return link(from,to);
      if(playerFile)await writeFile(to,'my archive');
      throw Object.assign(Error('no hard links'),{code:'ENOTSUP'});
    };
    syncBuiltinESMExports();
    try {
      if(playerFile) {
        await assert.rejects(add('curseforge',async()=>{}),/another file/i);
        assert.equal(await readFile(target,'utf8'),'my archive');
      } else {
        assert.equal((await add('curseforge',async()=>{})).file,target);
        assert.ok((await readZip(target)).some(file=>file.name==='overrides/config/custom.txt'));
      }
    } finally { fs.link=link;syncBuiltinESMExports(); }
    assert.deepEqual(await entries(options.downloadsDir),[path.basename(target)]);
  });
}

test('Prism: a busy settings file must not divert a pack to the wrong instance directory',async t=>{
  const {root,prism,add,opened}=await fake(t);
  const config=path.join(root,'PrismLauncher/prismlauncher.cfg');
  const original=fs.readFile;
  let registered=false;
  fs.readFile=async (file,...args)=>{
    if(file===config)throw Object.assign(Error('fixture lock'),{code:'EBUSY'});
    return original(file,...args);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(add('prism',async()=>{registered=true;}),/settings|lock|busy/i); }
  finally {fs.readFile=original;syncBuiltinESMExports();}
  assert.equal(registered,false);
  assert.deepEqual(opened,[]);
  assert.deepEqual(await entries(path.join(root,'PrismLauncher/instances')),[]);
  await add('prism',async()=>{});
  assert.equal(await readFile(path.join(prism,'minecraft/config/custom.txt'),'utf8'),'preset');
});

for(const rejected of [true,false]) {
  test(`Modrinth: archive replaced while registering is not opened or deleted (veto=${rejected})`,async t=>{
    const {root,add,opened}=await fake(t);
    let file;
    const attempt=await add('modrinth',async()=>{
      const dir=path.join(root,'seedhost-packs');
      const slot=path.join(dir,(await readdir(dir))[0]);
      file=path.join(slot,(await readdir(slot))[0]);
      await writeFile(file,'my separate edited archive');
      if(rejected)throw Error('registration failed');
    }).catch(error=>error);
    assert.equal(await readFile(file,'utf8'),'my separate edited archive');
    assert.deepEqual(opened,[]);
    assert.ok(attempt instanceof Error);
    assert.equal((await add('modrinth',async()=>{})).state,'handed');
    assert.equal(opened.length,1);
  });
}

test('Modrinth: refreshing an archive in an old handoff folder makes it ineligible for pruning',async t=>{
  const {root,put,add}=await fake(t);
  const old=`seedhost-packs/${randomUUID()}`;
  const archive=await put(old+'/First (SeedHost).mrpack','old');
  await fs.utimes(path.join(root,old),new Date(0),new Date(0));
  await writeFile(archive,'important recent note');
  await add('modrinth',async()=>{});
  assert.equal(await readFile(archive,'utf8'),'important recent note');
});

test('Prism: changing InstanceDir during registration cannot publish into the obsolete location',async t=>{
  const {root,add,prism,opened,name}=await fake(t);
  const config=path.join(root,'PrismLauncher/prismlauncher.cfg');
  const attempt=await add('prism',async()=>writeFile(config,'[General]\nInstanceDir=Other instances\n')).catch(e=>e);
  assert.deepEqual(opened,[]);
  await assert.rejects(fs.lstat(prism),{code:'ENOENT'});
  assert.ok(attempt instanceof Error);
  assert.equal((await add('prism',async()=>{})).instance,name);
  assert.equal(opened.length,1);
  assert.equal(await readFile(path.join(root,'PrismLauncher/Other instances',name,'minecraft/config/custom.txt'),'utf8'),'preset');
});
