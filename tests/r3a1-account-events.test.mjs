import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtemp, rm, readFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { crc32, deflateSync } from 'node:zlib';
import path from 'node:path';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { AccountService } from '../dist/src/core/accounts.js';
import { AccountIntegration } from '../dist/src/core/account-integration.js';

const pine = { username: 'pine_a', password: 'test-only red pine' };
const lake = { username: 'lake_b', password: 'test-only blue lake' };
const vault = { encrypt: text => Buffer.from(text), decrypt: bytes => bytes.toString() };
const look = bio => ({ color: 'ocean', bio });
// In-memory synthetic pixels, no device photo or native image tool.
function avatar(marker) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const head = Buffer.alloc(4), tail = Buffer.alloc(4);
    head.writeUInt32BE(data.length); tail.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(32); header.writeUInt32BE(32, 4); header[8] = 8; header[9] = 6;
  const pixels = Buffer.alloc(32 * 129, marker);
  for (let i=0; i<32; i++) pixels[i*129] = 0;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]).toString('base64');
}
async function fixture(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'daily-profile-'));
  const [host, one, two] = await Promise.all([createIdentity(), createIdentity(), createIdentity()]);
  const service = new AccountService(path.join(root,'directory'), host), clients = [];
  t.after(async () => {
    for (const client of clients) client.close();
    await service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await service.listen({ host: '127.0.0.1', port: 0 });
  const open = (id=one) => {
    const app = new AccountIntegration(path.join(root,id===one?'PC1':'PC2'),id,vault,{}, { ...service.endpoint, fingerprint:host.fingerprint });
    clients.push(app.client); return app;
  };
  const a = open(), second = open(two);
  await a.authenticate('register',pine);
  const session = () => readFile(path.join(root,'PC1','account.enc'));
  return { a,second,open,session,file:path.join(root,'PC1','account.enc') };
}
// Hold the actual service reply, after the read/commit, before the app can consume it.
function delayReply(t, client, op) {
  const seen = Promise.withResolvers(), gate = Promise.withResolvers();
  const original = client.call.bind(client);
  let once = true;
  t.mock.method(client, 'call', async (method,...args) => {
    const reply = await original(method,...args);
    if (once && method===op) { once=false; seen.resolve(); await gate.promise; }
    return reply;
  });
  return { before: seen.promise, release: gate.resolve };
}
const limit = { timeout: 30000 };
for (const field of ['bio','photo','offline']) {
  test(`after another PC renames the account, ${field} follows the verified name without rewriting the session`, limit, async t => {
    const {a,second,session,open} = await fixture(t);
    await second.authenticate('login',pine);
    const original = await session();
    await second.updateProfile({ username:'cedar_a', currentPassword:pine.password });
    assert.equal((await a.status()).username, 'cedar_a');
    if (field==='offline') {
      t.mock.method(a.client,'call',async()=>{throw Error('Offline');},{times:1});
      const offline=await a.status();
      assert.equal(offline.online,false);
      assert.equal(offline.username,'cedar_a');
    } else {
      const result = field==='bio' ? await a.saveProfileLook(look('Written after rename')) : await a.setProfilePhoto(avatar(83));
      assert.equal(result.profile.username,'cedar_a');
      const remote = (await second.profiles(['cedar_a'],{fresh:true})).profiles[0];
      assert.deepEqual(remote,result.profile);
    }
    assert.ok(original.equals(await session()));
    assert.equal((await open().status()).username,'cedar_a');
  });
}

test('an old status response cannot report the pre-rename name after a newer status',limit,async t=>{
  const {a,second}=await fixture(t);
  await second.authenticate('login',pine);
  const hold=delayReply(t,a.client,'me');
  const stale=a.status(); await hold.before;
  try {
    await second.updateProfile({username:'cedar_a',currentPassword:pine.password});
    assert.equal((await a.status()).username,'cedar_a');
  } finally { hold.release(); }
  assert.equal((await stale).username,'cedar_a');
});

for(const action of ['switch','logout']) {
  test(`a prior account status cannot survive a local ${action}`,limit,async t=>{
    const {a,open}=await fixture(t);
    const hold=delayReply(t,a.client,'me');
    const old=a.status(); await hold.before;
    try {
      if(action==='switch')await a.authenticate('register',lake);
      else await a.logout();
    }finally{hold.release();}
    const current=await open().status();
    assert.equal(current.username, action==='switch'?lake.username:null);
    assert.equal((await old).username,current.username);
  });
}

test('a delayed self-profile read cannot populate another account’s private profile cache',limit,async t=>{
  const {a,open}=await fixture(t);
  await a.saveProfileLook(look('Only Pine should see this'));
  const hold=delayReply(t,a.client,'profile-get');
  const old=a.profiles([pine.username],{fresh:true}).catch(()=>null);await hold.before;
  try {
    await a.authenticate('register',lake);
    assert.deepEqual((await a.profiles([pine.username],{fresh:true})).profiles,[]);
  }finally{hold.release();}
  const late=await old;
  const cached=await a.profiles([pine.username]);
  const disk=await open().profiles([pine.username]);
  assert.deepEqual(disk.profiles,[]);
  assert.deepEqual(cached.profiles,[],'B must not see A’s private cached look after the late reply');
  assert.deepEqual(late?.profiles??[],[]);
});

test('a refresh started before a confirmed save cannot roll back the cache',limit,async t=>{
  const {a,open}=await fixture(t);
  await a.saveProfileLook(look('Before'));
  const hold=delayReply(t,a.client,'profile-get');
  const old=a.profiles([pine.username],{fresh:true});await hold.before;
  try{await a.saveProfileLook(look('After'));}finally{hold.release();}
  await old;
  const fresh=await open().profiles([pine.username]);
  assert.equal(fresh.profiles[0].bio,'After');
  assert.deepEqual(await a.profiles([pine.username]),fresh);
});

test('two PCs updating one photo: only the image actually read back can be confirmed',limit,async t=>{
  const {a,second,open}=await fixture(t);
  await second.authenticate('login',pine);
  const hold=delayReply(t,a.client,'profile-photo-set');
  const previous=a.setProfilePhoto(avatar(85));await hold.before;
  let latest;
  try{latest=await second.setProfilePhoto(avatar(93));}finally{hold.release();}
  await assert.rejects(previous,/could not be confirmed|changed/i);
  assert.equal((await open().profiles([pine.username])).profiles[0].photo, latest.profile.photo);
  assert.equal((await a.setProfilePhoto(null)).profile.photo,null);
});

test('control: offline sign-out removes only the local session and leaves the other PC signed in',limit,async t=>{
  const {a,second,open,session}=await fixture(t);
  await second.authenticate('login',pine);
  t.mock.method(a.client,'call',async()=>{throw Error('Synthetic offline');},{times:1});
  assert.match((await a.logout()).detail,/signed out on this PC/i);
  await assert.rejects(session(),{code:'ENOENT'});
  assert.equal((await open().status()).signedIn,false);
  assert.equal((await second.status()).username,pine.username);
});

for (const timing of ['delayed status', 'service outage', 'cached profile']) {
  test(`a confirmed remote session expiry stays signed out during ${timing} until login`,limit,async t=>{
    const {a,second,session}=await fixture(t);
    const password='new synthetic test marker';
    await second.authenticate('login',pine);
    await a.saveProfileLook(look('Only this account'));
    await a.profiles([pine.username]);
    const file=await session();
    const hold=timing==='delayed status'?delayReply(t,a.client,'me'):null;
    const pending=hold?a.status():null;
    if(hold)await hold.before;
    try {
      await second.updateProfile({username:pine.username,currentPassword:pine.password,newPassword:password});
      assert.equal((await a.status()).signedIn,false);
    } finally { hold?.release(); }
    if(pending)assert.equal((await pending).signedIn,false);
    if(timing==='service outage') {
      const orig=a.client.call.bind(a.client);
      const outage=t.mock.method(a.client,'call',async(op,...args)=>{if(op==='me')throw Error('offline');return orig(op,...args);});
      assert.equal((await a.status()).signedIn,false,'offline status must not restore a known revoked account');
      outage.mock.restore();
    }
    if(timing==='cached profile')await assert.rejects(a.profiles([pine.username]), /sign in/i);
    assert.ok(file.equals(await session()));
    assert.equal((await a.authenticate('login',{username:pine.username,password})).signedIn,true);
    assert.equal((await second.status()).signedIn,true);
  });
}

test('a photo changed during download and restored on the other PC is not stuck on initials',limit,async t=>{
  const {a,second}=await fixture(t);
  await second.authenticate('login',pine);
  const saved=await second.setProfilePhoto(avatar(25));
  const hold=delayReply(t,a.client,'profile-get');
  const pending=a.profiles([pine.username],{fresh:true});await hold.before;
  try{await second.setProfilePhoto(avatar(71));}finally{hold.release();}
  assert.equal((await pending).profiles[0].photo,null,'never use bytes from the wrong revision');
  await second.setProfilePhoto(avatar(25));
  const fresh=await a.profiles([pine.username],{fresh:true});
  assert.ok(fresh.profiles[0].photo===saved.profile.photo,'a valid restored photo should be fetched again');
});

test('relogin after a temporary photo refusal cannot inherit a permanent negative cache',limit,async t=>{
  const {a,second}=await fixture(t);
  await second.authenticate('login',pine);
  const expected=await second.setProfilePhoto(avatar(12));
  const hold=delayReply(t,a.client,'profile-get');
  const pending=a.profiles([pine.username],{fresh:true});await hold.before;
  const password='test-only password after rotation';
  try{await second.updateProfile({username:pine.username,currentPassword:pine.password,newPassword:password});}finally{hold.release();}
  assert.equal((await pending).profiles[0].photo,null);
  await a.authenticate('login',{username:pine.username,password});
  assert.ok((await a.profiles([pine.username],{fresh:true})).profiles[0].photo===expected.profile.photo);
});

for (const action of ['switch','offline logout']) {
  test(`a cold account-file read cannot restore the old identity after ${action}`,limit,async t=>{
    const {open,file}=await fixture(t), cold=open();
    const seen=Promise.withResolvers(), gate=Promise.withResolvers();
    const orig=fs.readFile;
    let first=true;
    fs.readFile=async (name,...args)=>{
      const result=await orig(name,...args);
      if(name===file && first){ first=false;seen.resolve();await gate.promise; }
      return result;
    };
    syncBuiltinESMExports();
    let stale;
    try {
      stale=cold.status(); await seen.promise;
      if(action==='switch')await cold.authenticate('register',lake);
      else {
        const origCall=cold.client.call.bind(cold.client);
        t.mock.method(cold.client,'call',async(op,...args)=>{if(op==='logout')throw Error('Synthetic offline');return origCall(op,...args);});
        await cold.logout();
      }
    }finally{fs.readFile=orig;syncBuiltinESMExports();gate.resolve();}
    const status=await stale, current=await open().status();
    assert.equal(current.username,action==='switch'?lake.username:null);
    assert.equal(status.username,current.username,'a delayed disk read must not emit a superseded identity');
  });
}
