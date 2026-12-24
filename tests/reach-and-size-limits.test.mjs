// Limits people ran into: an invitation that reached only one of a friend's PCs, a big world the always-on PC needs
// longer than 90 seconds to hand over, a modpack that made players install server-only mods, and backup copies over 4 GB.
// Real directory, relay, transfers and archives; stand-in server processes only (never Minecraft).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { AccountService } from '../dist/src/core/accounts.js';
import { AccountIntegration } from '../dist/src/core/account-integration.js';
import { encodeInvite } from '../dist/src/core/invites.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { AlwaysOnRunner } from '../dist/src/core/keep-online.js';
import { ModrinthClient } from '../dist/src/core/modrinth.js';
import { exportClientMrpack } from '../dist/src/core/mrpack.js';
import { writeModIndex } from '../dist/src/core/mod-index.js';
import { readZip, writeZip } from '../dist/src/core/zip.js';
import { extractZip } from '../dist/src/core/server-zip.js';

const GROUP = 'c'.repeat(64);
const closers = []; // Closed before the folder they use is deleted.
async function scratch(t, name) {
  assert.ok(process.env.TMPDIR, 'Tests require TMPDIR');
  const root = await mkdtemp(path.join(process.env.TMPDIR, name));
  t.after(async () => { while (closers.length) await closers.pop()(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return root;
}
function vault() {
  const key = randomBytes(32);
  return {
    encrypt(v) { const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv); return Buffer.concat([iv, c.update(v), c.final(), c.getAuthTag()]); },
    decrypt(v) { const c = createDecipheriv('aes-256-gcm', key, v.subarray(0, 12)); c.setAuthTag(v.subarray(-16)); return Buffer.concat([c.update(v.subarray(12, -16)), c.final()]); },
  };
}

async function people(t, createInviteForGroup) {
  const root = await scratch(t, 'invite-pcs-'), id = await createIdentity(), service = new AccountService(path.join(root, 'directory'), id);
  await service.listen({ host: '127.0.0.1', port: 0 }); closers.push(() => service.close());
  const endpoint = { ...service.endpoint, fingerprint: id.fingerprint }; let n = 0;
  const pc = async (op, username) => {
    const identity = await createIdentity(), integration = new AccountIntegration(path.join(root, `pc${n++}`), identity, vault(), { createInviteForGroup }, endpoint, { appVersion: '1.1.2' });
    await integration.authenticate(op, { username, password: `fixture-${username}-password` });
    return { identity, integration };
  };
  const alice = await pc('register', 'alice'), desktop = await pc('register', 'bob'), laptop = await pc('login', 'bob');
  await desktop.integration.socialAccept((await alice.integration.socialSend('bob')).id);
  return { alice, desktop, laptop };
}
const invitation = () => ({ code: encodeInvite({ relayFingerprint: GROUP, host: '192.0.2.1', port: 47626, token: randomBytes(16), expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600, relayName: 'Alice’s group' }), expiresAt: 0 });

test('a hosting invitation reaches every PC the friend is signed in on', async t => {
  const f = await people(t, async () => invitation());
  const sent = await f.alice.integration.send('bob', { fingerprint: GROUP, serverId: null });
  assert.equal(sent.username, 'bob');
  for (const pc of [f.desktop, f.laptop]) assert.equal((await pc.integration.requests()).length, 1, 'each PC shows it once');
});

test('a PC that is already in the group, or can’t be invited, does not keep the others from being invited', async t => {
  let member; const f = await people(t, async (_group, fingerprint) => { if (fingerprint === member) throw new Error('Relay refused: This friend is already in this hosting group'); return invitation(); });
  for (const [inside, outside] of [[f.laptop, f.desktop], [f.desktop, f.laptop]]) {
    member = inside.identity.fingerprint; await f.alice.integration.send('bob', { fingerprint: GROUP, serverId: null });
    assert.equal((await outside.integration.requests()).length, 1);
  }
});

test('when no PC can be invited, the reason is said', async t => {
  const f = await people(t, async () => { throw new Error('Relay refused: This friend is already in this hosting group'); });
  await assert.rejects(f.alice.integration.send('bob', { fingerprint: GROUP, serverId: null }), /already in this hosting group/);
});

test('Start keeps waiting while the always-on PC is still saving and handing over a big world', { timeout: 60000 }, async t => {
  const root = await scratch(t, 'slow-yield-'), relay = new RelayNode(path.join(root, 'home'), await createIdentity(), { log() {}, name: 'Friends' }), apps = [];
  const profile = { executable: process.execPath, args: [path.resolve('tools/fake-java-server.mjs'), '--lifetime-ms=60000'] };
  const make = async name => { const app = new SeedHostApplication(path.join(root, name), await createIdentity(), { resolveGroupLaunchProfile: async () => profile, groupHandbackCheckMs: 0 }); apps.push(app); await app.open(); return app; };
  const home = await make('home-app'), friend = await make('friend');
  closers.push(() => relay.close(), async () => { for (const app of apps) await app.close().catch(() => {}); });
  await relay.open(); await relay.listen(); await relay.trust('Mini PC', home.identity.fingerprint); await relay.setOwner(home.identity.fingerprint);
  await home.addPeer({ name: relay.name, fingerprint: relay.identity.fingerprint, ...relay.endpoint });
  const source = path.join(root, 'source'); await mkdir(source); await writeFile(path.join(source, 'world.bin'), 'day 1'); await writeFile(path.join(source, 'eula.txt'), 'eula=true\n'); await writeFile(path.join(source, 'server.properties'), 'server-port=0\n');
  await home.importExisting(source, true); await home.saveRelay({ fingerprint: relay.identity.fingerprint, parkOnStop: false });
  await friend.joinHostingGroup({ code: (await home.createInvite()).code, name: 'pugsy' });
  await home.parkAtRelay(); await relay.settled(); await relay.setAlwaysOn(home.identity.fingerprint, 'server');
  const runner = new AlwaysOnRunner(home, relay, { settleMs: 0 }); t.after(() => runner.stop());
  assert.equal(await runner.tick(), 'started');
  await writeFile(path.join((await home.getState()).server.serverDir, 'world.bin'), 'day 2 on the mini PC');
  // The world takes 2.5 s to hand over; the relay's 90 s limit is scaled to 0.4 s.
  const stop = home.stopServer.bind(home), real = globalThis.setTimeout; let stops = 0;
  home.stopServer = async (...args) => { stops++; await new Promise(resolve => real(resolve, 2500)); return stop(...args); };
  globalThis.setTimeout = (fn, ms, ...rest) => real(fn, ms === 90_000 ? 400 : ms, ...rest); t.after(() => { globalThis.setTimeout = real; });
  await friend.startGroup(relay.identity.fingerprint, true);
  const { server } = await friend.getState(); assert.equal(server.state, 'running');
  assert.equal(await readFile(path.join(server.serverDir, 'world.bin'), 'utf8'), 'day 2 on the mini PC');
  assert.equal(stops, 1, 'asking again joins the hand-over that is running'); await friend.stopServer();
});

test('an exported modpack does not make players install server-only mods', async t => {
  const root = await scratch(t, 'pack-sides-'), serverDir = path.join(root, 'server'), mods = path.join(serverDir, 'mods'); await mkdir(mods, { recursive: true });
  const jar = name => Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.from(name)]), sha512 = b => createHash('sha512').update(b).digest('hex');
  const sides = { both: ['required', 'required'], choice: ['optional', 'required'], serveronly: ['unsupported', 'required'], offsite: ['unsupported', 'required'], unknown: ['unknown', 'unknown'] };
  const project = name => ({ id: `${name}Proj`, slug: name, title: name, description: '', icon_url: null, downloads: 1, project_type: 'mod', client_side: sides[name][0], server_side: sides[name][1] });
  let down = false;
  const http = createServer((req, res) => {
    const url = new URL(req.url, 'http://x'), version = /^\/v2\/version\/(\w+)Vers$/.exec(url.pathname)?.[1]; res.setHeader('content-type', 'application/json');
    if (version) return res.end(JSON.stringify({ id: `${version}Vers`, project_id: `${version}Proj`, version_number: '1', loaders: ['fabric'], game_versions: ['1.21.1'], dependencies: [],
      files: [{ primary: true, url: `${base}/${version}.jar`, filename: `${version}.jar`, size: jar(version).length, hashes: { sha512: version === 'offsite' ? 'a'.repeat(128) : sha512(jar(version)) } }] }));
    if (url.pathname === '/v2/projects' && !down) return res.end(JSON.stringify(JSON.parse(url.searchParams.get('ids')).map(id => project(id.replace(/Proj$/, '')))));
    res.statusCode = 500; res.end('{}');
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve)); t.after(() => { http.closeAllConnections(); http.close(); });
  const base = `http://127.0.0.1:${http.address().port}`, client = new ModrinthClient({ apiBase: `${base}/v2`, downloadHosts: [new URL(base).host], userAgent: 'test' }), indexed = [];
  for (const name of Object.keys(sides)) {
    await writeFile(path.join(mods, `${name}.jar`), jar(name));
    indexed.push({ kind: 'server', name: `${name}.jar`, source: { provider: 'modrinth', projectId: `${name}Proj`, versionId: `${name}Vers`, slug: name, title: name, versionNumber: '1', sha512: sha512(jar(name)), loader: 'fabric', gameVersion: '1.21.1' } });
  }
  await writeFile(path.join(mods, 'handmade.jar'), jar('handmade'));
  await writeModIndex(serverDir, { version: 1, target: { loader: 'fabric', gameVersion: '1.21.1' }, mods: indexed });
  const pack = async name => { const file = path.join(root, `${name}.mrpack`); await exportClientMrpack(serverDir, file, { serverName: 'Pack', client }); const entries = await readZip(file), index = JSON.parse(entries.find(e => e.name === 'modrinth.index.json').data); return { names: entries.map(e => e.name), client: Object.fromEntries(index.files.map(f => [path.basename(f.path, '.jar'), f.env.client])) }; };
  const online = await pack('online');
  assert.deepEqual(online.client, { both: 'required', choice: 'optional', serveronly: 'unsupported', unknown: 'required' });
  assert.ok(online.names.includes('server-overrides/mods/offsite.jar'), 'a bundled server-only mod is not given to players'); assert.ok(!online.names.includes('overrides/mods/offsite.jar'));
  assert.ok(online.names.includes('overrides/mods/handmade.jar'), 'a mod nobody knows stays in the pack');
  down = true; assert.equal((await pack('offline')).client.serveronly, 'required', 'without an answer from Modrinth the export still works');
});

