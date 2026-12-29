import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { AccountClient, AccountService } from '../dist/src/core/accounts.js';
import { AccountIntegration } from '../dist/src/core/account-integration.js';
import { createIdentity, listenPeer, readFrame } from '../dist/src/core/peer-transport.js';
const credentials={username:'rescue_test',password:'test-only-long-secret'};
async function setup(t){
  const root=await mkdtemp(path.join(process.env.TMPDIR,'rescue-'));
  const identity=await createIdentity(), server=await createIdentity();
  const service=new AccountService(path.join(root,'dir'),server);
  await service.listen({host:'127.0.0.1',port:0});
  const state={drop:0,connections:0};
  const sockets=new Set();
  const proxy=createServer(s=>{
    state.connections++;
    if(state.drop>0){state.drop--;s.destroy();return;}
    const dest=connect(service.endpoint.port,'127.0.0.1');
    for(const x of [s,dest]){sockets.add(x);x.on('error',()=>{});x.once('close',()=>{sockets.delete(x);s.destroy();dest.destroy();});}
    s.pipe(dest).pipe(s);
  });
  proxy.listen(0,'127.0.0.1'); await once(proxy,'listening');
  const endpoint={host:'127.0.0.1',port:proxy.address().port,fingerprint:server.fingerprint};
  const client=new AccountClient(identity,endpoint);
  t.after(async()=>{client.close();proxy.close();for(const s of sockets)s.destroy();await service.close();await rm(root,{recursive:true,force:true,maxRetries:5});});
  return {root,identity,endpoint,client,state};
}
test('a TCP connection that closes before TLS does not strand signup or login',async t=>{
  const {client,state}=await setup(t);
  for(const op of ['register','login']){
    state.drop=1;
    assert.equal((await client.call(op,credentials)).username,credentials.username);
  }
  assert.equal(state.connections,4);
});
test('transient failure opening a fresh invitation read is retried once',async t=>{
  const {client,state}=await setup(t);
  const {token}=await client.call('register',credentials);
  state.drop=1;
  await assert.rejects(client.call('request',{token,id:'11111111-1111-4111-8111-111111111111'}),/Invitation not found/);
  assert.equal(state.connections,3);
});
test('a persistent reset is bounded and a wrong certificate is final',async t=>{
  const {client,state,identity,endpoint}=await setup(t);
  state.drop=3;
  await assert.rejects(client.call('register',credentials));
  assert.equal(state.connections,2);
  state.drop=0;
  const wrong=new AccountClient(identity,{...endpoint,fingerprint:identity.fingerprint});
  await assert.rejects(wrong.call('register',credentials),{code:'PEER_PIN_MISMATCH'});
  assert.equal(state.connections,3);
});
test('a lost signup reply never repeats registration and suggests logging in',async t=>{
  const server=await createIdentity(),identity=await createIdentity();let writes=0;
  const listener=await listenPeer(server,[],async socket=>{
    const frame=await readFrame(socket);if(frame.op==='register')writes++;socket.destroy();
  },{host:'127.0.0.1',port:0,authorizeCertificate:async()=>'trusted'});
  t.after(()=>listener.close());
  const client=new AccountClient(identity,{host:'127.0.0.1',port:listener.port,fingerprint:server.fingerprint});
  await assert.rejects(client.call('register',credentials),/log in/i);
  assert.equal(writes,1);
});

test('short Windows scanner locks do not break inbox reads or saving a login',{skip:process.platform!=='win32'},async t=>{
  const {root,identity,endpoint}=await setup(t);
  const vault={encrypt:v=>Buffer.from(v),decrypt:v=>v.toString()};
  const open=()=>new AccountIntegration(root,identity,vault,{},endpoint);
  const a=open(),b=open();
  t.after(()=>{a.client.close();b.client.close();});
  await a.authenticate('register',credentials);
  async function locked(ms,action){
    const child=spawn('powershell.exe',['-NoProfile','-Command',`$ErrorActionPreference='Stop';$f=[IO.File]::Open($env:TEST_ACCOUNT,'Open','Read','None');try{Write-Output ready;Start-Sleep -Milliseconds ${ms}}finally{$f.Dispose()}`],{env:{...process.env,TEST_ACCOUNT:path.join(root,'account.enc')}});
    const done=once(child,'exit');
    try{assert.match(String((await Promise.race([once(child.stdout,'data'),done]))[0]),/ready/);return await action();}
    finally{await done;}
  }
  assert.deepEqual(await locked(300,()=>b.requests()),[]);
  assert.equal((await locked(1100,()=>a.authenticate('login',credentials))).signedIn,true);
});
