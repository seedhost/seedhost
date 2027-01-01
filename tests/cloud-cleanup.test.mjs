import { createServer } from 'node:http';
import { OwnershipLedger } from '../dist/src/core/ownership.js';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { S3CompatObjectStore } from '../dist/src/premium/storage.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { sandbox, tierFor, load_, stored, until } from './cloud-recovery-fixture.mjs';
import { CloudHome } from '../dist/src/cloud/cloud-home.js';
import { loadIdentity } from '../dist/src/core/identity-store.js';
import { GroupStorage } from '../dist/src/cloud/group-storage.js';

test('S04: a failed remote deletion stays recorded and accounted across restarts until the bytes are gone', async t => {
  const sand = await sandbox(t), one = await tierFor(t,sand);
  const a = await one.park('map A');
  const remove = sand.store.deleteObject.bind(sand.store);
  let failures = 0;
  sand.store.deleteObject = async key => { if (key === a.key) { failures++; throw Error('unreachable'); } return remove(key); };
  const b = await one.park('map B');
  await until(() => failures >= 2);
  assert.equal(one.tier.cloudBytes,10,'stored bytes that were not deleted must stay accounted');
  await one.tier.close();
  const two = await tierFor(t,sand);
  assert.equal(two.tier.cloudBytes,10);
  assert.equal(await load_(sand,two.tier,two.folder,b.id,'b'),'map B');
  await assert.rejects(two.tier.purge(),/unreachable/);
  assert.equal((await stored(sand.store,a.key)).toString(),'map A');
  // Lost acknowledgment: the delete lands, the reply does not.
  sand.store.deleteObject = async key => { await remove(key); if (key === a.key) throw Error('lost reply'); };
  const three = await tierFor(t,sand);
  await until(async () => await stored(sand.store,a.key) === null);
  sand.store.deleteObject = remove;
  await until(() => three.tier.cloudBytes === 5);
  await three.tier.purge();
  assert.equal(await stored(sand.store,b.key),null);
});

test('S04: content that returns while its deletion is pending is kept, not deleted later', async t => {
  const sand = await sandbox(t), one = await tierFor(t,sand,sand.root,10);
  const other = 'groups/other/objects/'+'e'.repeat(64); await sand.store.putObject(other,Buffer.from('neighbour'));
  const a = await one.park('map A 0123');
  const remove = sand.store.deleteObject.bind(sand.store);
  sand.store.deleteObject = async () => { throw Error('unreachable'); };
  await one.park('map B 0123');
  const again = await one.park('map A 0123');
  sand.store.deleteObject = remove;
  await until(() => one.tier.cloudBytes === 10);
  assert.equal((await stored(sand.store,a.key)).toString(),'map A 0123');
  assert.equal(await load_(sand,one.tier,one.folder,again.id,'again'),'map A 0123');
  assert.equal((await stored(sand.store,other)).toString(),'neighbour');
});

test('S04: a successful DELETE response without deletion is not a completed cleanup or purge', async t => {
  const sand = await sandbox(t), one = await tierFor(t,sand);
  const a = await one.park('map A');
  const remove = sand.store.deleteObject.bind(sand.store);
  sand.store.deleteObject = async key => { if (key !== a.key) await remove(key); };
  const b = await one.park('map B');
  await one.tier.close();
  const two = await tierFor(t,sand);
  assert.equal(two.tier.cloudBytes,10);
  assert.equal(await load_(sand,two.tier,two.folder,b.id,'restarted'),'map B');
  await assert.rejects(two.tier.purge(),/not removed|still in storage/);
  assert.equal((await stored(sand.store,a.key)).toString(),'map A');
  sand.store.deleteObject = remove;
  await two.tier.purge();
  assert.equal(await stored(sand.store,a.key),null);
  assert.equal(await stored(sand.store,b.key),null);
  assert.equal(two.tier.cloudBytes,0);
});

