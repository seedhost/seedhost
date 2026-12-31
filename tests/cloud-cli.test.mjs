import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createServerVault } from '../dist/src/cloud/server-vault.js';

// The Premium launcher runs SeedHost Cloud (docs/cloud-groups.md) when SEEDHOST_CLOUD_GROUPS=1: a stable device
// identity locked with the server's own key, and the public Minecraft address router. Loopback only.
async function launch(t, root, extra) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(STRIPE_|SEEDHOST_|DEEPSEEK_|S3_|CLOUD_)/.test(k)));
  const cli = fileURLToPath(new URL('../dist/src/premium/cli.js', import.meta.url));
  const child = spawn(process.execPath, [cli, '--root', root, '--host', '127.0.0.1', '--port', '0'], { env: { ...env, STRIPE_SECRET_KEY: 'sk_test_' + randomUUID(), ...extra } });
  const closed = once(child, 'close');
  t.after(async () => { if (child.exitCode === null) child.kill(); await closed; });
  let stderr = '';
  child.stderr.on('data', b => { stderr += b; });
  let out = '';
  const line = await new Promise(resolve => {
    child.stdout.on('data', b => { out += b; const m = /PREMIUM_SERVICE=(.*)\n/.exec(out); if (m) resolve(m[1]); });
    closed.then(() => resolve(''));
  });
  return { stderr, info: line ? JSON.parse(line) : null, stop: async () => { child.kill(); await closed; } };
}
async function tempRoot(t) {
  const root = await mkdtemp(join(process.env.TMPDIR, 'cloud-cli-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}
const varint = v => { const o = []; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; o.push(b); } while (v); return Buffer.from(o); };
const str = s => { const d = Buffer.from(s, 'utf8'); return Buffer.concat([varint(d.length), d]); };
const packet = (id, body) => { const p = Buffer.concat([varint(id), body]); return Buffer.concat([varint(p.length), p]); };

test('the server key store round-trips, refuses tampering and a different key', () => {
  const key = randomBytes(32).toString('hex');
  const vault = createServerVault(key);
  const sealed = vault.encrypt('-----BEGIN PRIVATE KEY-----');
  assert.ok(!sealed.toString('latin1').includes('PRIVATE KEY'));
  assert.equal(vault.decrypt(sealed), '-----BEGIN PRIVATE KEY-----');
  const bad = Buffer.from(sealed); bad[bad.length - 1] ^= 1;
  assert.throws(() => vault.decrypt(bad));
  assert.throws(() => createServerVault(randomBytes(32).toString('hex')).decrypt(sealed));
  assert.throws(() => createServerVault('short'), /64 hex/);
});

test('SeedHost Cloud refuses to start without its key, then runs with a stable device and a working address router', async (t) => {
  const root = await tempRoot(t);
  const missing = await launch(t, root, { SEEDHOST_CLOUD_GROUPS: '1', CLOUD_GAME_PORT: '0' });
  assert.equal(missing.info, null);
  assert.match(missing.stderr, /SEEDHOST_CLOUD_VAULT_KEY/);
  const key = randomBytes(32).toString('hex');
  const env = { SEEDHOST_CLOUD_GROUPS: '1', SEEDHOST_CLOUD_VAULT_KEY: key, CLOUD_GAME_HOST: '127.0.0.1', CLOUD_GAME_PORT: '0' };
  const first = await launch(t, root, env);
  assert.ok(first.info, first.stderr);
  assert.match(first.info.cloud.device, /^[a-f0-9]{64}$/);
  assert.equal(first.info.cloud.suffix, 'play.seedhost.org');
  assert.ok(first.info.cloud.gamePort > 0);
  // A player typing an address nobody has gets a Minecraft answer from the router.
  const socket = net.connect(first.info.cloud.gamePort, '127.0.0.1');
  socket.write(Buffer.concat([packet(0, Buffer.concat([varint(767), str('nobody.play.seedhost.org'), Buffer.from([0x63, 0xdd]), varint(1)])), packet(0, Buffer.alloc(0))]));
  let reply = '';
  await new Promise(resolve => { socket.on('data', d => { reply += d.toString('latin1'); if (reply.includes('description')) resolve(); }); socket.on('close', resolve); setTimeout(resolve, 3000); });
  socket.destroy();
  assert.match(reply, /No SeedHost world/);
  // The device key never touches disk in plain text, and the same identity comes back after a restart.
  for (const name of await readdir(join(root, 'cloud', 'device'))) assert.doesNotMatch(await readFile(join(root, 'cloud', 'device', name), 'latin1'), /PRIVATE KEY/);
  await first.stop();
  const second = await launch(t, root, env);
  assert.equal(second.info.cloud.device, first.info.cloud.device);
  await second.stop();
  const wrongKey = await launch(t, root, { ...env, SEEDHOST_CLOUD_VAULT_KEY: randomBytes(32).toString('hex') });
  assert.equal(wrongKey.info, null, 'a different key never silently creates a new identity');
});

test('live billing with SeedHost Cloud requires object storage for the worlds', async (t) => {
  const root = await tempRoot(t);
  const config = {
    STRIPE_SECRET_KEY: 'sk_live_' + randomUUID(), STRIPE_WEBHOOK_SECRET: 'whsec_' + randomUUID(),
    SEEDHOST_PREMIUM_PUBLIC_URL: 'https://premium.seedhost.org', SEEDHOST_ACCOUNT_CONFIG: 'apps/desktop/public-account-service.json',
    STRIPE_PORTAL_CONFIGURATION: 'bpc_fixture', STRIPE_PRICE_AGENT_STARTER: 'price_a', STRIPE_PRICE_AGENT_PRO: 'price_b',
    STRIPE_PRICE_SYNC_15GB: 'price_c', STRIPE_PRICE_SYNC_50GB: 'price_d', DEEPSEEK_API_KEY: randomUUID(),
    S3_ENDPOINT: 'https://example.org', S3_BUCKET: 'fixture', S3_ACCESS_KEY_ID: randomUUID(), S3_SECRET_ACCESS_KEY: randomUUID(),
    SEEDHOST_CLOUD_GROUPS: '1', SEEDHOST_CLOUD_VAULT_KEY: randomBytes(32).toString('hex'), CLOUD_GAME_HOST: '127.0.0.1', CLOUD_GAME_PORT: '0',
  };
  const live = await launch(t, root, config);
  assert.ok(live.info, live.stderr);
  assert.equal(live.info.cloud.storage, 'object-storage');
  await live.stop();
  const noBucket = await launch(t, root, { ...config, S3_BUCKET: '' });
  assert.equal(noBucket.info, null);
});

test('the cloud service reaches owners\' groups on other networks through the account directory, like the desktop app', async () => {
  // Without the fallback, a takeover only works when the owner's group is directly reachable from the server
  // (same machine or VPN). Real homes are behind NAT: the app and the cloud both use the directory splice.
  const cli = await readFile(fileURLToPath(new URL('../src/premium/cli.ts', import.meta.url)), 'utf8');
  const main = await readFile(fileURLToPath(new URL('../apps/desktop/main.ts', import.meta.url)), 'utf8');
  assert.match(main, /setPeerRouteFallback\(accountConfig\?directoryRouteFallback\(accountConfig\):undefined\)/);
  assert.match(cli, /setPeerRouteFallback\(directoryRouteFallback\(accountCfg\)\)/);
  assert.ok(cli.indexOf('setPeerRouteFallback(') < cli.indexOf('await cloud.open()'), 'set before groups are served or taken over');
});

test('the service backs up its records on its own, and --restore-data-backup rebuilds a lost server folder', async (t) => {
  const root = await tempRoot(t);
  const backupDir = await tempRoot(t);
  const key = randomBytes(32).toString('hex');
  const env = { SEEDHOST_CLOUD_GROUPS: '1', SEEDHOST_CLOUD_VAULT_KEY: key, CLOUD_GAME_HOST: '127.0.0.1', CLOUD_GAME_PORT: '0',
    SEEDHOST_BACKUP_DIR: backupDir, SEEDHOST_BACKUP_INTERVAL_MS: '300' };
  const running = await launch(t, root, env);
  assert.ok(running.info, running.stderr);
  assert.equal(running.info.backups, 'server-disk');
  const latestFile = join(backupDir, 'backups', 'server-data', 'latest.json');
  for (let i = 0; i < 100 && !(await readFile(latestFile).catch(() => null)); i++) await new Promise(r => setTimeout(r, 100));
  const latest = JSON.parse(await readFile(latestFile, 'utf8'));
  assert.match(latest.key, /^backups\/server-data\/.+\.shb$/);
  await running.stop();
  const device = running.info.cloud.device;

  const fresh = join(await tempRoot(t), 'data');
  const cli = fileURLToPath(new URL('../dist/src/premium/cli.js', import.meta.url));
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(STRIPE_|SEEDHOST_|DEEPSEEK_|S3_|CLOUD_)/.test(k)));
  const restore = async (target) => {
    const child = spawn(process.execPath, [cli, '--root', target, '--restore-data-backup'], { env: { ...base, ...env } });
    let out = ''; child.stdout.on('data', b => { out += b; }); child.stderr.on('data', b => { out += b; });
    const [code] = await once(child, 'close');
    return { code, out };
  };
  const done = await restore(fresh);
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /Restored \d+ files/);
  assert.match(done.out, /service records/i);
  assert.match(done.out, /objects[\\/]/i, 'name the separate backup the operator still has to restore');
  assert.match(done.out, /verif.*world/i);
  assert.doesNotMatch(done.out, /start the service normally now/i);
  const again = await restore(fresh);
  assert.notEqual(again.code, 0);
  assert.match(again.out, /already has server data/);
  const back = await launch(t, fresh, { ...env, SEEDHOST_BACKUP_INTERVAL_MS: '600000' });
  assert.ok(back.info, back.stderr);
  assert.equal(back.info.cloud.device, device, 'the same SeedHost Cloud device, so groups and members still recognise it');
  await back.stop();
});
