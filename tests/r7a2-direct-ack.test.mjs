import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';
import { materializeSnapshot } from '../dist/src/core/snapshots.js';

const player='world/playerdata/lake.dat';
const mark=(dir,value)=>fs.writeFile(path.join(dir,player),value);
const read=dir=>fs.readFile(path.join(dir,player),'utf8');
async function settle(pc) {
  for(let i=0;i<600;i++) {
    if(!pc.busy && !pc.installs.size) return;
    await pause(10);
  }
  throw Error('listener did not settle');
}
const validate=(method,params)=>validateCall(method,params,'file:///fixture','file:///fixture',{
  senderId:1,expectedSenderId:1,isMainFrame:true,
});
async function recovery(pc) {
  const main=await fs.readFile(new URL('../dist/apps/desktop/main.js',import.meta.url),'utf8');
  const start=main.indexOf("case 'recoverStopped':"),end=main.indexOf("case 'groupRecoveryStatus':",start);
  assert.ok(start>=0 && end>start);
  const dispatch=new Function('backend','p','selectionEpochNow',"return (async()=>{switch('recoverStopped'){"+main.slice(start,end)+'}})()');
  return dispatch(pc,validate('recoverStopped',{id:pc.activeServer().id,confirmed:true}),()=>1);
}
async function directPair(t,approve) {
  const root=await fs.mkdtemp(path.join(tmpdir(),'r7a2-direct-'));
  const [origin,friend]=await Promise.all([createIdentity(),createIdentity()]);
  const f={root,approvals:0};
  const make=name=>new SeedHostApplication(path.join(root,name),name==='a'?origin:friend,{
    groupHandbackCheckMs:0,groupDisbandCheckMs:0,
    confirmIncomingHandoff:async()=>{f.approvals++;return approve;},
  });
  f.start=async name=>{f[name]=make(name);await f[name].open();await settle(f[name]);};
  f.stop=async name=>{if(f[name]){await settle(f[name]);await f[name].close();f[name]=null;}};
  f.reopen=async name=>{await f.stop(name);await f.start(name);};
  f.listen=async()=>{
    await f.b.startPeerListener();
    const address=(await f.b.getState()).peerEndpoint;
    assert.equal(address.host,'127.0.0.1');
    await f.a.addPeer({name:'Lake',fingerprint:friend.fingerprint,...address});
  };
  f.send=async()=>{try{await f.a.handoff(friend.fingerprint);}finally{if(f.b)await settle(f.b);}};
  f.drop=async()=>{
    const pc=f.b, accept=pc.considerIncoming.bind(pc);
    let dropped=0;
    pc.considerIncoming=async (socket,...args)=>{
      const answer=await accept(socket,...args);
      if(answer){dropped++;socket.destroy();}
      return answer;
    };
    try { await assert.rejects(f.send(),/fenced/i); }
    finally { delete pc.considerIncoming; }
    assert.equal(dropped,1);
    const offer=(await f.a.ledger().status()).offer;
    assert.equal((await pc.ledger().status()).acceptedOfferId,offer.id);
    return offer;
  };
  f.withdraw=()=>f.a.withdrawDirectHandoff(validate('withdrawDirectHandoff',{confirmed:true}).confirmed);
  t.after(async()=>{
    await f.stop('a');await f.stop('b');
    await fs.rm(root,{recursive:true,force:true,maxRetries:5});
  });
  await f.start('a');await f.start('b');
  const input=path.join(root,'original');
  await fs.mkdir(path.join(input,'world','playerdata'),{recursive:true});
  await mark(input,'first delivery');
  await fs.writeFile(path.join(input,'server.properties'),'server-port=0\n');
  await f.a.importExisting(input,true); // confirmed stopped, not an agreement
  await f.a.startPeerListener();
  await f.b.addPeer({name:'Sender',fingerprint:origin.fingerprint,...(await f.a.getState()).peerEndpoint});
  await f.reopen('a'); // No rebind of a previous listener port on address updates.
  await f.listen();
  return f;
}

