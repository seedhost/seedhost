import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { readRustConfig } from '../dist/src/core/rust-config.js';

async function island(t, modFramework = 'vanilla') {
  const root = await mkdtemp(path.join(tmpdir(), 'rust-deferred-'));
  const app = new SeedHostApplication(root, await createIdentity(), { groupHandbackCheckMs: 0 });
  t.after(async () => { try { await app.close(); } finally { await rm(root, { recursive:true, force:true, maxRetries:5 }); } });
  await app.open();
  await app.createRustServer({ name:'North Island', installNow:false, modFramework, seed:123 });
  return { app, ...(await app.getState()).server };
}

for (const fault of ['empty executable','missing mod runtime','unexpected mod runtime','normal files']) {
  test(`Rust launch agrees with Overview: ${fault}`, async t => {
    const { app, profile, id, serverDir } = await island(t, fault === 'missing mod runtime' ? 'oxide' : 'vanilla');
    await writeFile(profile.executable, fault === 'empty executable' ? '' : 'stand-in only; never launched');
    if (fault === 'unexpected mod runtime') await writeFile(path.join(serverDir,'.seedhost-oxide.json'), JSON.stringify({version:'stand-in'}));
    const { server } = await app.getState();
    const info = await app.getRustInfo(id);
    let confirmations = 0;
    const error = await app.startServerWithApproval(async () => { confirmations++; return false; }).then(() => null, e => e.message);
    const valid = fault === 'normal files';
    assert.deepEqual([server.rust.runtimeInstalled, info.runtimeInstalled, confirmations], [valid, valid, Number(valid)]);
    if (valid) assert.equal(error,null); else assert.match(error,/Download Rust|repair Rust/i);
    assert.equal((await app.getState()).server.processAlive,false);
  });
}

test('Reading Rust state never includes local RCON arguments, while launch still receives them', async t => {
  const { app, profile, serverDir } = await island(t);
  const { rconPassword } = await readRustConfig(serverDir);
  await writeFile(profile.executable,'inert');
  let seesLaunch = false;
  await app.startServerWithApproval(async ({profile}) => { seesLaunch = profile.args.includes(rconPassword); return false; });
  assert.equal(seesLaunch, true);
  assert.equal(JSON.stringify(await app.getState()).includes(rconPassword), false);
});
