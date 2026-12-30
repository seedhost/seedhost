import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { AccountIntegration } from '../dist/src/core/account-integration.js';

// Only post-login synthetic directory replies, no actual authentication or service.
// Two integration instances can represent a new app with an older read still outstanding.
const timeout = { timeout: 30000 };
const main = await fs.readFile('dist/apps/desktop/main.js','utf8');
function ipc(accounts, method, p = {}) {
  const code = main.split(`case '${method}':`)[1].split('case ')[0];
  return new (async()=>{}).constructor('accounts','p',code)(accounts,p);
}
async function setup(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR,'r5-view-'));
  const vault = { encrypt: text => Buffer.from(text), decrypt: data => data.toString() };
  const viewers = new Map();
  const state = { name: 'alder', bio: new Map([['alder','Alpine'],['birch','Bay']]), saves: [], offline: false };
  const instances = [];
  t.after(async()=>{for (const i of instances) i.close(); await fs.rm(root,{recursive:true,force:true,maxRetries:5});});
  const open = () => {
    const instance = new AccountIntegration(root, {}, vault, {});
    instance.client = {
      endpoint: { host:'127.0.0.1',port:0,fingerprint:'a'.repeat(64) }, close() {},
      async call(op, args) {
        const username = viewers.get(args.token) ?? state.name;
        const contact = username === 'alder' ? state.contact ?? 'maple' : 'ash';
        const profile = () => ({ username, color:'ocean', photo:null, bio:state.bio.get(username) });
        if (state.offline) throw Error('fixture disconnected');
        if (op === 'capabilities') return { protocol:2, features:['profiles','presence'] };
        if (op === 'me') return { username };
        if (op === 'logout') return {};
        if (op === 'friend-list') return { friends:[{username:contact,since:1}] };
        if (op === 'friend-presence') return { online:[contact] };
        if (op === 'friend-inbox') return { sent:[], requests:[{ id:randomUUID(),from:contact,expiresAt:Date.now()+50000 }] };
        if (op === 'profile-get') return { profiles:args.usernames.includes(username)?[profile()]:[] };
        if (op === 'profile-set') { state.saves.push(username); state.bio.set(username,args.bio); return profile(); }
        if (op === 'profile-photo-remove') { state.saves.push(username); return {photo:null}; }
        throw Error('Unexpected operation: '+op);
      },
    };
    instances.push(instance);
    return instance;
  };
  let count = 0;
  const enter = async (instance, username) => {
    state.name = username;
    const label = (++count).toString(16).padStart(64,'0');
    viewers.set(label,username);
    const result = await instance.startSession({username,token:label,expiresAt:Date.now()+600000},username,'login');
    assert.equal(result.username, username);
  };
  const current = open(); await enter(current,'alder');
  return { current, open, enter, state };
}
function hold(t, client, name) {
  const seen = Promise.withResolvers(), go = Promise.withResolvers();
  const call = client.call.bind(client);
  let fired = false;
  t.mock.method(client,'call',async (op,...args)=>{
    const result = await call(op,...args);
    if (!fired && op===name) { fired=true; seen.resolve(); await go.promise; }
    return result;
  });
  return { started:seen.promise, release:go.resolve };
}
const names = { usernames:['alder','birch'],fresh:true };
for (const [op,method] of [['me','accountStatus'],['friend-list','accountFriends'],['friend-inbox','accountFriendRequests'],['friend-presence','accountFriendPresence'],['profile-get','accountProfiles']]) {
  for (const mode of ['profile changed on disk','local switch','offline logout','ABA','steady']) {
    test(`delayed ${method} after ${mode}`,timeout,async t=>{
      const {current,open,enter,state}=await setup(t);
      const gate=hold(t,current.client,op);
      const pending=ipc(current,method,names).catch(error=>error);
      await gate.started;
      try {
        if (mode==='profile changed on disk') await enter(open(),'birch');
        if (mode==='local switch') await enter(current,'birch');
        if (mode==='ABA') { await enter(current,'birch'); state.contact='cedar';state.bio.set('alder','New Alpine');await enter(current,'alder'); }
        if (mode==='offline logout') { state.offline=true; await current.logout(); state.offline=false; }
      } finally { gate.release(); }
      const old=await pending;
      const next=open(), after=(await next.status()).username;
      const show=result=>result instanceof Error?'refused':method==='accountStatus'?result.username:
        method==='accountFriends'?result[0]?.username:method==='accountFriendRequests'?result[0]?.from:
        method==='accountFriendPresence'?result.online[0]:result.profiles[0]?.bio;
      const original=show(old), now=after?show(await ipc(next,method,names)):null;
      t.diagnostic(`${method}/${mode}: old=${original}, reopened=${after}, fresh=${now}`);
      assert.equal(after,mode==='offline logout'?null:mode==='steady'||mode==='ABA'?'alder':'birch');
      if (method==='accountStatus' || mode==='steady') assert.equal(original,now);
      else assert.ok(old instanceof Error || original===now, 'an old reply cannot populate the new account view');
    });
  }
}
for (const method of ['accountProfileSave','accountProfilePhoto']) for (const swap of [false,true]) {
  test(`saving a profile across delayed capability check: ${method}, changed=${swap}`,timeout,async t=>{
    const {current,open,enter,state}=await setup(t);
    const gate=hold(t,current.client,'capabilities');
    const work=ipc(current,method,{color:'ocean',bio:'Alpine edit',data:null}).catch(error=>error);
    await gate.started;
    try { if (swap) await enter(open(),'birch'); } finally { gate.release(); }
    const result=await work;
    const profile=(await ipc(open(),'accountProfiles',names)).profiles[0];
    t.diagnostic(`${method}/${swap}: saved=${state.saves}, reply=${result.message||'success'}, reopened=${profile.bio}`);
    if (swap) { assert.deepEqual(state.saves,[]); assert.ok(result instanceof Error); assert.equal(profile.bio,'Bay'); }
    else { assert.deepEqual(state.saves,['alder']); assert.equal(result.profile.username,'alder'); }
  });
}

test('a profile save confirmed by the old directory cannot replace the new account’s view',timeout,async t=>{
  const {current,open,enter,state}=await setup(t);
  const gate=hold(t,current.client,'profile-set');
  const work=ipc(current,'accountProfileSave',{color:'ocean',bio:'Changed before switching'}).catch(error=>error);
  await gate.started;
  try { await enter(open(),'birch'); } finally { gate.release(); }
  const result=await work;
  const profile=(await ipc(open(),'accountProfiles',names)).profiles[0];
  t.diagnostic(`saved=${state.saves}, reply=${result.message || result.profile.username}, reopened=${profile.username}`);
  assert.deepEqual(state.saves,['alder']);assert.equal(profile.bio,'Bay');assert.ok(result instanceof Error);
});
