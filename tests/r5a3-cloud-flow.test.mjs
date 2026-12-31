import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { createSnapshot } from '../dist/src/core/snapshots.js';
import { uploadServerSnapshotToCloud, downloadCloudSnapshotToFolder } from '../dist/src/core/cloud-sync.js';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const timeout = { timeout: 30000 };
function pause() {
  const arrived = Promise.withResolvers(), go = Promise.withResolvers();
  return { wait: async () => { arrived.resolve(); await go.promise; }, started: arrived.promise, release: go.resolve };
}

// No external service, credentials or billing. This small HTTP stand-in persists ordinary
// synthetic backup bytes across reconnects. Its identity labels are local fixture names.
async function setup(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r5-cloud-'));
  const storeDir = path.join(root, 'store'), source = path.join(root, 'source');
  const state = { owner: 'alder', records: [], received: 0, beforeReply: null, directory: null, receipt: 'ok', download: 'ok' };
  const service = createServer(async (req, res) => {
    const reply = data => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)); };
    // Keep the request's original fixture label separate from later local UI changes.
    const owner = req.url === '/v1/auth/session' ? state.owner : req.headers.authorization === 'Bearer fixture-birch' ? 'birch' : 'alder';
    const chunks = [];
    for await (const b of req) chunks.push(b);
    if (req.url === '/v1/auth/session') return reply({ token: 'fixture-'+owner, subscription: { username: owner } });
    if (req.url === '/v1/subscription') {
      await state.beforeStatus?.();
      if (state.status === 'cut') return res.end('{');
      if (state.status === 'offline') { res.statusCode = 503; return reply({error:'fixture unavailable'}); }
      return reply({ username:state.status === 'wrong name' ? 'birch' : owner, entitlements:{active:false}, status:'none' });
    }
    if (req.url === '/v1/cloud-sync/snapshots' && req.method === 'POST') {
      const headers = req.headers, bytes = Buffer.concat(chunks);
      state.received++;
      const row = { id: state.received.toString(16).padStart(32,'0'), username: owner,
        serverId: headers['x-seedhost-server-id'], serverName: decodeURIComponent(headers['x-seedhost-server-name']),
        snapshotId: headers['x-seedhost-snapshot-id'], game: headers['x-seedhost-game'], encrypted: true,
        sizeBytes: bytes.length, sha256: digest(bytes), note: null, createdAt: Date.now() };
      if (state.receipt === 'offline') { res.destroy(); return; }
      state.records.push({ row, bytes });
      if (state.receipt === 'lost after save') { res.destroy(); return; }
      await state.beforeReply?.();
      res.statusCode = 201;
      if (state.receipt === 'cut') return res.end('{');
      const snapshot = { ...row };
      if (state.receipt === 'wrong revision') snapshot.snapshotId = 'b'.repeat(64);
      if (state.receipt === 'wrong world') snapshot.serverId = 'b'.repeat(32);
      if (state.receipt === 'size') snapshot.sizeBytes++;
      if (state.receipt === 'wrong digest') snapshot.sha256 = 'd'.repeat(64);
      return reply({ snapshot, usedBytes: bytes.length, quotaBytes: 1000000 });
    }
    const rows = state.records.filter(({ row }) => row.username === owner);
    if (req.url === '/v1/cloud-sync/snapshots') {
      await state.beforeList?.();
      if (state.list === 'cut') return res.end('{');
      const snapshots = rows.map(r => r.row);
      if (state.list === 'mixed') snapshots.push({ ...snapshots[0], id: 'd'.repeat(32), username: 'birch' });
      return reply({ snapshots, entitled: true, quotaBytes: 1000000, usedBytes: 0 });
    }
    if (req.method === 'DELETE') {
      const row = rows.find(r => req.url === `/v1/cloud-sync/snapshots/${r.row.id}`);
      if (!row) { res.statusCode = 404; return reply({ error: 'Not present' }); }
      if (state.deletion !== 'refused') state.records.splice(state.records.indexOf(row),1);
      await state.beforeDelete?.();
      if (state.deletion === 'cut') return res.end('{');
      return reply({ deleted: state.deletion !== 'refused', usedBytes: 0 });
    }
    const saved = rows.find(({ row }) => req.url === `/v1/cloud-sync/snapshots/${row.id}/download`);
    if (!saved) { res.statusCode = 404; return reply({ error: 'Not present' }); }
    const { row, bytes } = saved;
    res.writeHead(200, { 'x-seedhost-encrypted': '1', 'x-seedhost-game': row.game,
      'x-seedhost-sha256': row.sha256, 'content-length': bytes.length });
    res.write(bytes.subarray(0, 8));
    await state.duringDownload?.();
    if (state.download === 'cut') res.destroy(); else res.end(bytes.subarray(8));
  });
  await new Promise(resolve => service.listen(0,'127.0.0.1', resolve));
  t.after(async () => {
    service.closeAllConnections(); await new Promise(resolve => service.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const baseUrl = `http://127.0.0.1:${service.address().port}`;
  const open = () => new PremiumClient(path.join(root, 'profile'), { baseUrl, directoryUser: async () => {
    const owner = state.owner; await state.directory?.(); return owner;
  } });
  const client = open();
  const enter = async name => {
    state.owner = name;
    await client.beginDirectoryLogin(name);
    await client.signInWithTicket('fixture', name);
  };
  await enter(state.owner);
  await fs.mkdir(source);
  const marker = 'alder:first revision';
  await fs.writeFile(path.join(source, 'marker.dat'), marker);
  const { id: snapshotId } = await createSnapshot(source, storeDir);
  const options = { client, storeDir, snapshotId, serverId: 'a'.repeat(32), serverName: 'Quiet Wood', game: 'minecraft' };
  const upload = (account, instance = client) => uploadServerSnapshotToCloud({ ...options, client: instance, account });
  const verify = async (snapshot, dest = 'readback') => {
    const reopened = open();
    const list = await reopened.listCloudSnapshots();
    assert.equal(list.snapshots.find(s => s.id === snapshot.id)?.snapshotId, snapshotId);
    const destinationDir = path.join(root, dest);
    const restored = await downloadCloudSnapshotToFolder({ client: reopened, cloudSnapshotId: snapshot.id, destinationDir });
    assert.equal(restored.fileCount, 1);
    assert.equal(await fs.readFile(path.join(destinationDir, 'marker.dat'),'utf8'), marker);
  };
  return { state, root, client, open, enter, upload, verify };
}

for (const mode of ['during reply', 'ABA during reply', 'before send', 'ABA during packing', 'omit account', 'renewal', 'unchanged']) {
  test(`Cloud Sync upload across ${mode}`, timeout, async t => {
    const { state, client, open, enter, upload, verify } = await setup(t);
    const gate = pause();
    const account = await client.getSessionInfo();
    const accepted = ['during reply','ABA during reply','renewal','unchanged'].includes(mode);
    if (accepted) state.beforeReply = gate.wait;
    if (mode === 'before send') {
      let visits = 0;
      state.directory = async () => { if (++visits === 2) await gate.wait(); };
    }
    if (mode === 'ABA during packing' || mode === 'omit account') {
      const get = client.getOrCreateSyncKey.bind(client);
      t.mock.method(client, 'getOrCreateSyncKey', async (...args) => {
        const value = await get(...args); await gate.wait(); return value;
      }, { times: 1 });
    }
    const pending = upload(mode === 'omit account' ? undefined : account).catch(error => error);
    await gate.started;
    try {
      if (mode === 'renewal') await client.signInWithTicket('fixture','alder');
      else if (mode !== 'unchanged') {
        await enter('birch');
        if (mode.startsWith('ABA')) await enter('alder');
      }
    } finally { gate.release(); }
    const outcome = await pending;
    state.directory = null; state.beforeReply = null;
    const reopened = open();
    t.diagnostic(`${mode}: owner=${(await reopened.getSessionInfo()).username}, posts=${state.received}, rows=${state.records.map(s=>s.row.username)}, result=${outcome.message ?? 'success'}`);
    assert.equal((await reopened.getSessionInfo()).username, state.owner);
    assert.equal(state.received, Number(accepted));
    assert.equal(state.records.some(s => s.row.username === 'birch'), false);
    if (mode === 'renewal' || mode === 'unchanged') assert.equal(outcome.snapshot.id, state.records[0].row.id);
    else {
      assert.ok(outcome instanceof Error);
      assert.match(outcome.message, /account|changed/i);
      if (accepted) assert.match(outcome.message, /check|already|may/i);
    }
    if (state.owner === 'birch') {
      assert.deepEqual((await reopened.listCloudSnapshots()).snapshots, []);
      await enter('alder');
    }
    const snapshot = accepted ? state.records[0].row : (await upload(await client.getSessionInfo())).snapshot;
    await verify(snapshot);
  });
}

for (const mode of ['cut','wrong revision','wrong world','size','wrong digest','offline','lost after save','ok']) {
  test(`Cloud Sync uploaded receipt: ${mode}`, timeout, async t => {
    const { state, open, upload, verify } = await setup(t);
    state.receipt = mode;
    const outcome = await upload().catch(error => error);
    const reopened = open(), listed = (await reopened.listCloudSnapshots()).snapshots;
    t.diagnostic(`${mode}: result=${outcome.message ?? 'success'}, saved=${listed.length}, calls=${state.received}`);
    assert.equal(state.received, 1);
    if (mode === 'ok') assert.equal(outcome.snapshot.id, listed[0].id);
    else assert.ok(outcome instanceof Error, 'a failed or uncertain receipt must not produce success');
    if (mode === 'lost after save') assert.match(outcome.message,/check.*backup/i);
    if (mode === 'offline') {
      assert.equal(listed.length, 0); state.receipt = 'ok';
      await verify((await upload(await reopened.getSessionInfo(), reopened)).snapshot);
    } else {
      assert.equal(listed.length, 1);
      await verify(listed[0]); // A lost confirmation does not mean a lost backup. Never blindly resubmit.
    }
  });
}

// A transient profile-volume failure on startup is not a fresh profile. Reconnect
// without looking at the saved payload, then verify the world itself on a second reopen.
for (const fault of ['stat','readFile','short read','normal']) {
  test(`restarting Premium with a temporary ${fault} fault keeps the original backup restorable`, timeout, async t => {
    const { root, client, upload, open, verify } = await setup(t);
    await client.setAutoSyncOnStop(true);
    const saved = (await upload(await client.getSessionInfo())).snapshot;
    const reopen = open();
    const original = fs.open;
    let fired = false;
    fs.open = async (file, ...rest) => {
      const handle = await original(file, ...rest);
      if (!fired && fault !== 'normal' && file === path.join(root, 'profile', 'premium-session.json')) {
        if (fault === 'short read') handle.readFile = async () => { fired = true; return Buffer.alloc(0); };
        else handle[fault] = async () => { fired = true; throw Object.assign(Error('fixture disk temporarily busy'), { code: 'EIO' }); };
      }
      return handle;
    };
    syncBuiltinESMExports();
    let first;
    try { first = await reopen.getSessionInfo().catch(error => error); }
    finally { fs.open = original; syncBuiltinESMExports(); }
    assert.equal(fired, fault !== 'normal');
    // Retry Premium (ordinary same-owner reconnect), then close and reopen once more.
    await reopen.signInWithTicket('fixture','alder');
    const info = await open().getSessionInfo();
    const result = await verify(saved).then(() => 'original bytes', error => error.message);
    t.diagnostic(`${fault}: first=${first.message ?? first.signedIn}, auto=${info.autoSyncOnStop}, restored=${result}`);
    assert.equal(result, 'original bytes');
    assert.equal(info.autoSyncOnStop, true);
    if (fired) assert.ok(first instanceof Error, 'an unreadable profile must not be cached as an empty profile');
  });
}

for (const operation of ['upload','list','download','delete']) {
  for (const mode of ['directory change','switch','stable']) {
    test(`delayed ${operation} response across ${mode}`, timeout, async t => {
      const { state, root, client, open, enter, upload, verify } = await setup(t);
      const saved = (await upload()).snapshot;
      const gate = pause();
      const destinationDir = path.join(root, 'returned');
      const hook = { upload:'beforeReply', list:'beforeList', download:'duringDownload', delete:'beforeDelete' }[operation];
      state[hook] = gate.wait;
      const pending = (operation === 'upload' ? upload(await client.getSessionInfo()) :
        operation === 'delete' ? client.deleteCloudSnapshot(saved.id) :
        operation === 'list' ? client.listCloudSnapshots() :
        downloadCloudSnapshotToFolder({ client, destinationDir, cloudSnapshotId: saved.id })).catch(error => error);
      await gate.started;
      try {
        if (mode === 'switch') await enter('birch');
        if (mode === 'directory change') state.owner = 'birch'; // local identity changed before Premium was notified
      } finally { state[hook] = null; gate.release(); }
      const result = await pending;
      const next = await open().getSessionInfo();
      const files = await fs.readdir(destinationDir).catch(() => []);
      t.diagnostic(`${operation}/${mode}: result=${result.message ?? 'success'}, next=${next.username}, returned=${files.length}`);
      if (mode === 'stable') assert.ok(!(result instanceof Error), result.message);
      else {
        assert.equal(next.username, mode === 'switch' ? 'birch' : null);
        assert.ok(result instanceof Error, 'the prior result cannot be presented as the current account');
        assert.deepEqual(files, []);
        await enter('alder');
      }
      const listed = await open().listCloudSnapshots();
      assert.equal(listed.snapshots.length, operation === 'delete' ? 0 : operation === 'upload' ? 2 : 1);
      if (operation !== 'delete') await verify(saved);
    });
  }
}
for (const [action, fault] of [['list','cut'],['list','mixed'],['deletion','cut'],['deletion','refused'],['download','cut']]) {
  test(`Cloud Sync ${action} receipt: ${fault}`, timeout, async t => {
    const { state, root, client, open, upload, verify } = await setup(t);
    const saved = (await upload()).snapshot;
    state[action] = fault;
    const result = await (action === 'list' ? client.listCloudSnapshots() : action === 'deletion' ?
      client.deleteCloudSnapshot(saved.id) : downloadCloudSnapshotToFolder({ client, cloudSnapshotId: saved.id,
        destinationDir: path.join(root, 'readback') })).catch(error => error);
    state[action] = 'ok';
    const rows = (await open().listCloudSnapshots()).snapshots;
    t.diagnostic(`${action}/${fault}: result=${result.message ?? 'success'}, saved=${rows.length}`);
    assert.ok(result instanceof Error, 'unconfirmed actions must not reset the list or claim deletion');
    if (action === 'deletion' && fault === 'cut') assert.deepEqual(rows, []);
    else await verify(saved);
  });
}

for (const mode of ['directory change','stable']) {
  test(`raw Cloud download receipt after ${mode}`, timeout, async t => {
    const { state, root, client, enter, upload, verify } = await setup(t);
    const saved = (await upload()).snapshot;
    state.duringDownload = async () => { if (mode === 'directory change') state.owner = 'birch'; };
    const result = await client.downloadCloudSnapshot(saved.id, path.join(root, 'staging')).catch(error => error);
    t.diagnostic(`${mode}: received=${result.message ?? 'success'}`);
    if (mode === 'stable') assert.equal(result.sha256, saved.sha256);
    else { assert.ok(result instanceof Error); await enter('alder'); }
    state.duringDownload = null;
    await verify(saved);
  });
}

for (const fault of ['short staging copy', 'same size damage', 'other valid world', 'ordinary']) {
  test(`the final local archive must survive readback before Cloud Sync: ${fault}`, timeout, async t => {
    const { client, state, upload, verify, root } = await setup(t);
    const prior = (await upload()).snapshot;
    if (fault === 'other valid world') {
      const source = path.join(root, 'other'), storeDir = path.join(root, 'other-store');
      await fs.mkdir(source); await fs.writeFile(path.join(source, 'marker.dat'), 'birch:different map');
      const { id: snapshotId } = await createSnapshot(source, storeDir);
      await uploadServerSnapshotToCloud({ client, storeDir, snapshotId, serverId: 'b'.repeat(32), serverName: 'Bay', game: 'minecraft' });
    }
    const count = state.received;
    const open = fs.open;
    let fired = false;
    fs.open = async (name, ...args) => {
      const handle = await open(name, ...args);
      if (path.basename(name) === 'world.shsync' && args[0] === 'wx') {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          if (fired) return;
          fired = true;
          const bytes = await fs.readFile(name);
          if (fault === 'other valid world') await fs.writeFile(name, state.records.at(-1).bytes);
          if (fault === 'short staging copy') await fs.truncate(name, bytes.length - 1);
          if (fault === 'same size damage') { bytes[bytes.length - 1] ^= 1; await fs.writeFile(name, bytes); }
        };
      }
      return handle;
    };
    syncBuiltinESMExports();
    let outcome;
    try { outcome = await upload(await client.getSessionInfo()).catch(error => error); }
    finally { fs.open = open; syncBuiltinESMExports(); }
    assert.ok(fired);
    await verify(prior, 'prior');
    const restored = outcome.snapshot ? await verify(outcome.snapshot, 'probe').then(()=>'exact', error=>error.message) : 'not sent';
    t.diagnostic(`${fault}: receipt=${outcome.message ?? 'success'}, actual=${restored}, posts=${state.received}`);
    if (fault !== 'ordinary') {
      assert.ok(outcome instanceof Error);
      assert.equal(state.received, count);
      await verify((await upload()).snapshot, 'retry');
    } else assert.equal(restored, 'exact');
  });
}

for (const mode of ['directory changed','wrong name','cut','offline','healthy']) {
  test(`Premium status after ${mode}: retry reads this account and its latest preference`,timeout,async t=>{
    const { state, client, open, enter } = await setup(t);
    await client.setAutoSyncOnStop(true);
    const code = (await fs.readFile('dist/apps/desktop/main.js','utf8')).split("case 'premiumStatus':")[1].split('case ')[0];
    const read = new (async()=>{}).constructor('premiumClient','accounts','linkPremium',code);
    const accounts = { status:async()=>({signedIn:true,online:true,username:state.owner}) };
    const link = async()=>null;
    state.status = mode;
    if (mode === 'directory changed') state.beforeStatus = async()=>{state.owner='birch';};
    const initial = await read(client,accounts,link);
    t.diagnostic(`${mode}: signedIn=${initial.signedIn}, account=${initial.account.username}, plan=${initial.subscription?.username}, auto=${initial.autoSyncOnStop}, issue=${initial.error}`);
    state.status = 'healthy';state.beforeStatus = null;
    if (mode === 'directory changed') await enter('birch');
    const next = await read(open(),accounts,link);
    assert.equal(next.subscription.username,state.owner);
    assert.equal(next.autoSyncOnStop,mode!=='directory changed');
    if (mode === 'healthy') assert.equal(initial.subscription.username,'alder');
    else {
      assert.equal(initial.signedIn,false);
      assert.equal(initial.subscription,null);
      assert.ok(initial.error);
      if (mode === 'directory changed') assert.equal(initial.autoSyncOnStop,false);
    }
  });
}

test('slow unavailable Premium read does not revert the latest auto-sync choice after a successful save',timeout,async t=>{
  const { state, client, open }=await setup(t);
  await client.setAutoSyncOnStop(true);
  const gate=pause();state.status='offline';state.beforeStatus=gate.wait;
  const pending=client.getSubscriptionOrSignedOut();
  await gate.started;
  try { await client.setAutoSyncOnStop(false); } finally { gate.release(); }
  const view=await pending;
  const reopened=await open().getSessionInfo();
  t.diagnostic(`offline reply shows auto=${view.autoSyncOnStop}, reopened auto=${reopened.autoSyncOnStop}`);
  assert.equal(view.signedIn,false);assert.equal(reopened.autoSyncOnStop,false);
  assert.equal(view.autoSyncOnStop,reopened.autoSyncOnStop);
});

for (const mode of ['dropped write','ack lost','before write','changed during flush','normal']) {
  test(`Cloud auto-sync preference and working backups after ${mode}`,timeout,async t=>{
    const { state, client, open, enter, root, upload, verify } = await setup(t);
    const saved = (await upload()).snapshot;
    const { rename, open:openFile } = fs;
    const settings = path.join(root, 'profile', 'premium-session.json');
    let fired = false;
    const fail = () => {throw Object.assign(Error('fixture I/O interruption'),{code:'EIO'});};
    fs.rename = async (from,to) => {
      if (to !== settings || fired || mode==='changed during flush') return rename(from,to);
      fired = true;
      if (mode==='dropped write') return;
      if (mode==='before write') fail();
      await rename(from,to);
      if (mode==='ack lost') fail();
    };
    // Current local directory profile changes while the original write is still private.
    fs.open = async (name,...args)=>{
      const handle=await openFile(name,...args);
      if (!fired && mode==='changed during flush' && name.startsWith(settings+'.') && name.endsWith('.tmp')) {
        const sync=handle.sync.bind(handle);
        handle.sync=async()=>{await sync(); fired=true; state.owner='birch';};
      }
      return handle;
    };
    syncBuiltinESMExports();
    let result;
    try { result = await client.setAutoSyncOnStop(true).catch(error=>error); }
    finally { fs.rename=rename;fs.open=openFile;syncBuiltinESMExports(); }
    assert.ok(fired);
    if(mode==='changed during flush') state.owner='alder';
    const view = await client.getSessionInfo(), after = await open().getSessionInfo();
    t.diagnostic(`${mode}: reply=${result.message ?? result.autoSyncOnStop}, view=${view.autoSyncOnStop}, reopened=${after.autoSyncOnStop}`);
    assert.equal(view.autoSyncOnStop, after.autoSyncOnStop);
    if(mode==='normal') assert.equal(result.autoSyncOnStop,true);
    if(!(result instanceof Error)) assert.equal(after.autoSyncOnStop,true);
    if(['dropped write','before write','changed during flush'].includes(mode)) {
      assert.ok(result instanceof Error);assert.equal(after.autoSyncOnStop,false);
      assert.equal((await client.setAutoSyncOnStop(true)).autoSyncOnStop,true);
    }
    assert.equal((await open().getSessionInfo()).autoSyncOnStop,true);
    await verify(saved);
  });
}

// Post-stop hook only: no server launch. Real backend queue, HTTP body, cloud receipt,
// backup event, reopened desktop/client and restored files, with a second world selected.
for (const mode of ['healthy', 'switch after save', 'ABA after save', 'cut reply', 'disconnected']) {
  test(`compiled clean-stop Cloud Sync while selecting another world: ${mode}`, timeout, async t => {
    const { SeedHostApplication } = await import('../dist/src/core/application.js');
    const { createIdentity } = await import('../dist/src/core/peer-transport.js');
    const { state, root, client, open, enter } = await setup(t);
    await client.setAutoSyncOnStop(true);
    const pushed = [], failures = [], details = [];
    const source = (await fs.readFile('dist/apps/desktop/main.js','utf8')).split('onCleanStop: ')[1].split(', beforeServerStart:')[0];
    const onCleanStop = new Function('premiumClient','uploadServerSnapshotToCloud','pushToRenderer',`return ${source}`)(client,uploadServerSnapshotToCloud,event=>pushed.push(event.type));
    const identity = await createIdentity();
    const create = () => new SeedHostApplication(path.join(root,'app'),identity,{onCleanStop,groupHandbackCheckMs:0});
    let app = create();
    const gate = pause();
    try {
      await app.open();
      app.onEvent(event=>{if(event.type==='backup-failed'){ failures.push(event.serverId); details.push(event.message); }});
      const add = async name => {
        const dir = path.join(root,name);
        await fs.mkdir(path.join(dir,'world'),{recursive:true});
        await fs.writeFile(path.join(dir,'world','level.dat'),name+' stopped');
        await fs.writeFile(path.join(dir,'server.properties'),'server-port=0\n');
        await app.importExisting(dir,true);
        return app.activeServer();
      };
      const B=await add('B'), A=await add('A');
      const revision = A.snapshotId;
      if(mode==='cut reply') state.receipt='cut';
      if(mode==='disconnected') state.receipt='offline'; else state.beforeReply=gate.wait;
      app.queueStoppedRevision(A);
      const [job] = app.pendingUploads.keys();
      const done = job.catch(error=>error);
      if(mode!=='disconnected') {
        await gate.started;
        assert.equal((await app.getState()).server.cloudBackupPending,true);
        await app.selectServer(B.id);
        assert.equal((await app.getState()).server.cloudBackupPending,false);
        if(mode.includes('after save')) await enter('birch');
        if(mode.startsWith('ABA')) await enter('alder');
        gate.release();
      }
      const result=await done;
      assert.equal(app.pendingUploads.size,0);
      await app.close();app=create();await app.open();
      const expected=mode==='healthy';
      t.diagnostic(`${mode}: ${result?.message||'saved'}, pushes=${pushed.length}, failed events=${failures.length}, rows=${state.records.length}`);
      assert.deepEqual(pushed, expected?['cloud-sync-updated']:[]);
      assert.deepEqual(failures, expected?[]:[A.id]);
    if (mode === 'cut reply') assert.match(details[0], /confirm.*check.*before/i);
      if(mode==='disconnected') {
        assert.equal(state.records.length,0);
        state.receipt='ok';
        const server=app.saved.servers.find(s=>s.id===A.id);
        app.queueStoppedRevision(server);
        await Promise.all([...app.pendingUploads.keys()]);
        assert.deepEqual(pushed,['cloud-sync-updated']);
      }
      if(state.owner==='birch') { assert.deepEqual((await open().listCloudSnapshots()).snapshots,[]); await enter('alder'); }
      const reopened = open(), rows = (await reopened.listCloudSnapshots()).snapshots;
      assert.equal(rows.length,1);assert.equal(rows[0].snapshotId,revision);assert.equal(rows[0].serverId,A.id);
      const destinationDir=path.join(root,'clean-readback');
      await downloadCloudSnapshotToFolder({client:reopened,cloudSnapshotId:rows[0].id,destinationDir});
      const marker = dir=>fs.readFile(path.join(dir,'world','level.dat'),'utf8');
      assert.equal(await marker(destinationDir),'A stopped');assert.equal(await marker(B.serverDir),'B stopped');
      assert.equal(app.saved.servers.find(s=>s.id===B.id).snapshotId,B.snapshotId);
    } finally { gate.release(); await app.close(); }
  });
}

// Multiple stream chunks and a stalled/failed attempt, not just tiny metadata responses.
test('recover a multi-chunk backup after a disconnected upload without listener warnings', timeout, async t => {
  const { client, state, root, open } = await setup(t);
  const { randomBytes } = await import('node:crypto');
  const source = path.join(root, 'large'), storeDir = path.join(root, 'large-store');
  await fs.mkdir(source);
  const data = randomBytes(2 * 1024 * 1024);
  await fs.writeFile(path.join(source, 'chunk.bin'), data);
  const { id: snapshotId } = await createSnapshot(source, storeDir);
  const options = { client, account:await client.getSessionInfo(), storeDir, snapshotId, serverId:'c'.repeat(32), serverName:'Many chunks', game:'minecraft' };
  const warnings = [];
  const observe = event=>{if(event.name==='MaxListenersExceededWarning')warnings.push(event.name);};
  process.on('warning',observe);
  const start = performance.now();
  try {
    state.receipt = 'offline';
    await assert.rejects(uploadServerSnapshotToCloud(options));
    assert.equal(state.records.length,0);
    state.receipt = 'ok';
    for (let i=0; i<3; i++) {
      const result=await uploadServerSnapshotToCloud(options);
      assert.equal(result.snapshot.snapshotId,snapshotId);
      assert.ok(result.snapshot.sizeBytes > data.length);
      const destinationDir=path.join(root,'large-restore-'+i);
      await downloadCloudSnapshotToFolder({client:open(),cloudSnapshotId:result.snapshot.id,destinationDir});
      assert.ok((await fs.readFile(path.join(destinationDir,'chunk.bin'))).equals(data));
    }
    await new Promise(resolve=>setImmediate(resolve));
    t.diagnostic(`roundtrips=3 bytes=${data.length} posts=${state.received} receipts=${state.records.length} listener warnings=${warnings.length} elapsed=${Math.round(performance.now()-start)}ms`);
    assert.equal(state.received,4);assert.deepEqual(warnings,[]);
  } finally { process.off('warning',observe); }
});

for (const mode of ['changed','unchanged']) {
  test(`local account ${mode} between staging and HTTP send`, timeout, async t => {
    const { state, client, enter, upload, verify } = await setup(t);
    const stat = fs.stat;
    let fired = false;
    fs.stat = async (name,...args)=>{
      const result = await stat(name,...args);
      if (!fired && path.basename(name)==='world.shsync') {
        fired = true;
        if (mode==='changed') state.owner = 'birch';
      }
      return result;
    };
    syncBuiltinESMExports();
    let outcome;
    try { outcome = await upload(await client.getSessionInfo()).catch(error=>error); }
    finally { fs.stat=stat; syncBuiltinESMExports(); }
    t.diagnostic(`${mode}: ${outcome.message ?? 'success'}, posts=${state.received}, owner=${state.records[0]?.row.username}`);
    assert.ok(fired);
    if (mode==='changed') {
      assert.ok(outcome instanceof Error);
      assert.equal(state.received,0,'the directory already changed before the first request byte');
      await enter('alder');
      await verify((await upload(await client.getSessionInfo())).snapshot);
    } else await verify(outcome.snapshot);
  });
}
