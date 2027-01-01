import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const built = f => pathToFileURL(path.resolve('dist/' + f + '.js')).href;
const { PremiumClient } = await import(built('src/core/premium-client'));
const { AccountService } = await import(built('src/core/accounts'));
const { AccountIntegration } = await import(built('src/core/account-integration'));
const { createIdentity } = await import(built('src/core/peer-transport'));
const { PremiumService } = await import(built('src/premium/server'));
const main = await readFile('dist/apps/desktop/main.js','utf8');
const between = (start,end) => {
  const at=main.indexOf(start), stop=main.indexOf(end,at+1);
  assert.ok(at>0 && stop>at, `compiled anchors ${start} / ${end}`);
  return main.slice(at,stop);
};
const link = between('let premiumLinking;', 'agentHelper = new EngineerSessions(');
const cases = [between("case 'accountUpdateProfile':", "case 'accountSend':"),between("case 'premiumStatus':", "case 'cloudKeepGroup':"),between("case 'cloudSyncList':", "case 'cloudSyncUpload':")].join('\n');

const a = { username:'pine_a',password:'synthetic red pine' }, b = { username:'lake_b',password:'synthetic blue lake' };
const vault = {encrypt:text=>Buffer.from(text),decrypt:bytes=>bytes.toString()};
async function rig(t){
  const root=await mkdtemp(path.join(process.env.TMPDIR,'r3-premium-profiles-'));
  const identity=await createIdentity(), device=await createIdentity();
  const directory=new AccountService(path.join(root,'directory'),identity);
  let service,accounts;
  t.after(async()=>{accounts?.close();await service?.close();await directory.close();await rm(root,{recursive:true,force:true,maxRetries:5});});
  await directory.listen({host:'127.0.0.1',port:0});
  const endpoint={...directory.endpoint,fingerprint:identity.fingerprint};
  service=new PremiumService({root:path.join(root,'test-service'),host:'127.0.0.1',port:0,accountEndpoint:endpoint,devMock:true});
  const {baseUrl,host}=await service.start();
  assert.equal(host,'127.0.0.1');
  const home=path.join(root,'profile');
  accounts=new AccountIntegration(home,device,vault,{},endpoint);
  await accounts.authenticate('register',b);
  await accounts.authenticate('register',a);
  const create=()=>new PremiumClient(home,{baseUrl,vault}), premium=create();
  const handlers=new Function('accounts','premiumClient',`let linkPremium,appNotice; ${link}
return {link:linkPremium,async call(method,p={}){switch(method){${cases}}}};`)(accounts,premium);
  const reads=[]; // the serverId filter distinguishes explicit lists from subscriptionSnapshot counts
  const original=service.store.listCloudSnapshots.bind(service.store);
  t.mock.method(service.store,'listCloudSnapshots',(owner,...args)=>{if(args[0]==='e'.repeat(32))reads.push(owner);return original(owner,...args);});
  const reopen=async()=> (await create().getSessionInfo());
  return {accounts,service,directory,premium,reopen,home,baseUrl,reads,...handlers};
}
const opts={timeout:20000};
test('two local services: failed B ticket after direct login must not list snapshots as A',opts,async t=>{
  const f=await rig(t);await f.link();
  assert.equal((await f.reopen()).username,a.username);
  await f.call('cloudSyncList',{serverId:'e'.repeat(32)});assert.deepEqual(f.reads,[a.username]);f.reads.length=0;
  const original=f.directory.perform.bind(f.directory);
  const unavailable=t.mock.method(f.directory,'perform',async(op,...rest)=>{if(op==='service-ticket')throw Error('Service is busy; try again shortly');return original(op,...rest);});
  const login=await f.call('accountLogin',b);await f.link();
  assert.equal(login.username,b.username);
  const view=await f.call('premiumStatus');
  assert.equal(view.account.username,b.username);assert.equal(view.signedIn,false);
  await f.call('cloudSyncList',{serverId:'e'.repeat(32)}).catch(()=>null);
  t.diagnostic(JSON.stringify({directory:login.username,displayed:view.account.username,premiumOnDisk:(await f.reopen()).username,actualSnapshotOwners:f.reads}));
  assert.deepEqual(f.reads,[]);
  assert.equal((await f.reopen()).signedIn,false);
  unavailable.mock.restore();await f.link();await f.call('cloudSyncList',{serverId:'e'.repeat(32)});
  assert.deepEqual(f.reads,[b.username]);assert.equal((await f.reopen()).username,b.username);
});

