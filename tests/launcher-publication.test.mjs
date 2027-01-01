import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs, { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
const local = file => import('../' + file);
const core = name => local(`dist/src/core/${name}.js`);
const { SeedHostApplication } = await core('application');
const { createIdentity } = await core('peer-transport');
const { readLauncherPacks } = await core('launcher-sync');
const { readZip } = await core('zip');
const { syncBuiltinESMExports } = await import('node:module');
const { fabricServerDir, fakeModrinth } = await local('tests/fabric-fixtures.mjs');
test('delete and reopen: a regenerated multiplayer entry is retired even after a registry write fails', async t => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'pack-deletion-'));
  const profile = path.join(root, 'profile'), home = path.join(root,'home');
  const folder = path.join(home,'ModrinthApp','profiles','QA');
  const marker = path.join(home,'Modrinth App','Modrinth App.exe');
  await mkdir(path.dirname(marker), {recursive:true}); await writeFile(marker,'marker');
  const identity = await createIdentity(), {client} = await fakeModrinth(t, []);
  const host = {platform:'win32',home,env:{APPDATA:home,LOCALAPPDATA:home},cores:4,totalMiB:8192,
    open:async()=>{},isRunning:async()=>false,fetchJson:async()=>assert.fail('offline')};
  const make = () => new SeedHostApplication(profile,identity,{launcherHost:host,modrinth:client,groupHandbackCheckMs:0,
    playerAddress:async()=> 'tree.example'});
  let app=make();
  t.after(async()=>{try {await app.close();} finally {await rm(root,{recursive:true,force:true,maxRetries:5});}});
  const source=await fabricServerDir(root,path.join(root,'source'),{mods:[{id:'lights',name:'Lights'}]});
  await app.open();await app.importExisting(source,true);
  await app.addPackToLauncher('modrinth',{downloadsDir:home});
  const [pack] = await readLauncherPacks(profile);
  const {markerData,PACK_MARKER} = await core('launcher-sync');
  const {withServer,readServerList} = await core('server-list-file');
  const list=withServer(withServer(null,{name:'Friend',address:'friend.example'}),{name:pack.serverName,address:pack.address});
  await mkdir(path.dirname(path.join(folder,PACK_MARKER)),{recursive:true});
  await writeFile(path.join(folder,PACK_MARKER),markerData(pack.id));
  const files=['servers.dat','servers.essential.dat'].map(n=>path.join(folder,n));
  for(const name of files)await writeFile(name,list);
  await app.syncLauncherPacks();
  const rename=fs.rename;let faults=0;
  fs.rename=async (from,to,...rest)=>{
    if(to===path.join(profile,'launcher-packs.json')){faults++;throw Object.assign(Error('registry unavailable'),{code:'EIO'});}
    return rename(from,to,...rest);
  };
  syncBuiltinESMExports();
  try {await app.deleteServer(pack.serverId);} finally {fs.rename=rename;syncBuiltinESMExports();}
  assert.ok(faults>0);
  await app.close();
  for(const name of files)await writeFile(name,list); // game exited after SeedHost
  app=make();await app.open();await app.syncLauncherPacks();
  for(const name of files)assert.deepEqual(readServerList(await fs.readFile(name)),[{name:'Friend',ip:'friend.example'}]);
});

