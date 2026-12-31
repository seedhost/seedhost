import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';

async function setup(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'library-choices-'));
  const profile = path.join(root, 'profile');
  const identity = await createIdentity();
  let app;
  const reopen = async () => {
    if (app) await app.close();
    app = new SeedHostApplication(profile, identity, { groupHandbackCheckMs: 0 });
    await app.open();
    return app;
  };
  t.after(async () => { await app.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  await reopen();
  const add = async name => {
    const source = path.join(root, name);
    await fs.mkdir(source);
    await fs.writeFile(path.join(source,'server.properties'), `motd=${name}`);
    await app.importExisting(source, true);
    return (await app.getState()).server;
  };
  const a = await add('Thistle A'), b = await add('Bluebird B');
  const next = {
    Select: () => app.selectServer(a.id),
    Delete: () => app.deleteServer(b.id, null),
    Settings: () => app.saveSettings({ persistentAddress:true, gatewayAddress:'127.0.0.1:37951', startAtLogin:false }),
    Rename: () => app.renameServer(b.id, 'Birch B'),
    Profile: () => app.saveProfile({executable:process.execPath, args:['--version']}),
    Peer: () => app.addPeer({host:'127.0.0.1',port:35781,fingerprint:'a'.repeat(64),name:'Cloudberry C'}),
  };
  const stateFile = path.join(profile, 'state.json');
  const inspect = async () => {
    const {server,servers,peers,settings}=await app.getState();
    return {id:server.id, name:server.name, args:server.profile.args, worlds:servers.map(s=>s.id), peers:peers.map(p=>p.name), settings};
  };
  return {root, app, a, b, reopen, next, stateFile, inspect};
}

for (const op of ['Select','Delete','Settings','Profile','Rename','Peer']) {
  for (const phase of ['disk full','directory flush','stale replacement']) {
    test(`${op}: failure during ${phase} leaves earlier selection and settings intact across other actions`, async t => {
      const {app, a, b, reopen, next, stateFile, inspect} = await setup(t);
      const before = await inspect();
      const baseline = await fs.readFile(stateFile,'utf8');
      const rename = fs.rename;
      let during, hits = 0;
      fs.rename = async (from, to) => {
        if (to !== stateFile || ++hits !== 1) return rename(from,to);
        during = await inspect();
        if (phase === 'stale replacement') { await fs.copyFile(to,from); return rename(from,to); }
        if (phase === 'directory flush') await rename(from,to);
        throw Object.assign(Error('fixture denied library save'),{code:phase==='disk full'?'ENOSPC':'EIO'});
      };
      syncBuiltinESMExports();
      try { await assert.rejects(next[op](),phase === 'stale replacement' ? /library.*(changed|confirmed|verified)/i : /fixture denied library save/); }
      finally { fs.rename=rename;syncBuiltinESMExports(); }
      const after = await inspect();
      const disk = await fs.readFile(stateFile, 'utf8');
      // A later unrelated successful save must not accidentally publish a rejected edit or removal.
      await app.saveSettings(before.settings);
      await reopen();
      const back = await inspect();
      t.diagnostic(`rename calls=${hits}, prior visible during=${JSON.stringify(during)===JSON.stringify(before)}, memory=${JSON.stringify(after)===JSON.stringify(before)}, disk=${baseline===disk}, reopened=${JSON.stringify(back)===JSON.stringify(before)}`);
      assert.deepEqual(after,before);
      assert.deepEqual(back,before);
      assert.deepEqual(during,before);
      assert.deepEqual(JSON.parse(disk),JSON.parse(baseline));
      for (const s of [a,b]) assert.equal(await fs.readFile(path.join(s.serverDir,'server.properties'),'utf8'),`motd=${s.name}`);
      await next[op]();
      const applied = await inspect();
      assert.notDeepEqual(applied,before);
      await reopen();
      assert.deepEqual(await inspect(),applied);
      assert.equal(await fs.readFile(path.join(a.serverDir,'server.properties'),'utf8'),`motd=${a.name}`);
    });
  }
}