test('S04: missing local pending manifest cannot erase the record of an unconfirmed remote PUT', async t => {
  const sand = await sandbox(t), one = await tierFor(t,sand);
  const a = await one.park('map A');
  await one.tier.close();
  const file = path.join(one.dir,'cloud-storage.json');
  const pending = JSON.parse(await fs.readFile(file));
  pending.revisions = []; pending.uploaded = {}; pending.pending = [a.id];
  await fs.writeFile(file, JSON.stringify(pending));
  const manifest = `snapshots/${a.id}.json`;
  await fs.rm(path.join(one.folder,manifest));
  await fs.rm(path.join(one.dir,'cloud-manifests',`${a.id}.json`));
  const purge = () => new GroupStorage({dir:one.dir,prefix:'groups/fixture/',objectStore:sand.store,quota:()=>0}).purge();
  // The provider still has the manifest. It is authoritative only after verification.
  await purge(); await purge();
  assert.equal(await stored(sand.store,a.key),null);
  assert.equal(await stored(sand.store,`groups/fixture/${manifest}`),null);
});

test('S04: no readable pending manifest means incomplete purge, never assumed clean', async t => {
  const sand = await sandbox(t), one = await tierFor(t,sand);
  const a = await one.park('map A'); await one.tier.close();
  const file = path.join(one.dir,'cloud-storage.json');
  const pending = JSON.parse(await fs.readFile(file));
  pending.pending = ['b'.repeat(64)];
  await fs.writeFile(file,JSON.stringify(pending));
  await assert.rejects(one.tier.purge(),/manifest|incomplete/i);
  assert.equal((await stored(sand.store,a.key)).toString(),'map A');
});

test('S04: reject unrelated targets; stale cleanup entries never delete a live object', async t => {
  const sand = await sandbox(t), one = await tierFor(t,sand);
  const a = await one.park('map A'); await one.tier.close();
  const file = path.join(one.dir,'cloud-storage.json');
  const state = JSON.parse(await fs.readFile(file));
  state.removals = { [a.key.slice('groups/fixture/'.length)]: 5, [`snapshots/${a.id}.json`]: 0 };
  await fs.writeFile(file,JSON.stringify(state));
  const two = await tierFor(t,sand); await two.tier.flush(1000);
  assert.equal(await load_(sand,two.tier,two.folder,a.id,'kept'),'map A');
  assert.equal(two.tier.cloudBytes,5); await two.tier.close();
  state.removals = {'other-world/file':123}; await fs.writeFile(file,JSON.stringify(state));
  await assert.rejects(two.tier.purge(),/damaged|invalid/i);
  assert.ok(await stored(sand.store,a.key));
});

test('S04: a reader blocks purge; a deletion error after a successful write is safely repeatable', async t => {
  const sand = await sandbox(t), one = await tierFor(t,sand);
  const a = await one.park('map A');
  const release = await one.tier.hydrate(one.folder,a.id);
  try { await assert.rejects(one.tier.purge(),/use|reading/i); assert.ok(await stored(sand.store,a.key)); }
  finally { release(); }
  const remove = sand.store.deleteObject.bind(sand.store);
  sand.store.deleteObject = async key => { await remove(key); throw Error('ack lost'); };
  await one.tier.purge(); await one.tier.purge();
  assert.equal(await stored(sand.store,a.key),null);
  assert.equal(one.tier.cloudBytes,0);
});

test('S04: a new park after a crash can reuse an evicted file before old removal resumes', async t => {
  const sand = await sandbox(t), one = await tierFor(t,sand);
  const a = await one.park('map A');
  const remove = sand.store.deleteObject.bind(sand.store);
  sand.store.deleteObject = async key => { if (key === a.key) throw Error('offline'); return remove(key); };
  await one.park('map B'); await one.tier.close();
  // The ledger committed A again immediately before the service died. Its queue write didn't land.
  sand.store.deleteObject = remove;
  const options = { dir:one.dir, prefix:'groups/fixture/', objectStore:sand.store, quota:()=>5 };
  const next = new GroupStorage(options); sand.closers.push(next);
  await next.open(one.folder,{waitForCustody:true});
  await next.flush(1000);
  assert.equal((await stored(sand.store,a.key))?.toString(),'map A');
  await next.ensure(a.id); await next.flush(2000);
  assert.equal(await load_(sand,next,one.folder,a.id,'again'),'map A');
  assert.equal(next.cloudBytes,5);
});