async function eligibility(t,f) {
  const pcs=[f.a,f.b];
  const original=await Promise.all(pcs.map(pc=>pc.ledger().status()));
  assert.equal(original[0].lineage,original[1].lineage);
  const gates=[];
  try {
    for(const pc of pcs) gates.push(await pc.ledger().startHosting().then(()=>true,e=>{
      assert.match(e.message,/Hosting blocked/);return false;
    }));
  } finally {
    for(const [i,ok] of gates.entries()) if(ok) await pcs[i].ledger().stopHosting(original[i].snapshotId);
  }
  const actual=[];
  for(const [i,pc] of pcs.entries()) {
    if(!gates[i]) { await assert.rejects(pc.createSnapshot());actual.push('refused');continue; }
    const markNow=i?'Lake revision':'Sender revision';
    await mark(pc.activeServer().serverDir,markNow);
    await pc.createSnapshot();
    await f.reopen(i?'b':'a');
    const entry=(i?f.b:f.a).activeServer();
    const restore=path.join(f.root,'restore-'+i);
    await materializeSnapshot(entry.storeDir,entry.snapshotId,restore);
    actual.push(await read(restore));
    assert.equal(actual[i],markNow);
  }
  assert.equal(await read(path.join(f.root,'original')),'first delivery');
  t.diagnostic(JSON.stringify({sameLineage:true,approvals:f.approvals,states:original.map(s=>s.state),
    generations:original.map(s=>s.generation),gates,restores:actual}));
  assert.deepEqual(gates,[false,true],'an acknowledged-on-disk direct handoff cannot create two eligible hosts');
}

for(const mode of ['reconnect','offline after delivery','offline after two lost replies','reopened without listener']) {
  test(`direct ownership after lost receipt: ${mode}`,{timeout:45_000},async t=>{
    const f=await directPair(t,true);
    const first=await f.drop();
    assert.equal(await read(f.b.activeServer().serverDir),'first delivery');
    await f.reopen('a');
    await assert.rejects(f.withdraw(),/online|retry/i);
    assert.deepEqual((await f.a.ledger().status()).offer,first);
    if(mode==='offline after two lost replies') {
      await f.reopen('b');await f.listen();
      assert.deepEqual(await f.drop(),first);
    }
    await f.stop('b'); // The other PC has really stopped; no game has ever existed.
    if(mode==='reconnect') {
      await f.start('b');await f.listen();await f.send();
    } else {
      if(mode==='reopened without listener') await f.start('b');
      const withdrew=await f.withdraw().then(()=>true,e=>e.message);
      await f.reopen('a');
      const recovered=await recovery(f.a).then(()=>true,e=>e.message);
      t.diagnostic(JSON.stringify({withdrew,recovered}));
      if(!f.b) await f.start('b');
    }
    assert.equal(f.approvals,1);
    await f.reopen('a');await f.reopen('b');
    await eligibility(t,f);
  });
}

test('direct explicit refusal still leaves the original PC able to save',async t=>{
  const f=await directPair(t,false);
  await assert.rejects(f.send(),/declined/i);
  await f.reopen('a');await f.reopen('b');
  assert.equal(f.approvals,1);
  assert.equal(f.b.activeServer(),null);
  assert.equal((await f.a.ledger().status()).state,'owned');
  await f.a.createSnapshot();
  assert.equal(await read(f.a.activeServer().serverDir),'first delivery');
});

test('direct reply received but sender confirmation write interrupted: offline is still ambiguous',{timeout:45_000},async t=>{
  const f=await directPair(t,true);
  const getLedger=f.a.ledger.bind(f.a);
  let positive=0;
  f.a.ledger=()=>{
    const ledger=getLedger();
    ledger.confirmTransfer=async()=>{
      positive++;
      throw Object.assign(Error('confirmation storage interrupted'),{code:'EIO'});
    };
    return ledger;
  };
  try { await assert.rejects(f.send(),/confirmation storage interrupted/); }
  finally { delete f.a.ledger; }
  assert.equal(positive,1);
  const pending=await f.a.ledger().status();
  assert.equal((await f.b.ledger().status()).acceptedOfferId,pending.offer.id);
  await f.stop('b');
  await f.reopen('a');
  const withdraw=await f.withdraw().then(()=>true,e=>e.message);
  const recover=await recovery(f.a).then(()=>true,e=>e.message);
  t.diagnostic(JSON.stringify({positive,withdraw,recover}));
  await f.start('b');await f.reopen('a');
  await eligibility(t,f);
});

