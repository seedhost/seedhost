import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
const core = name => import(`../dist/src/core/${name}.js`);
const { SeedHostApplication } = await core('application');
const { createIdentity } = await core('peer-transport');
const { saveBedrockGroupAddress, BEDROCK_FILE } = await core('bedrock');
const js = await fs.readFile('dist/apps/desktop/main.js', 'utf8');
const block = js.slice(js.indexOf('const bedrockPublic = (server) =>'), js.indexOf('const server = state.server ?', js.indexOf('const bedrockPublic = (server) =>')));
assert.ok(block.startsWith('const bedrockPublic') && block.length < 1500);
const displayed = Function(`${block}\nreturn bedrockPublic;`)();

for (const result of ['offline', 'new holder pending', 'new holder failed', 'Bedrock not launched', 'new holder ready']) {
  test(`Group Bedrock address after move: ${result}`, async t => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'r4a4-display-'));
    const serverDir = path.join(root, 'server');
    const app = new SeedHostApplication(root, await createIdentity(), { groupHandbackCheckMs: 0 });
    const udp = createSocket('udp4'); udp.bind(0, '127.0.0.1'); await once(udp, 'listening');
    t.after(async () => {
      await new Promise(done => udp.close(done));
      await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
    });
    await fs.mkdir(serverDir);
    const port = udp.address().port;
    const previous = { address: 'holder-a.tun.ply.gg', port };
    const next = { address: 'holder-b.tun.ply.gg', port };
    const file = path.join(serverDir, BEDROCK_FILE);
    await fs.writeFile(file, JSON.stringify({ version: 1, files: [], platform: 'fabric', groupAddress: previous }));
    const server = { id: 'test', group: { fingerprint: 'a'.repeat(64) }, serverDir, sharedGroupAddress: true };
    // Stand-in flags only; no process, game, launcher or network provider.
    if (result !== 'offline') {
      app.process = { state: 'running', pid: 1 };
      app.saved.activeServerId = server.id;
      app.saved.servers = [server];
      if (result !== 'Bedrock not launched') app.bedrockLaunch = { serverId: server.id, process: app.process, port };
      app.groupAddresses.set(server.group.fingerprint, { hosting: result !== 'new holder pending',
        bedrockEndpoint: result === 'new holder ready' ? next : null });
    }
    if (result === 'new holder failed') {
      // As in application.ts, record clearing can fail when the shared world volume fills.
      const rename = fs.rename;
      fs.rename = async (from, to) => {
        if (to === file) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        return rename(from, to);
      };
      syncBuiltinESMExports();
      try { await assert.rejects(saveBedrockGroupAddress(serverDir, null), { code: 'ENOSPC' }); }
      finally { fs.rename = rename; syncBuiltinESMExports(); }
    }
    const view = await app.bedrockView(server, 'fabric');
    const status = displayed({ ...server, bedrock: view });
    t.diagnostic(`view=${view.groupAddress?.address ?? 'none'}, displayed=${status?.address ?? 'none'}, state=${status?.state ?? 'none'}`);
    if (result === 'offline') assert.equal(status.address, previous.address);
    else if (result === 'new holder ready') assert.equal(status.address, next.address);
    else assert.equal(status, null);
  });
}
