// Packs added to a launcher follow their world: mods, players' files and the join address. The player's own things stay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rename, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { launcherEnvironment, addPackToLauncher, instanceName } from '../dist/src/core/launchers.js';
import { PACK_MARKER, fileHash, markerData, readLauncherPacks, syncLauncherPack, writeLauncherPacks } from '../dist/src/core/launcher-sync.js';
import { readServerList, withServer } from '../dist/src/core/server-list-file.js';

async function setup(t) {
  const home = await mkdtemp(path.join(process.env.TMPDIR, 'pack-sync-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const put = async (name, value = '') => { const file = path.join(home, name); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, value); return file; };
  const host = launcherEnvironment({ platform: 'win32', home, cores: 8, totalMiB: 16384, env: { APPDATA: home, LOCALAPPDATA: home }, isRunning: async () => false, open: async () => {} });
  const want = async (mods, extra = {}) => ({ serverName: 'Hills', address: 'hills.example:25565', gameVersion: '26.3', loader: 'fabric', loaderVersion: '0.20.1', ...extra,
    files: await Promise.all(Object.entries(mods).map(async ([name, value]) => ({ name, path: await put('world/' + name, value) }))) });
  // An instance as Modrinth App leaves it after installing the pack SeedHost gave it.
  const install = async (mods, { folder = 'Hills (SeedHost)', address = 'hills.example:25565' } = {}) => {
    const first = await want(mods, { address }), id = randomUUID(), files = {};
    for (const file of first.files) { files[file.name] = await fileHash(file.path); await put(`ModrinthApp/profiles/${folder}/${file.name}`, await readFile(file.path)); }
    await put(`ModrinthApp/profiles/${folder}/${PACK_MARKER}`, markerData(id));
    await put(`ModrinthApp/profiles/${folder}/servers.dat`, withServer(null, { name: 'Hills', address }));
    return { id, serverId: 'one', launcher: 'modrinth', instance: folder, addedAt: Date.now(), found: false, files, serverName: 'Hills', address, gameVersion: '26.3', loader: 'fabric', loaderVersion: '0.20.1', signature: null, syncedAt: null, problem: null };
  };
  const game = (folder = 'Hills (SeedHost)') => path.join(home, 'ModrinthApp/profiles', folder);
  return { home, put, host, want, install, game };
}
const mods = async folder => (await readdir(path.join(folder, 'mods'))).sort();

test('mods added, updated and removed on the server reach the instance; the player’s own mods stay', async t => {
  const { host, want, install, game, put } = await setup(t);
  const pack = await install({ 'mods/a-1.jar': 'a1', 'mods/b.jar': 'b', 'mods/c.jar': 'c' });
  await put('ModrinthApp/profiles/Hills (SeedHost)/mods/mine.jar', 'my own');
  const { pack: next, changed } = await syncLauncherPack(pack, await want({ 'mods/a-2.jar': 'a2', 'mods/c.jar': 'c', 'mods/d.jar': 'd' }), 'sig', host);
  assert.equal(changed, true);
  assert.deepEqual(await mods(game()), ['a-2.jar', 'c.jar', 'd.jar', 'mine.jar']);
  assert.equal(await readFile(path.join(game(), 'mods/d.jar'), 'utf8'), 'd');
  assert.equal(next.signature, 'sig'); assert.equal(next.found, true);
  const again = await syncLauncherPack(next, await want({ 'mods/a-2.jar': 'a2', 'mods/c.jar': 'c', 'mods/d.jar': 'd' }), 'sig', host);
  assert.equal(again.changed, false);
});

test('a mod the player removed, turned off or replaced is left that way', async t => {
  const { host, want, install, game } = await setup(t);
  const pack = await install({ 'mods/removed.jar': 'r', 'mods/off.jar': 'o', 'mods/swapped.jar': 's', 'config/x.json': '{"a":1}' });
  await rm(path.join(game(), 'mods/removed.jar')); await rename(path.join(game(), 'mods/off.jar'), path.join(game(), 'mods/off.jar.disabled'));
  await writeFile(path.join(game(), 'mods/swapped.jar'), 'their own build'); await writeFile(path.join(game(), 'config/x.json'), '{"a":2}');
  const { pack: next } = await syncLauncherPack(pack, await want({ 'mods/removed.jar': 'r', 'mods/off.jar': 'o', 'mods/swapped.jar': 's2', 'config/x.json': '{"a":3}', 'mods/new.jar': 'n' }), 'sig', host);
  assert.deepEqual(await mods(game()), ['new.jar', 'off.jar.disabled', 'swapped.jar']);
  assert.equal(await readFile(path.join(game(), 'mods/swapped.jar'), 'utf8'), 'their own build');
  assert.equal(await readFile(path.join(game(), 'config/x.json'), 'utf8'), '{"a":2}');
  // The server drops both: the turned-off copy goes too, the player's own build does not.
  await syncLauncherPack(next, await want({ 'mods/new.jar': 'n' }), 'sig2', host);
  assert.deepEqual(await mods(game()), ['new.jar', 'swapped.jar']);
});

test('a new join address replaces the old one in the game’s server list, next to the player’s other servers', async t => {
  const { host, want, install, game } = await setup(t);
  const pack = await install({ 'mods/a.jar': 'a' }), list = path.join(game(), 'servers.dat');
  await writeFile(list, withServer(await readFile(list), { name: 'Another serveré', address: 'other.example' }));
  const { pack: next } = await syncLauncherPack(pack, await want({ 'mods/a.jar': 'a' }, { address: 'new.example:1234', serverName: 'Hills 2' }), 'sig', host);
  assert.deepEqual(readServerList(await readFile(list)), [{ name: 'Another serveré', ip: 'other.example' }, { name: 'Hills 2', ip: 'new.example:1234' }]);
  assert.equal(next.address, 'new.example:1234');
  // Not known right now (the app just started): nothing changes.
  const { pack: later } = await syncLauncherPack(next, await want({ 'mods/a.jar': 'a' }, { address: null, serverName: 'Hills 2' }), 'sig3', host);
  assert.equal(later.address, 'new.example:1234');
  assert.equal(readServerList(await readFile(list)).length, 2);
});

test('the server list keeps every field it doesn’t know, and a damaged one is left alone', async t => {
  const { host, want, install, game } = await setup(t);
  const text = value => Buffer.concat([Buffer.from([0, Buffer.byteLength(value)]), Buffer.from(value)]), named = (type, name, body) => Buffer.concat([Buffer.from([type]), text(name), body]);
  const entry = Buffer.concat([named(8, 'icon', text('AAAA')), named(8, 'ip', text('hills.example:25565')), named(1, 'acceptTextures', Buffer.from([1])), named(8, 'name', text('My name for it')), Buffer.from([0])]);
  const original = Buffer.concat([Buffer.from([10, 0, 0]), named(9, 'servers', Buffer.concat([Buffer.from([10, 0, 0, 0, 1]), entry])), named(3, 'other', Buffer.from([0, 0, 0, 7])), Buffer.from([0])]);
  const next = withServer(original, { name: 'Hills', address: 'moved.example', oldName: 'Hills', oldAddress: 'hills.example:25565' });
  assert.equal(next.length, original.length - 'hills.example:25565'.length + 'moved.example'.length);
  assert.ok(next.includes(named(1, 'acceptTextures', Buffer.from([1]))) && next.includes(text('AAAA')) && next.includes(named(3, 'other', Buffer.from([0, 0, 0, 7]))));
  assert.deepEqual(readServerList(next), [{ name: 'My name for it', ip: 'moved.example' }], 'a name the player gave it stays');
  assert.equal(withServer(next, { name: 'Hills', address: 'moved.example' }), null);
  const pack = await install({ 'mods/a.jar': 'a' }), damaged = original.subarray(0, 40);
  await writeFile(path.join(game(), 'servers.dat'), damaged);
  const outcome = await syncLauncherPack(pack, await want({ 'mods/a.jar': 'a', 'mods/b.jar': 'b' }, { address: 'moved.example' }), 'sig', host);
  assert.match(outcome.pack.problem, /server list can’t be read/);
  assert.equal(outcome.pack.signature, null, 'tried again once the list is readable');
  assert.equal(outcome.pack.address, 'hills.example:25565', 'the address still counts as not delivered');
  assert.deepEqual(await readFile(path.join(game(), 'servers.dat')), damaged);
  assert.deepEqual(await mods(game()), ['a.jar', 'b.jar']);
});

test('an instance is found after a rename, waited for while the launcher makes it, and forgotten once deleted', async t => {
  const { host, want, install, game, home } = await setup(t);
  const pack = await install({ 'mods/a.jar': 'a' }), now = await want({ 'mods/b.jar': 'b' });
  await rename(game(), path.join(home, 'parked'));
  assert.deepEqual(await syncLauncherPack(pack, now, 'sig', host), { pack, changed: false });
  assert.equal(await syncLauncherPack({ ...pack, addedAt: Date.now() - 15 * 86400e3 }, now, 'sig', host), null);
  await rename(path.join(home, 'parked'), game('Renamed by me'));
  const { pack: next } = await syncLauncherPack(pack, now, 'sig', host);
  assert.deepEqual(await mods(game('Renamed by me')), ['b.jar']);
  await rm(game('Renamed by me'), { recursive: true });
  assert.equal(await syncLauncherPack(next, now, 'sig2', host), null);
});

test('another Minecraft version: Prism moves along, other launchers keep a working old pack and say what to do', async t => {
  const { host, want, install, game, put, home } = await setup(t);
  const newer = await want({ 'mods/a-26.4.jar': 'new' }, { gameVersion: '26.4', loaderVersion: '0.21.0' });
  const { pack } = await syncLauncherPack(await install({ 'mods/a.jar': 'a' }), newer, 'sig', host);
  assert.match(pack.problem, /26\.4.*Modrinth App again/);
  assert.deepEqual(await mods(game()), ['a.jar']); assert.equal(pack.gameVersion, '26.3');

  await put('PrismLauncher/prismlauncher.cfg', '[General]\n');
  const id = randomUUID(), jar = await put('a.jar', 'a');
  const { instance } = await addPackToLauncher('prism', { name: 'Hills', gameVersion: '26.3', loader: 'fabric', loaderVersion: '0.20.1', files: [{ name: 'mods/a.jar', path: jar }], extra: [{ name: PACK_MARKER, data: markerData(id) }] }, { writeMrpack: async () => {}, handoverDir: home, downloadsDir: home }, host);
  const prism = { ...pack, id, launcher: 'prism', instance, files: { 'mods/a.jar': await fileHash(jar) }, signature: null, problem: null };
  const moved = await syncLauncherPack(prism, newer, 'sig', host), folder = path.join(home, 'PrismLauncher/instances', instance);
  assert.deepEqual(await mods(path.join(folder, 'minecraft')), ['a-26.4.jar']);
  assert.deepEqual(JSON.parse(await readFile(path.join(folder, 'mmc-pack.json'), 'utf8')).components.map(c => c.version), ['26.4', '0.21.0']);
  assert.equal(moved.pack.gameVersion, '26.4');
});

test('an old unmarked profile with the same name and mods is not claimed automatically', async t => {
  const { host, want, install, game } = await setup(t);
  const pack = await install({ 'mods/a.jar': 'a' });
  assert.equal(instanceName('Hills'), pack.instance);
  await rm(path.join(game(), PACK_MARKER));
  const result = await syncLauncherPack(pack, await want({ 'mods/b.jar': 'b' }), 'sig', host);
  assert.equal(result.pack.found, false);
  assert.deepEqual(await mods(game()), ['a.jar']);
});

test('a linked mods folder stays untouched', async t => {
  const { host, want, install, game } = await setup(t);
  const pack = await install({ 'mods/a.jar': 'a' });
  const folder = path.join(game(), 'mods');
  await rename(folder, folder + '-other');
  await symlink(folder + '-other', folder, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(syncLauncherPack(pack, await want({ 'mods/b.jar': 'b' }), 'sig', host), /linked/);
  assert.deepEqual(await mods(game()), ['a.jar']);
});

test('the saved list round-trips and drops anything unsafe', async t => {
  const { home, install } = await setup(t);
  const pack = await install({ 'mods/a.jar': 'a' });
  await writeLauncherPacks(home, [pack, { ...pack, files: { '../../evil.jar': 'x' } }, { ...pack, launcher: 'other' }]);
  assert.deepEqual(await readLauncherPacks(home), [pack]);
  await writeFile(path.join(home, 'launcher-packs.json'), '{broken');
  assert.deepEqual(await readLauncherPacks(home), []);
});

test('a matching player file is never claimed and an invalid server list is not rewritten', async t => {
  const { host, want, install, game, put } = await setup(t);
  const pack = await install({ 'mods/a.jar': 'a' });
  await put('ModrinthApp/profiles/Hills (SeedHost)/mods/mine.jar', 'mine');
  const next = await syncLauncherPack(pack, await want({ 'mods/mine.jar': 'mine' }), 'one', host);
  await syncLauncherPack(next.pack, await want({}), 'two', host);
  assert.deepEqual(await mods(game()), ['mine.jar']);
  const bytes = withServer(null, {name:'A',address:'a.test'});
  assert.throws(() => readServerList(Buffer.concat([bytes, Buffer.from([5])])));
});

test('mods that may need a newer loader wait until the instance has it', async t => {
  const { host, want, install, game } = await setup(t);
  const pack = await install({ 'mods/a.jar': 'a' });
  const outcome = await syncLauncherPack(pack, await want({ 'mods/a.jar': 'a', 'mods/needs-new.jar': 'n' }, { loaderVersion: '0.21.0' }), 'sig', host);
  assert.match(outcome.pack.problem, /0\.21\.0/);
  assert.deepEqual(await mods(game()), ['a.jar']);
  assert.equal(outcome.pack.loaderVersion, '0.20.1');
});

test('an unexpected folder stops the update before anything is touched, and the next try finishes', async t => {
  const { host, want, install, game } = await setup(t);
  const pack = await install({ 'mods/a.jar': 'a', 'mods/z.jar': 'z' });
  const wanted = await want({ 'mods/a.jar': 'a2', 'mods/z.jar': 'z2' });
  await mkdir(path.join(game(), 'mods/late.jar'), { recursive: true });
  const blocked = { ...wanted, files: [...wanted.files, ...(await want({ 'mods/late.jar': 'l' })).files] };
  await assert.rejects(syncLauncherPack(pack, blocked, 'sig', host), /unexpected launcher path/);
  await rm(path.join(game(), 'mods/late.jar'), { recursive: true });
  const done = await syncLauncherPack(pack, blocked, 'sig', host);
  assert.equal(done.pack.problem, null);
  assert.equal(await readFile(path.join(game(), 'mods/a.jar'), 'utf8'), 'a2');
  assert.deepEqual(await mods(game()), ['a.jar', 'late.jar', 'z.jar']);
});

test('a conflicting launcher-local mod prevents an automatic pack change',async t=>{
  const {host,want,install,game}=await setup(t);
  const {writeZip}=await import('../dist/src/core/zip.js');
  const pack=await install({'mods/keep.jar':'old'});
  const add=(file,id,breaks={})=>writeZip(file,[{name:'fabric.mod.json',data:Buffer.from(JSON.stringify({schemaVersion:1,id,name:id,version:'1.0',environment:'client',breaks}))}]);
  await add(path.join(game(),'mods/local.jar'),'local',{incoming:'*'});
  const next=await want({'mods/keep.jar':'new'}), source=path.join(game(),'source.jar');
  await add(source,'incoming');next.files.push({name:'mods/incoming.jar',path:source});
  const result=await syncLauncherPack(pack,next,'next',host);
  assert.match(result.pack.problem,/local.*incoming/);
  assert.equal(await readFile(path.join(game(),'mods/keep.jar'),'utf8'),'old');
});

test('a deleted managed library cannot satisfy a new dependency', async t => {
  const {host,want,install,game}=await setup(t);
  const {writeZip}=await import('../dist/src/core/zip.js');
  const pack=await install({'mods/lib.jar':'original'});
  await rm(path.join(game(),'mods/lib.jar'));
  const next=await want({});
  for (const id of ['lib','dependent']) {
    const source=path.join(game(),id+'.jar');
    await writeZip(source,[{name:'fabric.mod.json',data:Buffer.from(JSON.stringify({schemaVersion:1,id,version:'1.0',depends:id==='lib'?{}:{lib:'*'}}))}]);
    next.files.push({name:'mods/'+id+'.jar',path:source});
  }
  const result=await syncLauncherPack(pack,next,'next',host);
  assert.match(result.pack.problem,/dependent.*lib/i);
  assert.deepEqual(await mods(game()),[]);
});

test('player controls are never installed, changed or retired by sync, including legacy exports', async t => {
  const {host,install,game,want}=await setup(t);
  const pack=await install({'options.txt':'fov:0.2\nkey_key.sprint:key.keyboard.x','servers.essential.dat':'personal'});
  const result=await syncLauncherPack(pack,await want({'optionsOF.txt':'old','Options.txt.bak':'personal','shaderpacks/photon.zip.txt':'VL=false'}),'new',host);
  assert.equal(result.pack.problem,null);
  assert.equal(await readFile(path.join(game(),'options.txt'),'utf8'),'fov:0.2\nkey_key.sprint:key.keyboard.x');
  assert.deepEqual(Object.keys(result.pack.files),['shaderpacks/photon.zip.txt']);
  assert.equal(await readFile(path.join(game(),'servers.essential.dat'),'utf8'),'personal');
  assert.deepEqual((await readdir(game())).filter(n=>/^options/i.test(n)),['options.txt']);
});

test('deletion clears a regenerated import and Essential mirror but keeps a player-owned current address', async t=>{
  const {host,install,game}=await setup(t), pack=await install({});
  const {unlinkLauncherServer}=await import('../dist/src/core/launcher-sync.js');
  const old={name:pack.serverName,address:pack.address};
  const bytes=withServer(await readFile(path.join(game(),'servers.dat')),{name:'Friend',address:'friend.example'});
  const files=['servers.dat','servers.essential.dat','servers.dat_old'];
  for(const name of files)await writeFile(path.join(game(),name),bytes);
  const changed={...pack,importedEntry:old,address:'friend.example',serverName:'Friend',ownsAddress:false};
  for(const receipt of [changed, pack]) {
    for(const name of files.slice(0,2))await writeFile(path.join(game(),name),bytes);
    assert.equal(await unlinkLauncherServer(receipt,host),true);
    for(const name of files.slice(0,2))assert.deepEqual(readServerList(await readFile(path.join(game(),name))),[{name:'Friend',ip:'friend.example'}]);
    assert.deepEqual(await readFile(path.join(game(),files[2])),bytes);
  }
});

test('deletion does not follow an Essential hardlink or claim a player-renamed listing',async t=>{
  const {link}=await import('node:fs/promises');
  const {unlinkLauncherServer}=await import('../dist/src/core/launcher-sync.js');
  const {host,install,game,put}=await setup(t), pack=await install({});
  const main=path.join(game(),'servers.dat'), mirror=path.join(game(),'servers.essential.dat');
  const original=await readFile(main), foreign=await put('another-profile/servers.dat',original);
  await link(foreign,mirror);
  const custom=withServer(null,{name:'My own label',address:pack.address});
  await writeFile(main,custom);
  await assert.rejects(unlinkLauncherServer(pack,host),/shared server list/);
  assert.deepEqual(await readFile(foreign),original);
  assert.deepEqual(await readFile(main),custom);
  await rm(mirror);
  assert.equal(await unlinkLauncherServer(pack,host),true);
  await assert.rejects(readFile(mirror),{code:'ENOENT'});
});

test('deleted world leaves only player entries and preserves the launcher instance',async t=>{
  const {host,install,game}=await setup(t), pack=await install({'mods/a.jar':'keep'});
  const {unlinkLauncherServer}=await import('../dist/src/core/launcher-sync.js');
  const f=path.join(game(),'servers.dat'), original=await readFile(f);
  await writeFile(f,'broken');await assert.rejects(async()=>unlinkLauncherServer(pack,host));
  await writeFile(f,withServer(original,{name:'Friend',address:'friend.example'}));
  assert.equal(await unlinkLauncherServer(pack,host),true);
  assert.deepEqual(readServerList(await readFile(f)),[{name:'Friend',ip:'friend.example'}]);
  assert.deepEqual(await mods(game()),['a.jar']);
});
test('version change still updates join address without mixing in incompatible mods',async t=>{
  const {host,install,game,want}=await setup(t), pack=await install({'mods/a.jar':'keep'});
  const out=await syncLauncherPack(pack,await want({}, {address:'new.example',gameVersion:'26.4'}),'changed',host);
  assert.match(out.pack.problem,/again/);assert.deepEqual(await mods(game()),['a.jar']);
  assert.equal(readServerList(await readFile(path.join(game(),'servers.dat')))[0].ip,'new.example');
});

test('Modrinth generated list stays linked after address change and deletion',async t=>{
  const {home,host,install,game,want}=await setup(t),pack=await install({});
  const {link,stat}=await import('node:fs/promises'), f=path.join(game(),'servers.dat');
  const dir=path.join(home,'ModrinthApp/synced-options/servers/generated/local_'+randomUUID());
  await mkdir(dir,{recursive:true});const mirror=path.join(dir,'servers.dat');await link(f,mirror);
  const next=await syncLauncherPack(pack,await want({},{address:'updated.example'}),'sig',host);
  assert.equal(readServerList(await readFile(mirror))[0].ip,'updated.example');
  const {unlinkLauncherServer}=await import('../dist/src/core/launcher-sync.js');
  await unlinkLauncherServer(next.pack,host);assert.equal((await stat(f)).nlink,2);
  assert.deepEqual(readServerList(await readFile(mirror)),[]);
});

test('disabled mod stays disabled when its jar name changes',async t=>{
  const {host,install,game,want}=await setup(t),pack=await install({'mods/old.jar':'placeholder'});
  const {writeZip}=await import('../dist/src/core/zip.js');
  const jar=(f,version)=>writeZip(f,[{name:'fabric.mod.json',data:Buffer.from(JSON.stringify({schemaVersion:1,id:'lights',version,environment:'client'}))}]);
  const old=path.join(game(),'mods/old.jar');await rm(old);await jar(old,'1.0');pack.files['mods/old.jar']=await fileHash(old);
  await rename(old,old+'.disabled');const src=path.join(game(),'next.jar');await jar(src,'2.0');
  const next=await want({});next.files.push({name:'mods/lights-2.jar',path:src});
  await syncLauncherPack(pack,next,'next',host);assert.deepEqual(await mods(game()),['lights-2.jar.disabled']);
});

test('Far terrain upgrades only the matching old Photon preset after Iris rewrites it', async t => {
  const { shaderSettingsFiles } = await import('../dist/src/core/server-optimize.js');
  const { host, install, game, want } = await setup(t);
  const zip = 'photon_v1.4.zip', { name, text } = shaderSettingsFiles(zip, 'iris')[0];
  assert.match(text, /^VL=false$/m, 'regular optimization stays low');
  const updated = shaderSettingsFiles(zip, 'iris', true)[0].text;
  const saved = '#Fri Jan 01 11:03:44 MST 2027\r\n' + `BLOOMY_FOG_INTENSITY=0.5
BORDER_FOG=false
CLOUDS_CUMULUS_AMBIENT_STEPS=1
CLOUDS_CUMULUS_LIGHTING_STEPS=3
CLOUDS_CUMULUS_PRIMARY_STEPS_H=20
CLOUDS_CUMULUS_PRIMARY_STEPS_Z=10
ENTITY_SHADOWS=false
ENVIRONMENT_REFLECTIONS=false
INFO=0
OVERWORLD_FOG_INTENSITY=0.50
SHADER_AO=SHADER_AO_SSAO
SHADOW_COLOR=false
SHADOW_SSRT=false
SHADOW_VPS=false
VL=false
WATER_PARALLAX=false
shadowDistance=64.0
shadowMapResolution=1024
`.replaceAll('\n', '\r\n');
  for (const [folder, current, expected] of [
    ['Original', saved, updated], ['Customized', saved.replace('64.0', '96.0'), null],
    ['Extra', saved + 'MORE=true\r\n', null], ['Removed', saved.replace('VL=false\r\n', ''), null],
  ]) {
    const pack = await install({ [name]: text }, { folder });
    const file = path.join(game(folder), name);
    await writeFile(file, current);
    await syncLauncherPack(pack, await want({ [name]: updated }), 'terrain', host);
    assert.equal(await readFile(file, 'utf8'), expected ?? current, folder);
  }
});

test('Iris rewrites its properties: migrate the managed selection, keep player settings and shader toggle',async t=>{
  const {host,install,game,want}=await setup(t);
  const iris='config/iris.properties', old='MakeUp-UltraFast-9.6c.zip';
  const pack=await install({[iris]:`shaderPack=${old}\nenableShaders=true\n`,['shaderpacks/'+old]:'old'});
  const config=path.join(game(),iris);
  await writeFile(config,`#Iris\nshaderPack=${old}\nshowUpdateMessage=false\nenableShaders=false\n`);
  await syncLauncherPack(pack,await want({[iris]:'shaderPack=photon_v1.4.zip\nenableShaders=true\n','shaderpacks/photon_v1.4.zip':'zip'}),'photon',host);
  assert.equal(await readFile(config,'utf8'),'#Iris\nshaderPack=photon_v1.4.zip\nshowUpdateMessage=false\nenableShaders=false\n');
});
test('a regenerated Modrinth list is repaired even when the source signature did not change',async t=>{
  const {host,install,game,want}=await setup(t),pack=await install({});
  const f=path.join(game(),'servers.dat'), original=await readFile(f);
  const {pack:next}=await syncLauncherPack(pack,await want({},{address:'changed.test'}),'v2',host);
  await writeFile(f,original);
  const {reconcileLauncherList}=await import('../dist/src/core/launcher-sync.js');
  await reconcileLauncherList(next,host);
  assert.deepEqual(readServerList(await readFile(f)),[{name:'Hills',ip:'changed.test'}]);
});

test('removed mod when its jar name changes',async t=>{
  const {host,install,game,want}=await setup(t),pack=await install({'mods/old.jar':'placeholder'});
  const {writeZip}=await import('../dist/src/core/zip.js');
  const jar=(f,version)=>writeZip(f,[{name:'fabric.mod.json',data:Buffer.from(JSON.stringify({schemaVersion:1,id:'lights',version,environment:'client'}))}]);
  const old=path.join(game(),'mods/old.jar');await rm(old);await jar(old,'1.0');pack.files['mods/old.jar']=await fileHash(old);
  await rm(old);const src=path.join(game(),'next.jar');await jar(src,'2.0');
  const next=await want({});next.files.push({name:'mods/lights-2.jar',path:src});
  await syncLauncherPack(pack,next,'next',host);assert.deepEqual(await mods(game()),[]);
});

for (const choice of ['removed', 'disabled', 'unchanged'])
  test(`launcher: ${choice} preference survives the server dropping and re-adding a renamed mod`, async (t) => {
    const { host, install, game, want, home } = await setup(t),
      pack = await install({ 'mods/lights-v1.jar': 'placeholder' });
    const { writeZip } = await import('../dist/src/core/zip.js');
    const jar = (f, version) =>
      writeZip(f, [
        {
          name: 'fabric.mod.json',
          data: Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'lights', version, environment: 'client' })),
        },
      ]);
    const old = path.join(game(), 'mods/lights-v1.jar');
    await rm(old);
    await jar(old, '1.0');
    pack.files['mods/lights-v1.jar'] = await fileHash(old);
    pack.modIds = { 'mods/lights-v1.jar': 'lights' };
    if (choice === 'disabled') await rename(old, old + '.disabled');
    if (choice === 'removed') await rm(old);
    let step = await syncLauncherPack(pack, await want({}), 'removed-server-side', host);
    assert.deepEqual(await mods(game()), []);
    for (const v of [2, 3]) {
      await writeLauncherPacks(home, [step.pack]);
      const [reopened] = await readLauncherPacks(home);
      const src = path.join(home, `lights-${v}.jar`);
      await jar(src, v + '.0');
      const next = await want({});
      next.files.push({ name: `mods/lights-${v}.jar`, path: src });
      step = await syncLauncherPack(reopened, next, 'v' + v, host);
      assert.equal(step.pack.problem, null);
      assert.deepEqual(
        await mods(game()),
        choice === 'removed' ? [] : [`lights-${v}.jar${choice === 'disabled' ? '.disabled' : ''}`],
      );
    }
  });

