import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { AccountService } from '../dist/src/core/accounts.js';
import { AccountIntegration } from '../dist/src/core/account-integration.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { encodeInvite } from '../dist/src/core/invites.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { RelayNode } from '../dist/src/core/relay.js';
const vault = {encrypt: s => Buffer.from(s), decrypt: b => b.toString()};
const bind = {host:'127.0.0.1',port:0};

async function journey(t, pathTaken) {
  const root = await mkdtemp(path.join(tmpdir(), 'r4a2-leave-'));
  const [di,owner,member,ri] = await Promise.all(Array.from({length:4}, () => createIdentity()));
  const relay = new RelayNode(path.join(root,'relay'),ri,{name:'Lake',log(){}});
  const group = {fingerprint:ri.fingerprint, serverId:null};
  let service, alice, bob, host, guest;
  const close = async () => {
    alice?.close(); bob?.close();
    await guest?.close(); await host?.close(); await service?.close();
    alice=bob=host=guest=service=undefined;
  };
  t.after(async()=>{await close();await relay.close();await rm(root,{recursive:true,force:true,maxRetries:5});});
  const open = async () => {
    service = new AccountService(path.join(root,'directory'),di);
    await service.listen(bind);
    const endpoint = {...service.endpoint,fingerprint:di.fingerprint};
    host = new SeedHostApplication(path.join(root,'alice'),owner,{groupHandbackCheckMs:0});
    guest = new SeedHostApplication(path.join(root,'bob'),member,{groupHandbackCheckMs:0});
    await host.open(); await guest.open();
    alice = new AccountIntegration(host.root,owner,vault,host,endpoint);
    bob = new AccountIntegration(guest.root,member,vault,guest,endpoint);
  };
  await relay.open(); await relay.trust('alice',owner.fingerprint); await relay.setOwner(owner.fingerprint);
  await relay.listen(bind); await open();
  for(const [user,username] of [[alice,'alice'],[bob,'bob']]) await user.authenticate('register',{username,password:randomBytes(16).toString('hex')});
  await bob.socialAccept((await alice.socialSend('bob')).id);
  await host.joinHostingGroup({code:(await relay.createInvite()).code,name:'alice'});
  await alice.send('bob',group);
  const [first] = await bob.requests();
  assert.equal(first.group,'Lake');
  let accepted;
  if(['manual','new after leave','offline','unrelated group'].includes(pathTaken)) {
    // A second, normal route into the same group: paste the owner's separate invitation.
    await guest.joinHostingGroup({code:(await relay.createInvite()).code,name:'bob'});
  } else {
    if(pathTaken==='interrupted') {
      const call = bob.client.call.bind(bob.client);
      bob.client.call = async (op,...args) => {
        if(op==='dismiss') await service.close(); // directory outage after verified enrollment, before dismissal
        return call(op,...args);
      };
      const reported = await bob.accept(first.id).then(()=>true,()=>false);
      assert.equal(reported,false);
    } else if(pathTaken==='removed') {
      // A removes B only after both local storage and relay have verified enrollment.
      const call = bob.client.call.bind(bob.client);
      bob.client.call = async (op,...args) => {
        if(op==='dismiss') { await alice.socialRemove('bob'); bob.client.call=call; }
        return call(op,...args);
      };
      accepted = await bob.accept(first.id).then(r=>r.joined,e=>e.message);
    } else assert.equal((await bob.accept(first.id)).joined,true);
  }
  await close(); await open();
  const joined = (await guest.getState()).pendingGroups.some(g => g.fingerprint===ri.fingerprint);
  assert.equal(joined,true);
  const beforeLeave = (await bob.requests()).length;
  if(pathTaken==='removed') {
    assert.deepEqual(await bob.socialFriends(),[]);
    assert.equal(beforeLeave,0);
    console.log({pathTaken,joined,beforeLeave,accepted});
    assert.equal(accepted,true);
    return;
  }
  if(pathTaken==='new after leave'){
    const save=guest.persist.bind(guest);
    t.mock.method(guest,'persist',async(...args)=>{
      await save(...args);
      // A new, valid invitation replaces the spent one before directory cleanup.
      await alice.send('bob',group);
    },{times:1});
  }
  if(pathTaken==='unrelated group'){
    const other='a'.repeat(64);
    t.mock.method(host,'createInviteForGroup',async fingerprint=>{
      assert.equal(fingerprint,other);
      return {code:encodeInvite({relayFingerprint:other,relayName:'Lake',host:'127.0.0.1',port:service.endpoint.port,
        token:randomBytes(16),expiresAt:Math.floor(Date.now()/1000)+3600})};
    },{times:1});
    await alice.send('bob',{fingerprint:other,serverId:null});
    assert.equal((await bob.requests()).length,2);
  }
  if(pathTaken==='offline')await service.close();
  const start=performance.now();
  const left = await guest.leaveGroup(null,ri.fingerprint);
  if(pathTaken==='offline')assert.ok(performance.now()-start<5000,'an unavailable directory must not prevent leaving');
  assert.equal(left.left,true);
  await close(); await open();
  const pending = (await guest.getState()).pendingGroups.length;
  assert.equal(pending,0);
  const after = await bob.requests();
  const stale = after.some(r => r.id===first.id);
  if(pathTaken==='offline'){
    assert.equal(stale,true,'directory unavailable, still available for explicit decline');
    await bob.decline(first.id);
    assert.deepEqual(await bob.requests(),[]);
    return;
  }
  if(pathTaken==='new after leave'||pathTaken==='unrelated group'){
    assert.equal(after.length,1); assert.notEqual(after[0].id,first.id);
    return;
  }
  // A genuinely new invitation from the owner must still arrive with its own ID.
  await alice.send('bob',group);
  const retry = await bob.requests();
  const newId = retry.length===1 && retry[0].id!==first.id;
  console.log({pathTaken,joined,beforeLeave,pending,afterReopen:after.length,stale,newId});
  assert.equal(newId,true);
  assert.equal(stale,false);
}
for(const pathTaken of ['normal','manual','interrupted','removed','new after leave','offline','unrelated group']) test(pathTaken==='removed'?'confirmed enrollment, sender removes friend before dismissal':('leave + reopen clears spent directory request: '+pathTaken), t=>journey(t,pathTaken));
