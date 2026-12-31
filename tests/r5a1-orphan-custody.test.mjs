import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { OwnershipLedger } from '../dist/src/core/ownership.js';

const v1='1'.repeat(64), v2='2'.repeat(64);
async function setup(t) {
  const root=await fs.mkdtemp(path.join(tmpdir(),'ownership-history-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5}));
  const source='a'.repeat(64),target='b'.repeat(64),final='c'.repeat(64);
  const ledger=id=>new OwnershipLedger(path.join(root,id[0]+'.sqlite'),id);
  const a=ledger(source),b=ledger(target),c=ledger(final);
  const mutate=sql=>{
    const db=new DatabaseSync(path.join(root,'b.sqlite'));
    try{db.exec(sql);}finally{db.close();}
  };
  await a.initialize(v1);
  const first=await a.prepareTransfer(target,v1);
  await b.acceptTransfer(first,source,v1);await a.confirmTransfer(first.id,target);
  await b.updateSnapshot(v2);
  const second=await b.prepareTransfer(final,v2);
  await c.acceptTransfer(second,target,v2);await b.confirmTransfer(second.id,final);
  return {a,b,c,source,target,final,first,second,ledger,mutate};
}

for(const remnant of ['both receipts','pre-detail receipt','details only']) {
  test(`a lost ownership row with ${remnant} is not an unused activation journal`,async t=>{
    const {target,first,ledger,mutate}=await setup(t);
    mutate('DELETE FROM ownership;');
    if(remnant==='pre-detail receipt')mutate('DROP TABLE accepted_offer_details;');
    if(remnant==='details only')mutate('DELETE FROM accepted_offers;');
    const opened=ledger(target);
    assert.equal(await opened.acceptedOfferDetails(first.id),null,'no ownership means no verifiable replay');
    await assert.rejects(opened.statusOrNull(),/missing|damaged|history|receipt/i);
    await assert.rejects(opened.startHosting());
  });
}

for(const action of ['initialize','older replay','unrelated later world']) {
  test(`orphan receipts must block ${action}, even after restart`,async t=>{
    const {target,first,ledger,mutate,c}=await setup(t);
    mutate('DELETE FROM ownership;');
    const opened=ledger(target);
    const offer=action==='unrelated later world'?{...first,id:randomUUID(),lineage:randomUUID(),generation:12}:first;
    const outcome=await (action==='initialize'?opened.initialize(v1):opened.acceptTransfer(offer,offer.source,offer.snapshotId)).catch(e=>e);
    const before=await c.status();
    const writers=await Promise.allSettled([opened.startHosting(),c.startHosting()]);
    t.diagnostic(`after ${action}: previous writer=${writers[0].status}; current writer=${writers[1].status}`);
    assert.equal(writers[0].status,'rejected');assert.equal(writers[1].status,'fulfilled');
    assert.ok(outcome instanceof Error);
    assert.equal(before.generation,2);assert.equal(before.snapshotId,v2);
    assert.equal(await opened.hasAccepted(first.id),true);
  });
}

test('a returning host cannot commit a new generation under an old receipt id',async t=>{
  const {b,c,target,first,final}=await setup(t);
  const clean=await c.prepareTransfer(target,v2);
  const before=await b.status();
  await assert.rejects(b.acceptTransfer({...clean,id:first.id},final,v2),/stale|receipt|accepted|conflict/i);
  assert.deepEqual(await b.status(),before);
  assert.deepEqual((await b.acceptedOfferDetails(first.id)).offer,first);
  await b.acceptTransfer(clean,final,v2);
  await c.confirmTransfer(clean.id,target);
  assert.deepEqual((await b.acceptedOfferDetails(clean.id)).offer,clean);
  assert.equal((await b.status()).generation,3);
});

test('a genuinely empty pre-acceptance file still recovers with the original offer',async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'ownership-empty-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5}));
  const file=path.join(root,'fresh.sqlite');
  const a=new OwnershipLedger(path.join(root,'a.sqlite'),'a'), b=new OwnershipLedger(file,'b');
  await a.initialize(v1);
  const offer=await a.prepareTransfer('b',v1);
  assert.equal(await b.statusOrNull(),undefined);
  await assert.rejects(b.startHosting()); // creates empty tables but commits no authority
  assert.equal(await b.statusOrNull(),undefined);
  await b.acceptTransfer(offer,'a',v1);await a.confirmTransfer(offer.id,'b');
  assert.equal((await b.status()).acceptedOfferId,offer.id);
  await assert.rejects(a.startHosting());
});