test('a backup copy past the old ZIP limits opens again, in this app too', async t => {
  const root = await scratch(t, 'zip64-'), big = randomBytes(700_000), file = path.join(root, 'region.mca'), archive = path.join(root, 'copy.zip'); await writeFile(file, big);
  const expected = { size: big.length, hash: createHash('sha256').update(big).digest('hex') };
  // The 4 GB and large-file thresholds are lowered, so the big-archive format is used without writing gigabytes.
  await writeZip(archive, [{ name: 'a.txt', data: Buffer.from('hello') }, { name: 'world/region.mca', file, expected }, { name: 'z.txt', data: Buffer.from('last') }], { zip64At: 100_000, streamAt: 200_000 });
  assert.ok((await readFile(archive)).includes(Buffer.from([0x50, 0x4b, 6, 6])), 'has a Zip64 directory');
  const out = path.join(root, 'out'); await mkdir(out); await extractZip(archive, out); assert.deepEqual(await readFile(path.join(out, 'world', 'region.mca')), big); assert.equal(await readFile(path.join(out, 'z.txt'), 'utf8'), 'last');
  await writeFile(file, Buffer.concat([big.subarray(1), Buffer.from('x')]));
  await assert.rejects(writeZip(path.join(root, 'bad.zip'), [{ name: 'region.mca', file, expected }], { streamAt: 200_000 }), /integrity/i, 'a large damaged file is still noticed');
  assert.deepEqual((await readdir(root)).filter(name => /bad|tmp/.test(name)), []);
  const many = Array.from({ length: 65_540 }, (_, i) => ({ name: `f/${i}`, data: Buffer.alloc(0) })); await writeZip(path.join(root, 'many.zip'), many);
  assert.equal((await readFile(path.join(root, 'many.zip'))).includes(Buffer.from([0x50, 0x4b, 6, 6])), true, 'more than 65,535 files');
});
