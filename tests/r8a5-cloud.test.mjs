// R8 A5: neighbours of the R7 Cloud findings. Same loopback-only rig as r7a5-cloud.test.mjs.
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
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'r8a5-cloud-'));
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

// ---- R8 A5 additions: neighbours of the R7 Cloud findings -------------------------------------------------

test('A name that an older build stored with half an emoji can still be backed up', async t => {
  const f = await rig(t), a = await f.add('A');
  const half = 'A'.repeat(79) + '\ud83c';
  const row = (await f.client.uploadCloudSnapshot({serverId: a.id, serverName: half, game: 'minecraft', snapshotId: a.snapshotId, encrypted: true}, Buffer.from('x'))).snapshot;
  assert.ok(row.serverName.isWellFormed?.() ?? !/[\ud800-\udfff]/.test(row.serverName));
});

// The R7 tests change the staging folder while the remote list is slow. This changes it afterwards, in the
// last window before the importer reads it (the setup check that runs just before the fallback import).
for (const mode of ['edited', 'removed', 'extra file']) {
  test(`Restore: staged files ${mode} between the last network wait and the import`, async t => {
    const f = await rig(t), a = await f.add('A');
    const snap = (await f.send(a.id)).snapshot;
    const b = await f.add('B');
    f.app.planImport = async () => {
      if (mode === 'edited') await fs.writeFile(level(f.staging), 'X-initial');
      if (mode === 'removed') await fs.rm(level(f.staging));
      if (mode === 'extra file') await fs.writeFile(path.join(f.staging, 'world', 'extra.dat'), 'not in the backup');
      throw Error('synthetic world without launcher');
    };
    const result = await attempt(f.restore(snap));
    const after = await f.reopen();
    const count = (await f.app.getState()).servers.length;
    t.diagnostic(`reported=${result.message ?? 'success'}, worlds=${count}, active=${after.id === b.id ? 'B' : 'restored'}`);
    assert.ok(result instanceof Error, 'A restore of files that differ from the verified backup must not report success');
    assert.equal(after.id, b.id);
    assert.equal(count, 2);
    assert.equal(await marker(a.serverDir), 'A-initial');
    assert.equal(await marker(b.serverDir), 'B-initial');
    // Retrying with nothing interfering restores the real backup.
    f.app.planImport = async () => { throw Error('synthetic world without launcher'); };
    const retry = await f.restore(snap);
    assert.equal(retry.restored, true);
    assert.equal(await marker((await f.reopen()).serverDir), 'A-initial');
  });
}
