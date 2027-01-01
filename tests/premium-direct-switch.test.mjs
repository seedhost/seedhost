import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const built = f => pathToFileURL(path.resolve('dist/' + f + '.js')).href;
const { PremiumClient } = await import(built('src/core/premium-client'));
const main = await readFile('dist/apps/desktop/main.js','utf8');
const between = (start,end) => {
  const at=main.indexOf(start), stop=main.indexOf(end,at+1);
  assert.ok(at>0 && stop>at, `compiled anchors ${start} / ${end}`);
  return main.slice(at,stop);
};
const link = between('let premiumLinking;', 'agentHelper = new EngineerSessions(');
const cases = [between("case 'accountLogin':", "case 'accountSend':"),between("case 'premiumStatus':", "case 'cloudKeepGroup':"),between("case 'cloudSyncList':", "case 'cloudSyncUpload':")].join('\n');
const pin = 'e'.repeat(64);
async function setup(t, initial='pine_a') {
  const root = await mkdtemp(path.join(process.env.TMPDIR,'link-switch-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
  const baseUrl = 'http://127.0.0.1:0';
  const open = directoryUser => new PremiumClient(root, { baseUrl, directoryUser });
  const premium = open();
  let user=initial;
  const reads=[], gates=new Map();
  const delay = label => {
    const seen=Promise.withResolvers(), release=Promise.withResolvers();
    gates.set(label,async()=>{gates.delete(label);seen.resolve();await release.promise;});
    return { started:seen.promise, release:release.resolve };
  };
  const accounts = {
    online:true, broken:false,
    status: async () => ({ configured:true, signedIn:!!user, online:accounts.online, username:user }),
    serviceTicket: async () => {
      if(!user || accounts.broken)throw Error('Synthetic ticket service unavailable');
      const name=user;await gates.get('ticket-'+name)?.();return name;
    },
    authenticate: async (mode,p)=>{user=p.username;return accounts.status();},
    logout: async ()=>{user=null;return accounts.status();},
  };
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.ok(url.startsWith(baseUrl+'/v1/'));
    const route=url.slice(baseUrl.length);
    if(route==='/v1/auth/session') {
      const username=JSON.parse(options.body).ticket;
      await gates.get('auth-'+username)?.();
      return Response.json({subscription:{username},token:'synthetic-'+username});
    }
    const owner=options.headers.authorization.replace('Bearer synthetic-','');
    reads.push({route,owner});
    await gates.get(route)?.();
    if(route==='/v1/cloud/groups') return Response.json({ entitled:true, quotaBytes:20,usedBytes:10,groups:[{group:pin,label:owner+'-private'}] });
    if(route==='/v1/cloud-sync/snapshots') return Response.json({ snapshots:[{id:owner+'-private'}] });
    if(route==='/v1/subscription')return Response.json({username:owner});
    if(route==='/v1/agent/chat')return Response.json({content:owner+'-reply',toolCalls:[]});
    if(route==='/v1/subscription/portal')return Response.json({portalUrl:'https://example.invalid/'+owner});
    assert.fail('unexpected fixture route '+route);
  });
  const handlers = new Function('accounts','premiumClient',`let linkPremium; ${link}
return { link:linkPremium, async call(method,p={}) {switch(method){${cases}}}};`)(accounts,premium);
  const call=handlers.call;
  const switchTo = async username=>{ await call('accountLogin',{username}); return handlers.link(); };
  const cloud=()=>call('cloudGroupStatus',{fingerprint:pin});
  const list=()=>call('cloudSyncList');
  const reopen=async()=> (await open().getSessionInfo()).username;
  return {call,link:handlers.link,accounts,premium,reads,delay,switchTo,cloud,list,reopen,open};
}
const timeout = { timeout:8000 };