test('S04: state cannot move a purge into a different group, even with shared content', async t => {
  const sand = await sandbox(t), one = await tierFor(t,sand);
  const a = await one.park('map A'); await one.tier.close();
  const other = a.key.replace('fixture','neighbour');
  await sand.store.putObject(other,Buffer.from('map A'));
  const wrong = new GroupStorage({dir:one.dir,prefix:'groups/neighbour/',objectStore:sand.store,quota:()=>0});
  await assert.rejects(wrong.purge(),/group|storage/i);
  assert.equal((await stored(sand.store,other)).toString(),'map A');
  assert.equal((await stored(sand.store,a.key)).toString(),'map A');
});

test('S04: purge checks manifest dependencies, not just completed upload flags', async t => {
  const sand = await sandbox(t), one = await tierFor(t,sand);
  const a = await one.park('map A'); await one.tier.close();
  const file = path.join(one.dir,'cloud-storage.json');
  const state = JSON.parse(await fs.readFile(file)); state.uploaded = {};
  await fs.writeFile(file,JSON.stringify(state));
  await one.tier.purge();
  assert.equal(await stored(sand.store,a.key),null);
});

// A released home has an independent move receipt. A timestamp alone must never start a purge.
async function writeReturnReceipt(dir, snapshot = null) {
  const device = 'a'.repeat(64);
  await fs.writeFile(path.join(dir, 'relay.json'), JSON.stringify({ version: 1,
    trusted: [{ name: 'Owner', fingerprint: device }], owner: device, history: snapshot ? [snapshot] : [],
    movedTo: { device, id: randomUUID(), done: true, at: 2 } }));
  if (snapshot) {
    const group = JSON.parse(await fs.readFile(path.join(dir, 'identity.json'))).fingerprint;
    await new OwnershipLedger(path.join(dir, 'ownership.sqlite'), group).initialize(snapshot);
  }
}

async function releasedHome(t) {
  const sand = await sandbox(t);
  const root = path.join(sand.root,'cloud');
  const vault = { encrypt:v=>Buffer.from(v), decrypt:v=>Buffer.from(v).toString() };
  const dir = path.join(root,'groups','first');
  const identity = await loadIdentity(dir,vault);
  const group = identity.fingerprint, prefix = `groups/${group}/`;
  const record = {group, label:'forest', owner:'tester', root:dir, since:1, releasedAt:2};
  const data = path.join(root,'cloud-groups.json');
  const write = groups => fs.writeFile(data,JSON.stringify({version:1,groups}));
  await write([record]);
  const storage = new GroupStorage({dir, prefix, objectStore:sand.store, quota:()=>5});
  sand.closers.push(storage);
  const store = path.join(dir,'store'), live = path.join(sand.home,'live');
  await storage.open(store); await fs.mkdir(live);
  await fs.writeFile(path.join(live,'level.dat'),'map A');
  const {createSnapshot} = await import('../dist/src/core/snapshots.js');
  const a = await createSnapshot(live,store,null);
  await storage.ensure(a.id); await storage.flush(2000); await storage.close();
  await writeReturnReceipt(dir, a.id);
  const key = `${prefix}objects/${a.files[0].hash}`;
  const log = [];
  const start = async () => {
    const manager = new CloudHome(root,{identity,vault,suffix:'invalid',releaseGraceMs:0,
      objectStore:sand.store,log:s=>log.push(s)});
    sand.closers.push(manager); await manager.open(); return manager;
  };
  return { ...sand, record, key, log, start, write, data, dir };
}

test('S04: operator restart retries a failed hand-back purge without blocking the service', async t => {
  const f = await releasedHome(t);
  const remove = f.store.deleteObject.bind(f.store);
  f.store.deleteObject = async k => { if(k === f.key) throw Error('provider offline'); return remove(k); };
  const first = await f.start();
  assert.equal((await first.groups()).length,0);
  assert.match(f.log.join(' '),/cleanup.*retry/i);
  assert.equal(JSON.parse(await fs.readFile(f.data)).groups.length,1);
  assert.equal((await stored(f.store,f.key)).toString(),'map A');
  await first.close(); f.store.deleteObject = remove;
  const second = await f.start();
  assert.equal(JSON.parse(await fs.readFile(f.data)).groups.length,0);
  assert.equal(await stored(f.store,f.key),null);
  await fs.mkdir(f.dir,{recursive:true});
  await fs.writeFile(path.join(f.dir,'reused'),'fresh');
  await second.purge(f.record);
  assert.equal(await fs.readFile(path.join(f.dir,'reused'),'utf8'),'fresh');
});