for (const fault of [false, true]) {
  test(`registration fault=${fault}: avoid repeating a completed Modrinth handoff`, async t => {
    const root = await mkdtemp(path.join(process.env.TMPDIR, 'pack-reg-'));
    const home = path.join(root, 'home'), profile = path.join(root, 'profile');
    const marker = path.join(home, 'Modrinth App', 'Modrinth App.exe');
    await mkdir(path.dirname(marker), { recursive: true }); await writeFile(marker, 'marker');
    const handed = [], identity = await createIdentity();
    const launcherHost = { platform: 'win32', home, cores: 8, totalMiB: 16384, env: { APPDATA: home, LOCALAPPDATA: home },
      open: async (cmd, args) => { handed.push(args[0]); }, isRunning: async () => false, fetchJson: async () => { throw new Error('Offline'); } };
    const { client } = await fakeModrinth(t, []);
    const newApp = () => new SeedHostApplication(profile, identity, { launcherHost, modrinth: client, groupHandbackCheckMs: 0 });
    let app = newApp();
    t.after(async () => { try { await app.close(); } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); } });
    const source = await fabricServerDir(root, path.join(root, 'source'), { mods: [{ id: 'lights', name: 'Lights' }] });
    await app.open(); await app.importExisting(source, true);
    const { rename } = fs;
    let denied = 0, result;
    if (fault) fs.rename = async (from, to, ...args) => {
      if (to === path.join(profile, 'launcher-packs.json')) { denied++; throw Object.assign(Error('Simulated full volume'), { code: 'ENOSPC' }); }
      return rename(from, to, ...args);
    };
    syncBuiltinESMExports();
    try { result = await app.addPackToLauncher('modrinth', { downloadsDir: home }).catch(error => ({ error: error.message })); }
    finally { fs.rename = rename; syncBuiltinESMExports(); }
    const serverId = (await app.getState()).server.id;
    const memory = app.launcherPackViews(serverId).length;
    await app.close(); app = newApp(); await app.open();
    const reopened = app.launcherPackViews(serverId).length;
    const synced = (await readLauncherPacks(profile)).length;
    console.log(JSON.stringify({ fault, result, denied, memory, reopened, synced, handoffs: handed.length }));
    if (fault) assert.ok(denied > 0);
    assert.equal(memory, fault ? 0 : 1);
    assert.equal(reopened, memory);
    assert.equal(synced, memory, 'a registration must correspond to an actual handoff');
    if (result.error) await app.addPackToLauncher('modrinth', { downloadsDir: home });
    console.log(JSON.stringify({ afterRetryIfFailed: handed.length, uniqueHandoffs: new Set(handed).size }));
    assert.equal(handed.length, 1, 'retrying a reported failure should not hand off a second pack');
    assert.ok((await readZip(handed[0])).some(entry => entry.name === 'client-overrides/config/seedhost-pack.json'));
    await app.close(); app = newApp(); await app.open();
    assert.equal((await readLauncherPacks(profile)).length, 1);
    assert.equal(app.launcherPackViews(serverId).length, 1);
  });
}

for (const launcher of ['modrinth','minecraft','prism','curseforge']) {
  test(`Add to ${launcher}: registration is durable before handoff, failed retries add no extra instances`, async t => {
    const root = await mkdtemp(path.join(process.env.TMPDIR, 'pack-register-'));
    const home = path.join(root, 'home'), profile = path.join(root, 'profile');
    const install = async (name, value = 'marker') => {
      const file = path.join(home, name);
      await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, value); return file;
    };
    const profiles = await install('.minecraft/launcher_profiles.json', '{"profiles":{"my-profile":{"name":"My profile"}}}');
    await install('PrismLauncher/prismlauncher.cfg', '[General]\n');
    await install('Programs/CurseForge Windows/CurseForge.exe');
    await install('Modrinth App/Modrinth App.exe');
    const opened = [], identity = await createIdentity();
    const launcherHost = { platform: 'win32', home, cores: 8, totalMiB: 16384, env: { APPDATA: home, LOCALAPPDATA: home },
      open: async () => { opened.push((await readLauncherPacks(profile)).length); }, isRunning: async () => false,
      fetchJson: async () => ({ id: 'fabric-test', inheritsFrom: '26.3' }) };
    const { client } = await fakeModrinth(t, []);
    const app = new SeedHostApplication(profile, identity, { launcherHost, modrinth: client, groupHandbackCheckMs: 0 });
    t.after(async () => { try { await app.close(); } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); } });
    const source = await fabricServerDir(root, path.join(root, 'source'), { mods: [{ id: 'lights', name: 'Lights' }] });
    await app.open(); await app.importExisting(source, true);
    const { rename } = fs;
    let blocked = 0;
    fs.rename = async (from, to, ...args) => {
      if (to === path.join(profile, 'launcher-packs.json')) { blocked++; throw Object.assign(Error('Simulated full volume'), { code: 'ENOSPC' }); }
      return rename(from, to, ...args);
    };
    syncBuiltinESMExports();
    const send = () => app.addPackToLauncher(launcher, { downloadsDir: home });
    try { await assert.rejects(send()); } finally { fs.rename = rename; syncBuiltinESMExports(); }
    assert.ok(blocked > 0, 'write failure injected');
    const published = async () => {
      if (launcher === 'minecraft') {
        const entries = JSON.parse(await fs.readFile(profiles, 'utf8')).profiles;
        assert.equal(entries['my-profile'].name, 'My profile');
        return Object.keys(entries).length - 1;
      }
      if (launcher === 'prism') return (await fs.readdir(path.join(home, 'PrismLauncher', 'instances')).catch(() => [])).filter(name => !name.startsWith('.')).length;
      if (launcher === 'curseforge') return (await fs.readdir(home)).filter(name => name.endsWith('.zip')).length;
      return opened.length;
    };
    assert.equal(await published(), 0, 'nothing sent or installed when registration fails');
    assert.equal((await app.getState()).server.launcherPacks.length, 0);
    assert.equal((await readLauncherPacks(profile)).length, 0);
    const result = await send();
    assert.equal(await published(), 1);
    const saved = await readLauncherPacks(profile);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].instance, result.instance);
    assert.ok(opened.every(count => count === 1), 'handoff observes durable registration');
  });
}