test('Lost reply: do not say the sender still holds the world after the receiver accepted', {timeout:45000}, async t => {
  const f=await directPair(t,true);
  await f.drop();
  const reason=await f.withdraw().then(()=>'withdrawn', e=>e.message);
  assert.match(reason,/retry/i);
  assert.doesNotMatch(reason,/keeps the world|decline/i);
  await f.send();
  await eligibility(t, f);
});

test('direct failure before connecting can still be released explicitly and recovered',{timeout:45_000},async t=>{
  const f=await directPair(t,true);
  await f.stop('b');
  await assert.rejects(f.send(),/fenced/i);
  assert.equal(f.approvals,0);
  await f.reopen('a');
  await f.withdraw();
  assert.equal((await f.a.ledger().status()).state,'uncertain');
  await f.reopen('a');
  await recovery(f.a);
  await f.start('b');
  assert.equal((await f.a.ledger().status()).state,'owned');
  assert.equal(f.b.activeServer(),null);
  await f.a.createSnapshot();
  assert.equal(await read(f.a.activeServer().serverDir),'first delivery');
});

// Keep the response loss at the boundary *after* a decision, not merely a failed connect.
async function loseRefusal(f) {
  const pc = f.b, decide = pc.considerIncoming.bind(pc);
  let declines = 0;
  pc.considerIncoming = async (socket, ...args) => {
    const accepted = await decide(socket, ...args);
    assert.equal(accepted, false);
    declines++;
    socket.destroy();
    return accepted;
  };
  try { await assert.rejects(f.send(), /fenced/i); }
  finally { delete pc.considerIncoming; }
  assert.equal(declines, 1);
  assert.equal((await f.a.ledger().status()).state, 'offered');
  await assert.rejects(f.a.createSnapshot());
}

for (const lost of [1, 3]) {
  test(`direct: ${lost} lost decline(s) followed by a confirmed refusal survive restarts and release only the sender`, {timeout:45_000}, async t => {
    const f = await directPair(t, false);
    await mark(f.a.activeServer().serverDir, 'lake: 427 diamonds');
    for (let i = 0; i < lost; i++) {
      await loseRefusal(f);
      await f.stop('b');
      await f.reopen('a');
      await assert.rejects(f.withdraw(), /may already|retry/i);
      await f.start('b'); await f.listen();
    }
    await assert.rejects(f.send(), /declined.*restored/i);
    await f.reopen('a'); await f.reopen('b');
    const state = await f.a.ledger().status();
    assert.equal(state.state, 'owned');
    assert.equal(state.offer, undefined);
    assert.equal(f.b.activeServer(), null);
    assert.equal(f.approvals, lost + 1);
    await f.a.ledger().startHosting(); await f.a.ledger().stopHosting(state.snapshotId);
    await f.a.createSnapshot();
    const restore = path.join(f.root, 'check-decline');
    await materializeSnapshot(f.a.activeServer().storeDir, f.a.activeServer().snapshotId, restore);
    assert.equal(await read(restore), 'lake: 427 diamonds');
    assert.equal(await read(path.join(f.root, 'original')), 'first delivery');
  });
}

test('direct: a lost acceptance between refusals cannot be erased even by a later pinned negative acknowledgment', {timeout:45_000}, async t => {
  const f = await directPair(t, false);
  await loseRefusal(f);
  f.b.options.confirmIncomingHandoff = async () => true;
  const accepted = await f.drop();
  await mark(f.b.activeServer().serverDir, 'new receiver progress');
  await f.b.createSnapshot();
  await f.reopen('b'); await f.reopen('a'); await f.listen();
  // Simulate a receiver that can no longer consult its accepted history. Its earlier
  // refusal remains on disk, and two new negative replies still cannot cover the gap.
  f.b.considerIncoming = async () => false;
  try {
    for (let i = 0; i < 2; i++) {
      await assert.rejects(f.send(), /earlier transfer.*same PC.*back/i);
      assert.deepEqual((await f.a.ledger().status()).offer, accepted);
      await assert.rejects(f.a.createSnapshot());
    }
  } finally { delete f.b.considerIncoming; }
  await f.reopen('a'); await f.reopen('b'); await f.listen();
  assert.equal(await read(f.b.activeServer().serverDir), 'new receiver progress');
  await f.send(); // original receipt, not another activation
  assert.equal(await read(f.b.activeServer().serverDir), 'new receiver progress');
  await eligibility(t, f);
});