test('S04: mismatched group identity blocks stale scheduled purge', async t => {
  const f = await releasedHome(t);
  await f.write([{...f.record, group:'f'.repeat(64)}]);
  await f.start();
  assert.equal(JSON.parse(await fs.readFile(f.data)).groups.length,1);
  assert.match(f.log.join(' '),/cleanup.*retry/i);
  assert.equal((await stored(f.store,f.key)).toString(),'map A');
  await fs.stat(path.join(f.dir,'identity.json'));
});

test('S04: a pruned queue entry with no PUT cannot strand the current copy', async t => {
  const sand = await sandbox(t), one = await tierFor(t,sand);
  const a = await one.park('map A');
  const {createSnapshot} = await import('../dist/src/core/snapshots.js');
  const live = path.join(sand.home,'live');
  await fs.writeFile(path.join(live,'level.dat'),'map B');
  const b = await createSnapshot(live,one.folder,null);
  await fs.rm(path.join(one.folder,'snapshots',b.id+'.json'));
  await one.tier.ensure(b.id);
  await assert.rejects(one.tier.flush(125),/Timed out/);
  await one.tier.close();
  assert.ok(await stored(sand.store,a.key));
  const two = await tierFor(t,sand);
  await fs.writeFile(path.join(live,'level.dat'),'map C');
  const c = await createSnapshot(live,two.folder,null);
  await two.tier.ensure(c.id); await two.tier.flush(1500);
  assert.equal(await load_(sand,two.tier,two.folder,c.id,'latest'),'map C');
  assert.equal(two.tier.cloudBytes,5);
  await two.tier.purge();
  assert.equal(await stored(sand.store,a.key),null);
  assert.equal(await stored(sand.store,'groups/fixture/objects/'+c.files[0].hash),null);
});

test('S04: a verified PUT whose response was lost is never invisible to accounting or purge', async t => {
  const sand = await sandbox(t), one = await tierFor(t,sand);
  const put = sand.store.putFile.bind(sand.store);
  sand.store.putFile = async (...args) => { await put(...args); throw Error('lost reply'); };
  const {createSnapshot} = await import('../dist/src/core/snapshots.js');
  const live = path.join(sand.home,'live');
  await fs.writeFile(path.join(live,'level.dat'),'map B');
  const b = await createSnapshot(live,one.folder,null);
  await one.tier.ensure(b.id); await one.tier.flush(1200);
  assert.equal(one.tier.cloudBytes,5);
  await one.tier.close();
  const two = await tierFor(t,sand);
  assert.equal(two.tier.cloudBytes,5);
  await Promise.all([two.tier.purge(),two.tier.purge()]);
  assert.equal(await stored(sand.store,'groups/fixture/objects/'+b.files[0].hash),null);
});

for(const bad of [{label:''},{releasedAt:'1'},{objectsCleared:'yes'}]) {
  test(`S04: a damaged service record cannot silently drop or purge a group (${Object.keys(bad)[0]})`,async t=>{
    const f=await releasedHome(t);
    await f.write([{...f.record,...bad}]);
    const before=await fs.readFile(f.data);
    await assert.rejects(f.start(),/damaged|invalid|group/i);
    assert.deepEqual(await fs.readFile(f.data),before);
    assert.equal((await stored(f.store,f.key)).toString(),'map A');
    await fs.stat(path.join(f.dir,'identity.json'));
  });
}

test('S04: missing storage records cannot be silently replaced while a manifest mirror survives', async t => {
  const sand = await sandbox(t), one = await tierFor(t, sand);
  const a = await one.park('map A');
  await one.tier.close();
  await fs.rename(path.join(one.dir, 'cloud-storage.json'), path.join(sand.home, 'original'));
  await assert.rejects(tierFor(t, sand), /storage record.*missing/i);
  await assert.rejects(fs.stat(path.join(one.dir, 'cloud-storage.json')), {code: 'ENOENT'});
  assert.equal((await stored(sand.store, a.key)).toString(), 'map A');
});