test('two local services: both tickets redeemed before A reply, then A finishes before B',opts,async t=>{
  const f=await rig(t);
  const ready=[Promise.withResolvers(),Promise.withResolvers()], release=[Promise.withResolvers(),Promise.withResolvers()];
  const fetch=globalThis.fetch;let count=0;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(url,f.baseUrl+'/v1/auth/session');
    const i=count++;const res=await fetch(url,init);assert.equal(res.status,200);
    ready[i].resolve();await release[i].promise;return res;
  });
  const old=f.link();await ready[0].promise;
  let next;
  try {
    assert.equal((await f.call('accountLogin',b)).username,b.username);
    next=f.link();await ready[1].promise;
    release[0].resolve();await old;
  } finally {release[0].resolve();release[1].resolve();}
  const error=await next, saved=(await f.reopen()).username;
  t.diagnostic(JSON.stringify({genuineRedemptions:count,directory:(await f.accounts.status()).username,saved,error}));
  assert.equal(saved,b.username);assert.equal(error,null);
});

test('two local services: an authenticated username change retains the auto-sync choice',opts,async t=>{
  const f=await rig(t);await f.link();await f.premium.setAutoSyncOnStop(true);
  const renamed=await f.call('accountUpdateProfile',{username:'cedar_a',currentPassword:a.password});
  assert.equal(renamed.username,'cedar_a');
  assert.equal(await f.link(),null);
  const saved=await f.reopen();
  assert.equal(saved.username,'cedar_a');assert.equal(saved.autoSyncOnStop,true);
});

for (const mismatch of ['other login','logged out','no local identity']) {
  test(`restart between account save and Premium detach: ${mismatch}`,opts,async t=>{
    const f=await rig(t); await f.link();
    await f.premium.setAutoSyncOnStop(true);
    await f.premium.getOrCreateSyncKey();
    // Simulate a restart after the directory change and before the desktop linked the other account.
    if(mismatch==='other login')await f.accounts.authenticate('login',b);
    if(mismatch==='logged out')await f.accounts.logout();
    let localCalls=0;
    const directoryUser=async()=>{
      localCalls++;
      if(mismatch==='no local identity')throw Error('Synthetic unreadable account');
      return f.accounts.localUsername();
    };
    const client=new PremiumClient(f.home,{baseUrl:f.baseUrl,vault,directoryUser});
    const network=[];
    const fetch=globalThis.fetch;
    t.mock.method(globalThis,'fetch',async(url,init)=>{network.push(new URL(url).pathname);return fetch(url,init);});
    const view=await client.getSessionInfo();
    const outcomes=await Promise.allSettled([
      client.setAutoSyncOnStop(false),client.getOrCreateSyncKey(),client.listCloudSnapshots('e'.repeat(32)),
    ]);
    t.diagnostic(JSON.stringify({mismatch,user:view.username,auto:view.autoSyncOnStop,outcomes:outcomes.map(r=>r.status),network}));
    assert.equal(view.signedIn,false);
    assert.equal(view.autoSyncOnStop,false);
    assert.ok(outcomes.every(r=>r.status==='rejected'));
    assert.deepEqual(network,[]);
    assert.ok(localCalls>0);
    assert.equal((await f.reopen()).autoSyncOnStop,true,'an unrelated user did not change the earlier preference');
  });
}
test('a paired local identity works offline without calling the directory for each cloud read',opts,async t=>{
  const f=await rig(t); await f.link(); await f.premium.setAutoSyncOnStop(true);
  let calls=0;
  const perform=f.directory.perform.bind(f.directory);
  t.mock.method(f.directory,'perform',async(op,...rest)=>{calls++;return perform(op,...rest);});
  const client=new PremiumClient(f.home,{baseUrl:f.baseUrl,vault,directoryUser:()=>f.accounts.localUsername()});
  assert.equal((await client.getSessionInfo()).autoSyncOnStop,true);
  await client.listCloudSnapshots('e'.repeat(32));
  assert.deepEqual(f.reads,[a.username]);
  assert.equal(calls,0);
});