for(const fail of ['ticket refused','directory offline']){
  test(`direct A → B login, ${fail}: previous owner cannot supply cloud metadata`,timeout,async t=>{
    const f=await setup(t); await f.link();
    assert.equal((await f.cloud()).group.label,'pine_a-private');
    f.reads.length=0;
    if(fail==='directory offline')f.accounts.online=false;
    else f.accounts.broken=true;
    await f.switchTo('lake_b');
    const view=await f.call('premiumStatus');
    assert.equal(view.account.username,'lake_b'); assert.equal(view.signedIn,false);
    const group=await f.cloud().catch(()=>null), list=await f.list().catch(()=>null);
    t.diagnostic(JSON.stringify({account:view.account.username, group:group?.group?.label, first:list?.snapshots?.[0]?.id, saved:await f.reopen(), reads:f.reads}));
    assert.deepEqual(f.reads,[],'cloud queried the previous account after a different login');
    assert.equal(await f.reopen(),null);
    f.accounts.broken=false;f.accounts.online=true;
    assert.equal((await f.cloud()).group.label,'lake_b-private');
    assert.equal(await f.reopen(),'lake_b');
  });
}
for(const first of ['old','new']){
  test(`direct switch without logout: ${first} redemption completes first`,timeout,async t=>{
    const f=await setup(t), a=f.delay('auth-pine_a'), b=f.delay('auth-lake_b');
    const old=f.link();await a.started;
    const next=f.switchTo('lake_b');await b.started;
    try {
      if(first==='old'){ a.release(); await old; }
      else { b.release(); await next; }
    }finally{ a.release(); b.release(); }
    const [oldError,newError]=await Promise.all([old,next]);
    t.diagnostic(JSON.stringify({oldError,newError,saved:await f.reopen()}));
    assert.equal(await f.reopen(),'lake_b');
    assert.equal(newError,null);
  });
}
for(const route of ['/v1/cloud/groups','/v1/cloud-sync/snapshots','/v1/subscription']){
 for(const action of ['logout','switch','A-B-A']){
  test(`late read ${route} after ${action} cannot surface prior account data`,timeout,async t=>{
    const f=await setup(t);await f.link();
    const hold=f.delay(route);
    const result=(route.endsWith('groups')?f.cloud():route.endsWith('snapshots')?f.list():f.call('premiumStatus')).catch(()=>null);
    await hold.started;
    try {
      if(action==='logout')await f.call('accountLogout');
      else {await f.switchTo('lake_b');if(action==='A-B-A')await f.switchTo('pine_a');}
    }finally{hold.release();}
    const late=await result;
    const exposed=late?.snapshots?.[0]?.id || late?.group?.label || late?.subscription?.username;
    t.diagnostic(JSON.stringify({action,route,exposed,reopened:await f.reopen()}));
    assert.equal(exposed,undefined);
    assert.equal(await f.reopen(),action==='logout'?null:action==='switch'?'lake_b':'pine_a');
  });
 }
}

test('control: an uninterrupted same-owner sign-in retains its auto-sync choice',timeout,async t=>{
  const f=await setup(t);await f.link();await f.premium.setAutoSyncOnStop(true);
  await f.switchTo('pine_a');
  assert.equal((await f.premium.getSessionInfo()).autoSyncOnStop,true);
  assert.equal((await f.cloud()).group.label,'pine_a-private');
});

for (const step of ['subscription','cached session','previous login still redeeming']) {
  test(`account identity and sync preference do not travel with a stale ${step}`,timeout,async t=>{
    const f=await setup(t);await f.link();await f.premium.setAutoSyncOnStop(true);
    let pending,gate;
    if(step==='subscription'){
      gate=f.delay('/v1/subscription');pending=f.call('premiumStatus');
    } else if (step==='cached session'){
      const seen=Promise.withResolvers(),done=Promise.withResolvers();gate={started:seen.promise,release:done.resolve};
      let reads=0;
      const info=f.premium.getSessionInfo.bind(f.premium);
      t.mock.method(f.premium,'getSessionInfo',async()=>{
        const reply=await info();
        // First read inside linkPremium, second after directory identity capture in premiumStatus.
        if(++reads===2){seen.resolve();await done.promise;}
        return reply;
      });
      pending=f.call('premiumStatus');
    } else {
      gate=f.delay('auth-lake_b');pending=f.switchTo('lake_b');
    }
    await gate.started;
    if(step==='previous login still redeeming') {
      try {
        f.reads.length=0;
        const list=await f.list().catch(()=>null);
        t.diagnostic(JSON.stringify({whileRelinking:list?.snapshots?.[0]?.id,reads:f.reads}));
        assert.deepEqual(f.reads,[]);
      } finally {gate.release();await pending;}
    } else {
      try { await f.switchTo('lake_b'); } finally {gate.release();}
      const result=await pending;
      t.diagnostic(JSON.stringify({account:result.account.username,subscription:result.subscription?.username,auto:result.autoSyncOnStop,reopened:await f.reopen()}));
      assert.notEqual(result.account.username,'pine_a');
      assert.equal(result.autoSyncOnStop,false);
    }
  });
}