test('S04: a never-populated tier has a verified inventory for hand-back and reuse', async t => {
  const sand = await sandbox(t);
  const root = path.join(sand.root, 'cloud'), dir = path.join(root, 'groups', 'clearwater');
  const vault = { encrypt: v => Buffer.from(v), decrypt: v => v.toString() };
  const identity = await loadIdentity(dir, vault);
  const group = identity.fingerprint, prefix = `groups/${group}/`;
  const options = { dir, prefix, objectStore: sand.store, quota: () => 100 };
  const tier = new GroupStorage(options);
  sand.closers.push(tier);
  await tier.open(path.join(dir, 'store'), { waitForCustody: true });
  await tier.ensure(null);
  await tier.close();
  const data = path.join(root, 'cloud-groups.json');
  await writeReturnReceipt(dir);
  const record = { group, label: 'clearwater', owner: 'tester', root: dir, since: 1, releasedAt: 2 };
  await fs.writeFile(data, JSON.stringify({version: 1, groups: [record]}));
  const log = [];
  const manager = new CloudHome(root, { identity, vault, suffix: 'invalid', releaseGraceMs: 0,
    objectStore: sand.store, log: s => log.push(s) });
  sand.closers.push(manager);
  await manager.open();
  assert.deepEqual(JSON.parse(await fs.readFile(data)).groups, [], log.join('; '));
  await assert.rejects(fs.stat(dir), {code: 'ENOENT'});
  await manager.close();
  const next = new GroupStorage(options);
  sand.closers.push(next);
  await next.open(path.join(dir, 'store'));
  const saved = JSON.parse(await fs.readFile(path.join(dir, 'cloud-storage.json')));
  assert.equal(saved.prefix, prefix);
  assert.deepEqual([saved.uploaded, saved.revisions, saved.pending, saved.removals], [{}, [], [], {}]);
});

for (const mode of ['unknown', 'populated', 'provider unavailable']) {
  test(`S04: do not replace unexplained inventory loss on resume: ${mode}`, async t => {
    const sand = await sandbox(t);
    const dir = path.join(sand.root, 'cloud/groups/uncertain');
    const prefix = `groups/${'c'.repeat(64)}/`;
    const key = prefix + 'objects/' + 'e'.repeat(64);
    await sand.store.putObject(key, Buffer.from('earlier saved bytes'));
    const objects = mode === 'unknown' ? {} : sand.store;
    if (mode === 'provider unavailable') objects.emptyGroupPrefix = async () => {throw Error('offline');};
    const tier = new GroupStorage({ dir, prefix, objectStore: objects, quota: () => 50 });
    sand.closers.push(tier);
    await fs.mkdir(dir, {recursive: true});
    await assert.rejects(tier.open(path.join(dir, 'store'), {waitForCustody: true, resume: true}), /missing|offline/i);
    await assert.rejects(tier.purge(), /storage record.*missing/i);
    await assert.rejects(fs.stat(path.join(dir, 'cloud-storage.json')), {code: 'ENOENT'});
    assert.equal((await stored(sand.store, key)).toString(), 'earlier saved bytes');
  });
}

test('R9: purge skips an obsolete, never-started queue head whose manifest history already pruned', async t => {
  const sand = await sandbox(t), one = await tierFor(t, sand, sand.root, 100);
  const a = await one.park('map A');
  await one.tier.close();
  const file = path.join(one.dir, 'cloud-storage.json');
  const state = JSON.parse(await fs.readFile(file, 'utf8'));
  const queued = { ...state, uploaded: {}, revisions: [], pending: ['f'.repeat(64), a.id], notStarted: true };
  const purge = () => new GroupStorage({ objectStore: sand.store, prefix: 'groups/fixture/', dir: one.dir, quota: () => 0 }).purge();
  queued.pending.unshift('e'.repeat(64));
  for (const unsafe of [{ ...queued, notStarted: undefined }, { ...queued, pending: ['e'.repeat(64), 'f'.repeat(64)] },
    { ...queued, pending: ['e'.repeat(64), 'f'.repeat(64), 'e'.repeat(64)] }, { ...queued, pending: [a.id, 'f'.repeat(64)] }]) {
    await fs.writeFile(file, JSON.stringify(unsafe));
    await assert.rejects(purge(), /ENOENT|missing|not found/i);
  }
  await fs.writeFile(file, JSON.stringify(queued));
  await purge();
  assert.equal(await stored(sand.store, a.key), null);
});