test('direct: an ambiguous final frame that never reached a decision cannot be counted as a decline', {timeout:45_000}, async t => {
  const f = await directPair(t, false);
  f.b.considerIncoming = async () => { throw new Error('interrupted before approval'); };
  try { await assert.rejects(f.send(), /fenced/i); } finally { delete f.b.considerIncoming; }
  await f.reopen('a'); await f.reopen('b'); await f.listen();
  await assert.rejects(f.send(), /earlier transfer/i);
  await f.reopen('a');
  await assert.rejects(f.a.createSnapshot());
  assert.equal((await f.a.ledger().status()).state, 'offered');
  assert.equal(f.b.activeServer(), null);
  f.b.options.confirmIncomingHandoff = async () => true;
  await f.send();
  await eligibility(t, f);
});

for (const damage of ['missing row', 'streaming reset', 'lost count']) {
  test(`direct: a ${damage} cannot erase durable completion history`, { timeout: 60_000 }, async t => {
    const f = await directPair(t, true);
    const offer = await f.drop();
    await mark(f.b.activeServer().serverDir, 'latest accepted progress');
    await f.b.createSnapshot();
    const ledger = f.a.ledger();
    await f.stop('a'); await f.stop('b');
    const db = new DatabaseSync(ledger.file);
    try {
      assert.equal(db.prepare('SELECT attempts FROM direct_completions').get().attempts, 1);
      if (damage === 'missing row') db.exec('DELETE FROM ownership WHERE id=1');
      else {
        const state = JSON.parse(db.prepare('SELECT data FROM ownership WHERE id=1').get().data);
        if (damage === 'streaming reset') state.checkoutPhase = 'streaming';
        state.checkoutCompletions = 0;
        db.prepare('UPDATE ownership SET data=? WHERE id=1').run(JSON.stringify(state));
      }
    } finally { db.close(); }
    await f.start('b');
    assert.equal(await read(f.b.activeServer().serverDir), 'latest accepted progress');
    assert.equal((await f.b.ledger().status()).state, 'owned');
    if (damage === 'missing row') await assert.rejects(ledger.initialize(offer.snapshotId), /history/);
    else if (damage === 'streaming reset') await assert.rejects(ledger.abandonUnansweredOffer(offer.id, offer.target), /history/);
    else await assert.rejects(ledger.markCheckoutAcceptancePossible(offer.id, offer.target), /history/);
    if (damage !== 'missing row') await assert.rejects(ledger.status(), /history/);
    await assert.rejects(ledger.statusOrNull(), /history/);
    await assert.rejects(ledger.startHosting(), /history/);
  });
}

test('direct: a lost reply during automatic copy repair must not say this PC still owns the world', { timeout: 60_000 }, async t => {
  const f = await directPair(t, true);
  const ledgerFor = f.a.ledger.bind(f.a);
  const { storeDir } = f.a.activeServer();
  let offered = 0;
  f.a.ledger = (...args) => {
    const ledger = ledgerFor(...args), prepare = ledger.prepareTransfer.bind(ledger);
    ledger.prepareTransfer = async (...input) => {
      const offer = await prepare(...input);
      if (++offered === 1) await fs.rm(path.join(storeDir, 'snapshots', `${offer.snapshotId}.json`));
      return offer;
    };
    return ledger;
  };
  const accept = f.b.considerIncoming.bind(f.b);
  f.b.considerIncoming = async (socket, ...args) => {
    const answer = await accept(socket, ...args);
    if (answer) socket.destroy();
    return answer;
  };
  const message = await f.send().then(() => 'unexpected success', e => e.message);
  assert.equal(offered, 2);
  await f.reopen('a'); await f.reopen('b');
  assert.equal((await f.a.ledger().status()).state, 'offered');
  assert.equal((await f.b.ledger().status()).state, 'owned');
  assert.equal(await read(f.b.activeServer().serverDir), 'first delivery');
  assert.match(message, /retry/i);
  assert.doesNotMatch(message, /still on this PC/i);
  await f.listen(); await f.send(); await eligibility(t, f);
});