test('cloud reads fail closed if a directory identity cannot be read',timeout,async t=>{
  const f=await setup(t);await f.link();f.reads.length=0;
  f.accounts.status=async()=>{ throw Error('Synthetic session read failure'); };
  const group=await f.cloud().catch(()=>null),list=await f.list().catch(()=>null);
  t.diagnostic(JSON.stringify({group:group?.group?.label,list:list?.snapshots?.[0]?.id,reads:f.reads}));
  assert.deepEqual(f.reads,[]);
});

test('when relinking a different user fails, that user cannot toggle the previous account’s auto-sync',timeout,async t=>{
  const f=await setup(t);await f.link();
  f.accounts.broken=true;await f.switchTo('lake_b');
  const saved=await f.premium.setAutoSyncOnStop(true).then(()=>true,()=>false);
  assert.equal(saved,false,'a detached account must not accept a new sync preference');
  f.accounts.broken=false;await f.switchTo('pine_a');
  assert.equal((await f.premium.getSessionInfo()).autoSyncOnStop,false);
});

test('a direct successful account switch does not transfer auto-sync',timeout,async t=>{
  const f=await setup(t);await f.link();await f.premium.setAutoSyncOnStop(true);
  await f.switchTo('lake_b');
  assert.equal(await f.reopen(),'lake_b');
  assert.equal((await f.premium.getSessionInfo()).autoSyncOnStop,false);
  assert.equal((await f.list()).snapshots[0].id,'lake_b-private');
});

for(const change of ['none','logout','other user','A-B-A']) {
  test(`a late billing hand-off stays with its requesting identity: ${change}`,timeout,async t=>{
    const f=await setup(t); await f.link(); f.reads.length=0;
    const hold=f.delay('/v1/subscription/portal');
    const link=f.premium.billingPortal().catch(()=>null);
    await hold.started;
    try {
      if(change==='logout')await f.call('accountLogout');
      if(change==='other user'||change==='A-B-A')await f.switchTo('lake_b');
      if(change==='A-B-A')await f.switchTo('pine_a');
    }finally{hold.release();}
    const result=await link;
    assert.equal(result?.portalUrl,change==='none'?'https://example.invalid/pine_a':undefined);
    assert.equal(f.reads.filter(item=>item.route==='/v1/subscription/portal').length,1);
  });
}

for (const route of ['/v1/cloud/groups', '/v1/agent/chat']) {
  for (const change of ['none', 'sign out', 'switch back']) {
    test(`An in-flight ${route} write belongs to one login: ${change}`, timeout, async t => {
      const f = await setup(t); await f.link();
      const hold = f.delay(route);
      const result = route.endsWith('groups') ? f.premium.startCloudGroup('fixture', 'ridge')
        : f.premium.chatAgent({ messages: [{ role: 'user', content: 'Inspect' }] });
      await hold.started;
      try {
        if (change === 'sign out') await f.call('accountLogout');
        if (change === 'switch back') { await f.switchTo('lake_b'); await f.switchTo('pine_a'); }
      } finally { hold.release(); }
      if (change === 'none') assert.match(JSON.stringify(await result), /pine_a/);
      else await assert.rejects(result, /account changed/i);
      assert.equal(f.reads.filter(item => item.route === route).length, 1, 'a write must not be replayed');
    });
  }
}

for (const route of ['/v1/cloud/groups', '/v1/subscription/portal', '/v1/agent/chat']) {
  test(`Premium checks directory identity again when ${route} finishes`, timeout, async t => {
    const f = await setup(t); await f.link();
    let name = 'pine_a';
    const client = f.open(async () => name);
    const hold = f.delay(route);
    const request = route.endsWith('groups') ? client.cloudGroups() : route.endsWith('portal')
      ? client.billingPortal() : client.chatAgent({ messages: [{ role: 'user', content: 'Inspect' }] });
    await hold.started;
    // The account file can change before the Premium link receives its sign-out event.
    name = 'lake_b';
    hold.release();
    await assert.rejects(request, /account changed/i);
  });
}