test('R9: a failed final cleanup checkpoint does not leave the blocked-space warning behind', async t => {
  const sand = await sandbox(t), one = await tierFor(t, sand);
  const a = await one.park('map A');
  const remove = sand.store.deleteObject.bind(sand.store);
  sand.store.deleteObject = async () => { throw Error('unreachable'); };
  await one.park('map B');
  const tier = one.tier, save = tier.save.bind(tier);
  tier.state.problem = "SeedHost Cloud is still clearing a previous copy. This world stays on the host's PC. Try again in a few minutes.";
  let failed = false;
  tier.save = async (...args) => {
    if (!failed && args[0] === 'progress' && !Object.keys(tier.state.removals).length) { failed = true; throw Error('disk full'); }
    return save(...args);
  };
  sand.store.deleteObject = remove;
  await until(() => failed);
  await until(() => tier.state.problem === null);
  assert.equal(await stored(sand.store, a.key), null);
});

test('R9: an S3 store proves an empty group prefix with a signed listing, and refuses every other answer', async t => {
  const sand = await sandbox(t);
  const group = 'a'.repeat(64), prefix = `groups/${group}/`, secret = 'fixture-secret';
  let reply = { status: 200, body: '<ListBucketResult><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>' };
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    res.writeHead(reply.status, { 'content-type': 'application/xml' }); res.end(reply.body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const store = new S3CompatObjectStore({ endpoint: `http://127.0.0.1:${server.address().port}`, bucket: 'worlds', region: 'auto', accessKeyId: 'fixture', secretAccessKey: secret });
  // A group that 1.3.4 hosted without a world: an empty manifest folder and no record.
  const dir = path.join(sand.root, 'cloud/groups/empty');
  await fs.mkdir(path.join(dir, 'cloud-manifests'), { recursive: true });
  const open = async () => {
    const tier = new GroupStorage({ dir, prefix, objectStore: store, quota: () => 5 });
    sand.closers.push(tier);
    await tier.open(path.join(dir, 'store'), { resume: true });
  };
  for (const unsafe of [
    { status: 200, body: `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${prefix}objects/x</Key></Contents></ListBucketResult>` },
    { status: 200, body: '<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>' },
    { status: 200, body: '<html>portal</html>' },
    { status: 403, body: '<Error/>' },
    { status: 404, body: '<Error/>' },
  ]) {
    reply = unsafe;
    await assert.rejects(open(), /storage record is missing|LIST failed|listing/i);
    await assert.rejects(fs.stat(path.join(dir, 'cloud-storage.json')), { code: 'ENOENT' });
  }
  reply = { status: 200, body: '<ListBucketResult><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>' };
  await open();
  assert.ok(await fs.stat(path.join(dir, 'cloud-storage.json')));

  // Check the signature the way S3 does, independently of the client.
  const { url, headers } = seen.at(-1);
  const [pathname, query] = url.split('?');
  assert.equal(pathname, '/worlds');
  assert.equal(query, `list-type=2&max-keys=1&prefix=${encodeURIComponent(prefix)}`);
  const signed = /SignedHeaders=([^,]+), Signature=([a-f0-9]+)/.exec(headers.authorization);
  const hash = value => createHash('sha256').update(value).digest('hex');
  const mac = (key, value) => createHmac('sha256', key).update(value).digest();
  const canonical = ['GET', pathname, query, signed[1].split(';').map(name => `${name}:${headers[name]}\n`).join(''), signed[1], headers['x-amz-content-sha256']].join('\n');
  const date = headers['x-amz-date'].slice(0, 8);
  const key = mac(mac(mac(mac(`AWS4${secret}`, date), 'auto'), 's3'), 'aws4_request');
  assert.equal(signed[2], mac(key, ['AWS4-HMAC-SHA256', headers['x-amz-date'], `${date}/auto/s3/aws4_request`, hash(canonical)].join('\n')).toString('hex'));
});

test('Automatic or manual cleanup needs the verified hand-back, not just a timestamp and identity file', async t => {
  const f = await releasedHome(t);
  await fs.unlink(path.join(f.dir, 'relay.json'));
  await f.start();
  assert.equal((await stored(f.store, f.key)).toString(), 'map A');
  assert.equal(JSON.parse(await fs.readFile(f.data)).groups.length, 1);
  assert.match(f.log.join(' '), /cleanup.*retry/i);
});
