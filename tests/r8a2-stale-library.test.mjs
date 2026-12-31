import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { materializeSnapshot } from '../dist/src/core/snapshots.js';

const guest = 'world/playerdata/summit.dat';
const read = dir => fs.readFile(path.join(dir,guest),'utf8');
const write = async (dir,mark) => { await fs.mkdir(path.dirname(path.join(dir,guest)),{recursive:true}); await fs.writeFile(path.join(dir,guest),mark); };
const save = pc => path.join(pc.root,'state.json');
const fallback = pc => path.join(pc.root,'state.last-good.json');
const idle = async pc => { for(let n=0;n<800;n++){ if(!pc.busy && !pc.installs.size && !pc.handbackRun) return; await pause(10);} throw Error('not idle'); };

async function pair(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR,'r8a2-stale-'));
  const [a,b,hub] = await Promise.all([createIdentity(),createIdentity(),createIdentity()]);
  const relay = new RelayNode(path.join(root,'coordinator'),hub,{log(){}});
  const group=hub.fingerprint;
  const make = who => new SeedHostApplication(path.join(root,who),who==='a'?a:b,{groupHandbackCheckMs:0,groupDisbandCheckMs:0});
  const f={root,relay,group,a:make('a'),b:make('b')};
  f.reopen = async (who,afterClose=async()=>{}) => { await idle(f[who]); await f[who].close(); await afterClose(f[who]); f[who]=make(who); await f[who].open(); await idle(f[who]); return f[who]; };
  t.after(async()=>{ try { for (const pc of [f.a,f.b]) { await idle(pc); await pc.close(); } } finally { await f.relay.settled(); await f.relay.close(); await fs.rm(root,{recursive:true,force:true,maxRetries:5}); } });
  await relay.open(); await relay.listen({host:'127.0.0.1',port:0});
  await relay.trust('Aria',a.fingerprint); await relay.setOwner(a.fingerprint);
  await f.a.open(); await f.b.open();
  const source = path.join(root,'input','Ridgeline');
  await write(source,'summit A');
  await fs.writeFile(path.join(source,'server.properties'),'server-port=0\n');
  await fs.writeFile(path.join(source,'world/level.dat'),'summit world');
  await f.a.importExisting(source,true);
  await f.a.addPeer({name:'Cabin',fingerprint:group,...relay.endpoint});
  await f.a.saveRelay({fingerprint:group,parkOnStop:false});
  await f.b.joinHostingGroup({code:(await f.a.createInvite()).code,name:'Bea'});
  f.park = async pc=>{try{await pc.parkAtRelay();}finally{await f.relay.settled();}};
  f.claim = async pc=>{try{await pc.claimFromRelay();}finally{await f.relay.settled();}};
  return f;
}


// R8 review of the R7 reconcile of a library that names an older folder than the ledger's accepted claim.
// The R7 build flagged the row installPending but installServerCopy could never finish it: every action on the
// only world (Backups, Rename, Park, Claim, Clean up, Delete) then failed with "Restore the latest library...",
// a step the app does not offer. The ledger plus the verified store already prove the newest revision.
async function staleLibrary(t, afterSnapshot = async () => {}) {
  const f = await pair(t);
  const {a,b,root}=f;
  await f.park(a); await f.claim(b);
  await write(b.activeServer().serverDir,'summit B');
  await f.park(b);
  const original = fs.rename;
  // Every library save misses its recovery copy, so the only readable copy predates the claim.
  fs.rename = async (from,to,...opts) => { if(to===fallback(a)) throw Object.assign(Error('backup volume interrupted'),{code:'EIO'}); return original(from,to,...opts); };
  syncBuiltinESMExports();
  let claimedDir, ledger;
  try {
    await f.claim(a); claimedDir = a.activeServer().serverDir;
    await write(claimedDir,'summit C');
    await a.createSnapshot();
    ledger = await a.ledger().status();
    await afterSnapshot(claimedDir);
  } finally { fs.rename=original; syncBuiltinESMExports(); }
  const readable = JSON.parse(await fs.readFile(fallback(a),'utf8')).servers[0];
  assert.notEqual(readable.snapshotId,ledger.snapshotId,'fixture: the only readable library names an older revision');
  assert.notEqual(readable.serverDir,claimedDir,'fixture: and an older folder');
  const pc = await f.reopen('a',old=>fs.rename(save(old),path.join(root,'primary-aside')));
  assert.equal(pc.openedFromCopy,true);
  return {f,pc,claimedDir,ledger,readable};
}

