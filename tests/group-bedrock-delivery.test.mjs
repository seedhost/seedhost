// Compiled shutdown + snapshot path, local endpoints, controlled provider timing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createSocket } from 'node:dgram';
import { createServer } from 'node:net';
import path from 'node:path';
import { tmpdir } from 'node:os';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const core = name => import(pathToFileURL(path.resolve('dist/src/core', name+'.js')));
const {SeedHostApplication: App} = await core('application');
const {saveBedrockGroupAddress, readBedrock, BEDROCK_FILE} = await core('bedrock');
const {materializeSnapshot} = await core('snapshots');
const {groupAddressGoneAtPlayit} = await core('group-address');
const noop = () => {};
for (const timing of ['before Stop', 'delayed while stopping']) for (const kind of ['new endpoint', 'clear']) {
  test(`Bedrock retry ${timing} / ${kind}: published revision and local world agree`, {timeout:15000}, async t => {
    const root=await fs.mkdtemp(path.join(tmpdir(),'r6a3-shared-'));
    const tcp=createServer(), ports=[];
    t.after(async()=>{
      for(const udp of ports) await new Promise(resolve=>udp.close(resolve));
      await new Promise(resolve=>tcp.close(resolve));
      await fs.rm(root,{recursive:true,force:true,maxRetries:5});
    });
    tcp.listen(0,'127.0.0.1');await once(tcp,'listening');
    for(const who of ['a','b']){
      const s=createSocket('udp4');s.bind(0,'127.0.0.1');await once(s,'listening');ports.push(s);
    }
    const previous={address:'former.tun.ply.gg',port:ports[0].address().port};
    const current=kind==='clear'?null:{address:'current.tun.ply.gg',port:ports[1].address().port};
    const serverDir=path.join(root,'fixture'), storeDir=path.join(root,'store'), restored=path.join(root,'restored');
    await fs.mkdir(serverDir);
    await fs.writeFile(path.join(serverDir,BEDROCK_FILE),JSON.stringify({version:1,platform:'fabric',files:[],groupAddress:previous}));
    await fs.writeFile(path.join(serverDir,'revision.txt'),'pc-b-last-save');
    const fp='a'.repeat(64), group={fingerprint:fp}, identity={fingerprint:'b'.repeat(64)};
    const server={id:'alpine',group,serverDir,storeDir,snapshotId:null};
    const p={pid:1,state:'running',async stop(){this.pid=undefined;this.state='offline';}};
    const entered=Promise.withResolvers(), release=Promise.withResolvers();
    const events=[];
    const address={hosting:false, bedrockEndpoint:null,async startHosting(_r,_k,port,bedrockPort){
      assert.equal(port,tcp.address().port);assert.equal(bedrockPort,ports[1].address().port);
      entered.resolve();await release.promise;events.push('agent resolved');this.hosting=true;this.bedrockEndpoint=current;
    },async stopHosting(){this.hosting=false;}};
    // No synthetic implementation of the save path. Only replace the relay calls
    // of the exact compiled retry method and capture the publication boundary.
    const relay={relayAlwaysOnStatus:async()=>null,relaySharedAddress:async()=>({configured:true}),
      relaySharedAddressKey:async()=>({record:{address:'fixture.tun.ply.gg'}}),
      relayStatus:async()=>({state:'transferred',owner:identity.fingerprint}),
      saveBedrockGroupAddress,groupAddressGoneAtPlayit};
    const start=Function(...Object.keys(relay),`return ({${App.prototype.startGroupSharedAddress.toString()}}).startGroupSharedAddress`)(...Object.values(relay));
    let published;
    const app=Object.assign(Object.create(App.prototype),{
      metrics:{reset:noop},process:p, options:{groupAddress:{}}, identity, saved:{peers:[group]}, playerSamples:new Map(),groupKeepOnline:new Map(),groupKeepOnlineAt:new Map(),
      bedrockLaunch:{process:p,serverId:server.id,port:ports[1].address().port},groupAddresses:new Map([[fp,address]]),groupAddressGone:new Set(),
      currentPlayerPort:async()=>tcp.address().port,groupAddressFor:()=>address,armGroupLease:noop,disarmGroupLease:noop,stopGroupOnlineWatch:noop,
      activeServer:()=>server, cancelPendingCrashRestart:noop, stopRecovery:()=>false, timed:async(label,action)=>{
        const value=await action();
        return value;
      }, closeGameGateway:noop,
      setBusy:noop,warmFileChecks:noop,closeGroupHostSession:noop,closeGroupGameTunnel:noop,staleGroupAddressView:noop,noteGroupAddressConfigured:noop,
      log:message=>events.push(String(message).slice(0,48)),retryGroupSharedAddress:noop, queueStoppedRevision:noop,retainCompletedBackup:noop,persist:noop,
      ledger:()=>({markUncertain:noop,stopHosting:async()=>{events.push('sealed snapshot');release.resolve();}}),
      publishStoppedGroupWorld:async(_s,id)=>{published=id;events.push('published');},serverHostingPrefs:()=>({}),
    });
    const publish = start.call(app,server,1);
    // Resolve the delayed result when Stop actually waits for the retry to finish.
    app.groupAddressAttempt = { then(ok,fail) { release.resolve(); return publish.then(ok,fail); } };
    await entered.promise;
    if(timing==='before Stop'){release.resolve();assert.equal(await app.groupAddressAttempt,true);}
    try {await app.stopServerTimed();} finally {release.resolve();}
    assert.equal(await app.groupAddressAttempt,true);
    assert.ok(published);await materializeSnapshot(storeDir,published,restored);
    const disk=(await readBedrock(serverDir)).groupAddress, handed=(await readBedrock(restored)).groupAddress;
    assert.equal(await fs.readFile(path.join(restored,'revision.txt'),'utf8'),'pc-b-last-save');
    t.diagnostic(JSON.stringify({events,disk,handed}));
    assert.deepEqual(disk,current);assert.deepEqual(handed,current);
  });
}
