import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { ServerProcess } from '../dist/src/core/launcher.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { PremiumClient } from '../dist/src/core/premium-client.js';
import { loadIdentity } from '../dist/src/core/identity-store.js';
import { uploadServerSnapshotToCloud, downloadCloudSnapshotToFolder } from '../dist/src/core/cloud-sync.js';
import { materializeSnapshot } from '../dist/src/core/snapshots.js';

// Run only the compiled desktop actions, not Electron. The providers, directory
// identity labels and local worlds below are disposable and never leave loopback.
const desktop = await fs.readFile(new URL('../dist/apps/desktop/main.js', import.meta.url), 'utf8');
const AsyncFunction = (async () => {}).constructor;
const vault = {encrypt: s => Buffer.from(s), decrypt: b => b.toString()};
const level = dir => path.join(dir, 'world', 'level.dat');
const marker = dir => fs.readFile(level(dir), 'utf8');
const attempt = promise => promise.catch(error => error);
const hash = data => createHash('sha256').update(data).digest('hex');

async function rig(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'r7a5-cloud-'));
  const profile = path.join(home, 'library');
  const records = [];
  const f = {home, profile, records, user: 'beech', previous: [], signals: [], notices: []};
  const base = '/v1/cloud-sync/snapshots';
  const provider = createServer(async (req, res) => {
    const reply = x => { res.setHeader('content-type','application/json'); res.end(JSON.stringify(x)); };
    const body = [];
    for await (const b of req) body.push(b);
    if (req.url === '/v1/auth/session') {
      return reply({token: 'fixture-' + f.user, subscription: { username: f.user }, previousUsernames: f.previous});
    }
    const owner = req.headers.authorization === 'Bearer fixture-elm' ? 'elm' : 'beech';
    if (req.method === 'POST' && req.url === base) {
      const bytes = Buffer.concat(body), h = key => req.headers['x-seedhost-' + key];
      const snapshot = { id: (records.length + 1).toString(16).padStart(32,'0'), username: owner,
        serverName: decodeURIComponent(h('server-name')).slice(0,100), serverId: h('server-id'),
        snapshotId: h('snapshot-id'), sizeBytes: bytes.length, sha256: hash(bytes), game: h('game'),
        createdAt: Date.now(), note: h('note') ? decodeURIComponent(h('note')) : null, encrypted: true };
      records.push({snapshot,bytes});
      await f.beforeReceipt?.();
      res.statusCode = 201;
      return reply({snapshot,usedBytes: bytes.length,quotaBytes: 1e7});
    }
    const selected = records.filter(r => r.snapshot.username === owner);
    if (req.url === base) {
      await f.beforeList?.();
      return reply({snapshots: selected.map(r => r.snapshot), entitled:true,usedBytes:0,quotaBytes:1e7});
    }
    const row = selected.find(r => req.url === `${base}/${r.snapshot.id}/download`);
    if (!row) { res.statusCode = 404; return reply({error:'No such backup'}); }
    const {snapshot,bytes} = row;
    res.writeHead(200,{'content-length':bytes.length, 'x-seedhost-game':snapshot.game,
      'x-seedhost-encrypted':'1', 'x-seedhost-sha256': snapshot.sha256});
    res.end(bytes);
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${provider.address().port}`;
  t.after(async () => {
    await f.app?.close();
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    await fs.rm(home,{recursive:true,force:true,maxRetries:5});
  });
  const openClient = () => new PremiumClient(profile, {baseUrl, directoryUser: async () => { if (f.readFault) throw Error('Temporary directory read error'); return f.user; }});
  const env = p => ({backend:f.app,premiumClient:f.client,p,os,path,mkdtemp:async prefix => (f.staging = await fs.mkdtemp(prefix)),rm:fs.rm,
    uploadServerSnapshotToCloud,downloadCloudSnapshotToFolder,pushToRenderer: v => f.notices.push(v)});
  f.ipc = (action,p) => {
    const body = desktop.split(`case '${action}':`)[1].split('case ')[0];
    const args = env(p);
    return new AsyncFunction(...Object.keys(args),body)(...Object.values(args));
  };
  f.reopen = async (fallback=false) => {
    await f.app?.close();
    if (fallback) await fs.writeFile(path.join(profile,'state.json'),'{');
    f.client = openClient();
    f.app = new SeedHostApplication(profile, await loadIdentity(profile,vault), {
      groupHandbackCheckMs: 0,
      onCleanStop: async stopped => {
        const source = desktop.split('onCleanStop: async (stopped) => {')[1].split('}, beforeServerStart:')[0];
        const args = {...env({}),stopped};
        await new AsyncFunction(...Object.keys(args),source)(...Object.values(args));
      },
    });
    await f.app.open();
    f.app.planImport = async () => {throw Error('synthetic world without launcher');};
    f.app.onEvent(e => f.signals.push(e));
    return (await f.app.getState()).server;
  };
  f.switchTo = async user => {
    f.user = user;
    await f.client.beginDirectoryLogin(user);
    await f.client.signInWithTicket('local-fixture',user);
  };
  f.add = async name => {
    const src = path.join(home,name);
    await fs.mkdir(path.join(src,'world'),{recursive:true});
    await fs.writeFile(level(src), name + '-initial');
    await fs.writeFile(path.join(src,'server.properties'),'server-port=0\n');
    await f.app.importExisting(src,true);
    return f.app.activeServer();
  };
  f.send = id => f.ipc('cloudSyncUpload',{serverId:id, username:f.user});
  f.restore = snap => f.ipc('cloudSyncRestore',{cloudSnapshotId:snap.id});
  let serial = 0;
  f.remote = async snapshot => {
    const destinationDir = path.join(home,`readback-${serial++}`);
    await downloadCloudSnapshotToFolder({ client: openClient(), cloudSnapshotId:snapshot.id,destinationDir });
    return marker(destinationDir);
  };
  f.snapshot = async saved => {
    const dest = path.join(home,`local-${serial++}`);
    await materializeSnapshot(saved.storeDir,saved.snapshotId,dest);
    return marker(dest);
  };
  await f.reopen();
  await f.switchTo('beech');
  return f;
}

for (const [mode,n,fallback] of [['intact emoji',78,false],['split emoji',79,false],['split emoji fallback',79,true],['past emoji',80,true]]) {
  test(`Cloud list -> restore -> reopen -> re-export (${mode})`, async t => {
    const f = await rig(t), a = await f.add('A');
    const name = 'A'.repeat(n) + '🌲 Lake';
    await f.app.renameServer(a.id,name);
    await fs.writeFile(level(a.serverDir),'saved A');
    const row = (await f.send(a.id)).snapshot;
    assert.equal(row.serverName,name);
    const b = await f.add('B');
    const chosen = (await f.client.listCloudSnapshots()).snapshots.find(s => s.id === row.id);
    const restore = await f.restore(chosen);
    assert.equal(restore.restored,true);
    const current = await f.reopen(fallback);
    assert.equal(current.id,restore.serverId);
    assert.equal(current.ownership.state,'owned');
    assert.equal(await marker(current.serverDir),'saved A');
    assert.equal(await f.snapshot(f.app.activeServer()),'saved A');
    assert.equal(await marker(b.serverDir),'B-initial');
    await fs.writeFile(level(current.serverDir),'A after restore');
    const result = await attempt(f.send(current.id));
    t.diagnostic(`restored=${current.name.length} code units, well-formed=${current.name.isWellFormed()}, export=${result.message ?? 'success'}, service rows=${f.records.length}`);
    if (result instanceof Error) {
      await f.app.renameServer(current.id,'Lake');
      const retry = (await f.send(current.id)).snapshot;
      assert.equal(await f.remote(retry),'A after restore');
      t.diagnostic('Rename restored entry -> retry uploaded new bytes, verified by independent download.');
    } else assert.equal(await f.remote(result.snapshot),'A after restore');
    assert.equal(await f.remote(row),'saved A');
    assert.equal(await marker(a.serverDir),'saved A');
    assert.equal(await marker(b.serverDir),'B-initial');
    assert.ok(!(result instanceof Error), `Re-export of an accepted user name must work: ${result.message}`);
    assert.equal(current.name.isWellFormed(),true);
  });
}

for (const mode of ['changed after unpack','removed after unpack','account switch after unpack','stable after unpack']) {
  test(`Restore selection while the remote list is slow: ${mode}`, async t => {
    const f = await rig(t), a = await f.add('A');
    const snap = (await f.send(a.id)).snapshot;
    const b = await f.add('B');
    let hits = 0;
    f.beforeList = async () => {
      hits++;
      assert.equal(await marker(f.staging),'A-initial'); // verification already completed
      if (mode.startsWith('changed')) await fs.writeFile(level(f.staging),'X-initial');
      if (mode.startsWith('removed')) await fs.rm(level(f.staging));
      if (mode.startsWith('account')) await f.switchTo('elm');
    };
    const result = await attempt(f.restore(snap));
    delete f.beforeList;
    assert.equal(hits,1);
    await assert.rejects(fs.access(f.staging),{code:'ENOENT'});
    if (mode.startsWith('account')) await f.switchTo('beech');
    const after = await f.reopen(true);
    const count = (await f.app.getState()).servers.length;
    const current = await marker(after.serverDir).catch(e=>e.code);
    let remote;
    if (result.restored) {
      const exported = await f.send(after.id);
      remote = await f.remote(exported.snapshot).catch(e=>e.code);
    }
    t.diagnostic(`reported=${result.message ?? 'success'}, opened from copy=${f.app.openedFromCopy}, worlds=${count}, active=${current}, ownership=${after.ownership.state}, re-export=${remote}`);
    assert.equal(await marker(a.serverDir),'A-initial');
    assert.equal(await marker(b.serverDir),'B-initial');
    assert.equal(await f.remote(snap),'A-initial');
    if (!mode.startsWith('stable')) {
      const retry = await f.restore(snap);
      assert.equal((await f.reopen()).id,retry.serverId);
      assert.equal(await marker(f.app.activeServer().serverDir),'A-initial');
      t.diagnostic('Explicit retry restored original A; source A/B and original cloud record intact.');
    }
    if (mode.startsWith('stable')) {
      assert.equal(after.id,result.serverId);
      assert.equal(remote,'A-initial');
    } else {
      assert.ok(result instanceof Error, `Must not report success and publish ${current} from verified A`);
      assert.equal(after.id,b.id);
      assert.equal(count,2);
    }
  });
}

// Enter through the public Stop action with a short-lived stdin stand-in. It writes
// one final marker and exits; it never launches a game or opens a port.
async function stopWithMarker(f, text) {
  const child = `
    const fs = require('node:fs');
    const end = setTimeout(() => process.exit(9), 7000);
    const lines = require('node:readline').createInterface({input:process.stdin});
    lines.on('line', line => {
      if (line !== 'stop') return;
      console.log('[Server thread/INFO]: Stopping server');
      fs.writeFileSync('world/level.dat',process.argv[1]);
      clearTimeout(end); lines.close(); process.stdin.destroy();
    });
    console.log('Done (0.01s)!');`;
  const server = f.app.activeServer();
  const p = new ServerProcess({cwd:server.serverDir, executable:process.execPath, args:['-e',child,text],stopTimeoutMs:4000});
  await f.app.ledger().startHosting();
  f.app.process = p;
  await p.start();
  await f.app.stopServer();
  assert.equal(p.state,'offline');
  assert.equal((await f.app.ledger().status()).state,'owned');
  assert.equal(await f.snapshot(f.app.activeServer()),text);
}

for (const mode of ['directory temporarily unreadable','signed out','disabled','normal']) {
  test(`Stop and reopen with automatic cloud copy: ${mode}`, async t => {
    const f = await rig(t), b = await f.add('B'), a = await f.add('A');
    if (mode !== 'disabled') await f.ipc('premiumSetAutoSync',{enabled:true});
    if (mode === 'signed out') await f.client.signOut();
    f.readFault = mode.startsWith('directory');
    await stopWithMarker(f,'A-stop-1');
    const reopened = await f.reopen(); // close drains any asynchronous queue
    f.readFault = false;
    const info = await f.client.getSessionInfo();
    const failures = f.signals.filter(e => e.type === 'backup-failed' && e.serverId === a.id);
    const sent = f.records.length;
    t.diagnostic(`${mode}: enabled after reopen=${info.autoSyncOnStop} rows=${sent}, failures=${failures.length}, notices=${f.notices.length}`);
    assert.equal(reopened.id,a.id);
    assert.equal(await marker(reopened.serverDir),'A-stop-1');
    assert.equal(await marker(b.serverDir),'B-initial');
    if (mode === 'normal') {
      assert.equal(sent,1);
      assert.equal(await f.remote(f.records[0].snapshot),'A-stop-1');
      assert.equal(f.records[0].snapshot.snapshotId,f.app.activeServer().snapshotId);
    } else assert.equal(sent,0);
    if (mode.startsWith('directory')) {
      assert.ok(info.autoSyncOnStop);
      const retry = (await f.send(a.id)).snapshot;
      assert.equal(await f.remote(retry),'A-stop-1');
      await stopWithMarker(f,'A-stop-2');
      await f.reopen();
      assert.equal(f.records.length,2);
      assert.equal(await f.remote(f.records[1].snapshot),'A-stop-2');
      t.diagnostic('Recovered directory: manual retry exported stop 1; subsequent Stop exported stop 2.');
      assert.equal(failures.length,1,'A temporary inability to verify the directory user must not silently drop an enabled backup');
    } else assert.equal(failures.length,0);
  });
}

for (const [scenario,length] of [['at path budget',1024],['past path budget',1025]]) {
  test(`Back up and restore user-authored nested plugin data: ${scenario}`, async t => {
    const f = await rig(t), a = await f.add('A');
    const original = (await f.send(a.id)).snapshot;
    const prefix = 'plugins/level-editor/' + 'imported-campaign-001/'.repeat(44);
    const rel = prefix + 'M'.repeat(length - prefix.length - 4) + '.dat';
    const nested = path.join(a.serverDir,rel);
    await fs.mkdir(path.dirname(nested),{recursive:true});
    await fs.writeFile(nested,'player-created area');
    await fs.writeFile(level(a.serverDir),'after editor');
    const attemptA = await attempt(f.send(a.id));
    const b = await f.add('B');
    const out = attemptA.snapshot ? await attempt(f.restore(attemptA.snapshot)) : attemptA;
    const active = await f.reopen();
    t.diagnostic(`relative=${rel.length}, uploaded=${!!attemptA.snapshot}, restored=${!!out.restored}, reason=${out.message?.slice(0,85) ?? 'none'}`);
    assert.equal(await marker(b.serverDir),'B-initial');
    assert.equal(await fs.readFile(nested,'utf8'),'player-created area');
    assert.equal(await f.remote(original),'A-initial');
    if (out.restored) {
      assert.equal(await marker(active.serverDir),'after editor');
      assert.equal(await fs.readFile(path.join(active.serverDir,rel),'utf8'),'player-created area');
    } else {
      assert.equal(active.id,b.id);
      await f.app.selectServer(a.id);
      const shorter = path.join(a.serverDir,'plugins/level-editor/area.dat');
      await fs.rename(nested,shorter);
      const retry = (await f.send(a.id)).snapshot;
      assert.equal((await f.restore(retry)).restored,true);
      assert.equal(await fs.readFile(path.join((await f.reopen()).serverDir,'plugins/level-editor/area.dat'),'utf8'),'player-created area');
      t.diagnostic('Shorter name -> new backup restored unchanged area.');
    }
    if (length===1024) assert.equal(out.restored,true);
    assert.ok(!attemptA.snapshot || out.restored,'Cloud backup reported success but the same app cannot restore it');
  });
}