test('legacy removal is remembered across a host-side gap, even when the old pack only knew file hashes', async (t) => {
  const { host, install, game, want, home } = await setup(t);
  const pack = await install({ 'mods/lights-v1.jar': 'original', 'mods/unrelated.jar': 'other' });
  assert.equal(pack.modIds, undefined);
  await rm(path.join(game(), 'mods/lights-v1.jar'));
  // Neither the game nor the server has the old file now. Still remove the unrelated managed mod.
  const gap = await syncLauncherPack(pack, await want({}), 'host-removed', host);
  assert.deepEqual(await mods(game()), []);
  assert.equal(gap.pack.problem, null);
  await writeLauncherPacks(home, [gap.pack]);
  const [reopened] = await readLauncherPacks(home);
  const { writeZip } = await import('../dist/src/core/zip.js');
  const jar = path.join(home, 'lights-v2.jar');
  await writeZip(jar, [
    {
      name: 'fabric.mod.json',
      data: Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'lights', version: '2.0', environment: 'client' })),
    },
  ]);
  const desired = await want({});
  desired.files.push({ name: 'mods/lights-v2.jar', path: jar });
  const retry = await syncLauncherPack(reopened, desired, 'host-returned', host);
  assert.deepEqual(await mods(game()), []);
  assert.match(retry.pack.problem, /removed mod|renamed/i);
  assert.equal(retry.pack.signature, null);
  // Restoring the original name resolves the ambiguity without overwriting a player's replacement file.
  await writeFile(path.join(game(), 'mods/lights-v1.jar'), 'personal replacement');
  const resumed = await syncLauncherPack(retry.pack, await want({}), 'matched-again', host);
  assert.equal(resumed.pack.problem, null);
  assert.equal(await readFile(path.join(game(), 'mods/lights-v1.jar'), 'utf8'), 'personal replacement');
  const again = await syncLauncherPack(resumed.pack, desired, 'user-reviewed', host);
  assert.equal(again.pack.problem, null);
  assert.deepEqual(await mods(game()), ['lights-v1.jar', 'lights-v2.jar']);
});