test('a library naming an older folder than the accepted claim finishes itself into a fresh folder', {timeout:60_000}, async t => {
  const {f,pc,claimedDir,ledger,readable} = await staleLibrary(t);
  const row = pc.activeServer();
  assert.ok(!row.installPending,'the world is still stuck "installing": '+JSON.stringify(row.installPending));
  assert.equal(row.snapshotId,ledger.snapshotId);
  assert.equal(await read(row.serverDir),'summit C');
  assert.equal(await read(claimedDir),'summit C','the folder the claim made is kept');
  assert.notEqual(row.serverDir,claimedDir);
  assert.notEqual(row.serverDir,readable.serverDir);
  assert.equal((await pc.ledger().status()).state,'owned');
  // Ordinary actions work again and survive another open.
  await pc.createSnapshot();
  const again = await f.reopen('a');
  assert.ok(!again.activeServer().installPending);
  assert.equal(await read(again.activeServer().serverDir),'summit C');
  await f.park(again);
  await f.claim(f.b);
  assert.equal(await read(f.b.activeServer().serverDir),'summit C');
});

test('negative control: without the newest revision in the store nothing is advanced or deleted', {timeout:60_000}, async t => {
  const f = await pair(t);
  const {a,b,root}=f;
  await f.park(a); await f.claim(b);
  await write(b.activeServer().serverDir,'summit B');
  await f.park(b);
  const original = fs.rename;
  fs.rename = async (from,to,...opts) => { if(to===fallback(a)) throw Object.assign(Error('backup volume interrupted'),{code:'EIO'}); return original(from,to,...opts); };
  syncBuiltinESMExports();
  let claimedDir, ledger;
  try { await f.claim(a); claimedDir=a.activeServer().serverDir; await write(claimedDir,'summit C'); await a.createSnapshot(); ledger=await a.ledger().status(); }
  finally { fs.rename=original; syncBuiltinESMExports(); }
  const store = a.activeServer().storeDir;
  const pc = await f.reopen('a',async old=>{
    await fs.rename(save(old),path.join(root,'primary-aside'));
    await fs.rm(path.join(store,'snapshots',`${ledger.snapshotId}.json`),{force:true});
  });
  const row = pc.activeServer();
  assert.equal(row.installPending,true,'an unproven newest revision stays held');
  assert.notEqual(row.snapshotId,ledger.snapshotId);
  assert.equal(await read(claimedDir),'summit C');
  await assert.rejects(pc.finishPendingInstall(),/older folder|missing|damaged|unavailable/i);
  assert.equal(pc.activeServer().installPending,true);
  assert.equal(await read(claimedDir),'summit C');
});

test('edits made in the claimed folder after its last backup survive the heal and Clean up', {timeout:60_000}, async t => {
  const {pc,claimedDir} = await staleLibrary(t, dir => fs.writeFile(path.join(dir,'world/independent-edit.dat'),'after the backup'));
  assert.ok(!pc.activeServer().installPending);
  assert.notEqual(pc.activeServer().serverDir,claimedDir);
  const cleaned = await pc.cleanUp().catch(error => error);
  t.diagnostic(JSON.stringify({cleanup:cleaned?.message ?? 'completed'}));
  assert.equal(await fs.readFile(path.join(claimedDir,'world/independent-edit.dat'),'utf8'),'after the backup','Clean up deleted the folder the claim made');
  assert.equal(await read(pc.activeServer().serverDir),'summit C');
});

test('control: a row that is at the claim (crash before the library save) keeps its own live folder', {timeout:60_000}, async t => {
  const f = await pair(t);
  const {a,b,root}=f;
  await f.park(a); await f.claim(b);
  await write(b.activeServer().serverDir,'summit B');
  await f.park(b);
  await f.claim(a);
  const live = a.activeServer().serverDir, atClaim = a.activeServer().snapshotId;
  const original = fs.rename;
  fs.rename = async (from,to,...opts) => { if(to===fallback(a)) throw Object.assign(Error('backup volume interrupted'),{code:'EIO'}); return original(from,to,...opts); };
  syncBuiltinESMExports();
  let ledger;
  try { await write(live,'summit C'); await a.createSnapshot(); ledger = await a.ledger().status(); }
  finally { fs.rename=original; syncBuiltinESMExports(); }
  assert.notEqual(ledger.snapshotId,atClaim);
  const pc = await f.reopen('a',old=>fs.rename(save(old),path.join(root,'primary-aside')));
  assert.equal(pc.openedFromCopy,true);
  const row = pc.activeServer();
  assert.equal(row.serverDir,live,'the live folder is never swapped for a copy');
  assert.ok(!row.installPending);
  assert.equal(await read(row.serverDir),'summit C');
});

test('Recovered library preserves both earlier locations through Free up space', {timeout:60000}, async t => {
  const {pc,readable,claimedDir} = await staleLibrary(t, dir => fs.writeFile(path.join(dir,'world/independent-edit.dat'), 'after the backup'));
  const review = await pc.scanStorage({scope:'app'});
  await pc.freeUpSpace({scope:'app', categories:['old-server-copies'], review:review.review});
  assert.equal(await read(readable.serverDir).catch(error=>error.code), 'summit A');
  assert.equal(await fs.readFile(path.join(claimedDir,'world/independent-edit.dat'),'utf8'), 'after the backup');
  assert.equal(await read(pc.activeServer().serverDir), 'summit C');
});
