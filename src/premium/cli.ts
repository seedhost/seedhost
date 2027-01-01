#!/usr/bin/env node
import { lstat, readFile } from 'node:fs/promises';
import { PremiumStore } from './store.js';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { accountEndpoint, type AccountEndpoint } from '../core/accounts.js';
import { PremiumService } from './server.js';
import type { PremiumAddonId } from './plans.js';
import { LocalDiskObjectStore, S3CompatObjectStore, type CloudObjectStore, type S3CompatConfig } from './storage.js';
import { DataBackups, restoreDataBackup, verifyRestoredWorlds, RECOVERY_HOLD } from './data-backup.js';
import { loadIdentity } from '../core/identity-store.js';
import { CloudHome } from '../cloud/cloud-home.js';
import { readGroupRegistry } from '../cloud/group-records.js';
import { CloudAddressRouter } from '../cloud/address-router.js';
import { createServerVault } from '../cloud/server-vault.js';
import { setPeerRouteFallback } from '../core/peer-transport.js';
import { directoryRouteFallback } from '../core/directory-relay.js';

const { values } = parseArgs({
  options: {
    root: { type: 'string' },
    host: { type: 'string' },
    port: { type: 'string' },
    'public-url': { type: 'string' },
    'account-config': { type: 'string' },
    'env-file': { type: 'string' },
    'tls-cert': { type: 'string' },
    'tls-key': { type: 'string' },
    'dev-mock': { type: 'boolean' },
    'restore-data-backup': { type: 'boolean' },
    'list-ai-holds': { type: 'boolean' },
    'settle-ai-hold': { type: 'string' },
    'confirmed-micro-usd': { type: 'string' },
    'service-stopped': { type: 'boolean' },
    'inventory-data-backups': { type: 'boolean' },
    'backup-key-list': { type: 'string' },
    'verify-restored-worlds': { type: 'boolean' },
  },
});

// Offline only: no environment file, account service, payment keys or listeners.
const settle = values['settle-ai-hold'], confirmed = values['confirmed-micro-usd'];
if (values['list-ai-holds'] || settle !== undefined || confirmed !== undefined || values['service-stopped']) {
  const listing = values['list-ai-holds'];
  const allowed = listing ? ['root', 'list-ai-holds'] : ['root', 'settle-ai-hold', 'confirmed-micro-usd', 'service-stopped'];
  if (!values.root || Object.keys(values).some(key => !allowed.includes(key))) throw new Error('Use an explicit --root and only one offline action.');
  if (!listing && (!settle || !values['service-stopped'] || !/^(0|[1-9][0-9]*)$/.test(confirmed ?? ''))) {
    throw new Error('After stopping Premium, use --service-stopped --settle-ai-hold <id> --confirmed-micro-usd <amount>.');
  }
  const root = path.resolve(values.root);
  if (!(await lstat(path.join(root, 'premium.sqlite'))).isFile()) throw new Error('Select an existing Premium database.');
  const store = new PremiumStore(root);
  await store.open();
  try {
    const holds = store.pendingAiRequests();
    if (listing) {
      await new Promise<void>(resolve => process.stdout.write(JSON.stringify(holds) + '\n', () => resolve()));
    } else {
      const hold = holds.find(item => item.id === settle);
      if (!hold) throw new Error('Unknown or already settled Engineer request.');
      const amount = Number(confirmed);
      if (!Number.isSafeInteger(amount) || amount > hold.amount) throw new Error('Confirmed amount exceeds the reservation.');
      store.settleAiBudget(hold.id, { spendMicroUsd: amount });
    }
  } finally { store.close(); }
  process.exit(0);
}

if (values['env-file']) {
  const raw = await readFile(path.resolve(values['env-file']), 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

const dataRoot = values.root ?? process.env.SEEDHOST_PREMIUM_ROOT;
if (!dataRoot) {
  throw new Error(
    'Usage: node dist/src/premium/cli.js --root <data dir> [--env-file .env] [--host 127.0.0.1] [--port 47650] [--public-url https://premium.seedhost.org] [--account-config <account-service.json>] [--tls-cert cert.pem --tls-key key.pem] [--dev-mock]',
  );
}

const port = Number(values.port ?? process.env.SEEDHOST_PREMIUM_PORT ?? 47650);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');

const accountConfigPath = values['account-config'] ?? process.env.SEEDHOST_ACCOUNT_CONFIG;
let accountCfg: AccountEndpoint | undefined;
if (accountConfigPath) {
  accountCfg = accountEndpoint(JSON.parse(await readFile(path.resolve(accountConfigPath), 'utf8')));
}

let tls: { cert: string; key: string } | undefined;
if (values['tls-cert'] || values['tls-key']) {
  if (!values['tls-cert'] || !values['tls-key']) throw new Error('Provide both --tls-cert and --tls-key');
  tls = {
    cert: await readFile(path.resolve(values['tls-cert']), 'utf8'),
    key: await readFile(path.resolve(values['tls-key']), 'utf8'),
  };
}

const priceIds: Partial<Record<PremiumAddonId, string>> = {};
if (process.env.STRIPE_PRICE_AGENT_STARTER) priceIds.agent_starter = process.env.STRIPE_PRICE_AGENT_STARTER;
if (process.env.STRIPE_PRICE_AGENT_PRO) priceIds.agent_pro = process.env.STRIPE_PRICE_AGENT_PRO;
if (process.env.STRIPE_PRICE_SYNC_15GB) priceIds.sync_15gb = process.env.STRIPE_PRICE_SYNC_15GB;
if (process.env.STRIPE_PRICE_SYNC_50GB) priceIds.sync_50gb = process.env.STRIPE_PRICE_SYNC_50GB;

const devMock = Boolean(values['dev-mock'] || process.env.SEEDHOST_PREMIUM_DEV_MOCK === '1');
const automaticTax = !['0', 'false', 'off'].includes(String(process.env.STRIPE_AUTOMATIC_TAX ?? 'true').trim().toLowerCase());

// Stripe recommends restricted (rk_) keys; they must get the same live/test handling as secret keys.
const stripeKeyMode = /^(?:sk|rk)_(live|test)_/.exec(process.env.STRIPE_SECRET_KEY ?? '')?.[1];
const liveBilling = stripeKeyMode === 'live';
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
const webhookConfigured = webhookSecret?.startsWith('whsec_') && !webhookSecret.includes('replace');
if (liveBilling && (devMock || !accountCfg || !webhookConfigured || !automaticTax)) {
  throw new Error('Live Stripe requires account authentication, a webhook signing secret, automatic tax and no demo mode.');
}

const publicBaseUrl = values['public-url'] ?? process.env.SEEDHOST_PREMIUM_PUBLIC_URL;
if (liveBilling) {
  const required = ['STRIPE_SECRET_KEY', 'STRIPE_PORTAL_CONFIGURATION', 'DEEPSEEK_API_KEY', 'S3_ENDPOINT',
    'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'];
  const missing = (value?: string) => !value?.trim() || /replace[_-]?(me|with)|<[^>]+>/i.test(value);
  if (required.some(name => missing(process.env[name])) || !process.env.STRIPE_PORTAL_CONFIGURATION?.startsWith('bpc_')
      || new Set(Object.values(priceIds)).size !== 4
      || Object.values(priceIds).some(id => !id.startsWith('price_') || missing(id))
      || !process.env.S3_ENDPOINT?.startsWith('https://') || !publicBaseUrl?.startsWith('https://')) {
    throw new Error('Live Stripe requires four configured prices, a billing portal, HTTPS public URL, DeepSeek and HTTPS object storage.');
  }
}

const s3: S3CompatConfig | undefined = process.env.S3_ENDPOINT && process.env.S3_BUCKET && process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY
  ? {
      endpoint: process.env.S3_ENDPOINT,
      bucket: process.env.S3_BUCKET,
      region: process.env.S3_REGION ?? 'auto',
      accessKeyId: process.env.S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
    }
  : undefined;

// Encrypted backups of the service's own records (Premium database + SeedHost Cloud group folders) go to the same
// object storage as the worlds, or to SEEDHOST_BACKUP_DIR (a second disk) when there is no object storage.
const backupKey = (process.env.SEEDHOST_BACKUP_KEY ?? process.env.SEEDHOST_CLOUD_VAULT_KEY)?.trim();
const backupStore: CloudObjectStore | undefined = s3 ? new S3CompatObjectStore(s3)
  : process.env.SEEDHOST_BACKUP_DIR ? new LocalDiskObjectStore(path.resolve(process.env.SEEDHOST_BACKUP_DIR)) : undefined;
if (backupKey && !/^[a-f0-9]{64}$/i.test(backupKey)) throw new Error('SEEDHOST_BACKUP_KEY must be 64 hex characters.');
if (liveBilling && (!backupStore || !backupKey)) throw new Error('Live Stripe requires server backups: set SEEDHOST_CLOUD_VAULT_KEY or SEEDHOST_BACKUP_KEY.');
/** A restored catalog is not a recovered world: read every file the records depend on. */
const restoreRoot = path.resolve(dataRoot);
const backupVault = process.env.SEEDHOST_CLOUD_VAULT_KEY ? createServerVault(process.env.SEEDHOST_CLOUD_VAULT_KEY) : undefined;
const verifyGroups = { vault: backupVault, requireCloudVault: true, requireCloudDevice: process.env.SEEDHOST_CLOUD_GROUPS === '1' };
async function reportRestoredWorlds(): Promise<boolean> {
  const worlds = s3 ? new S3CompatObjectStore(s3) : new LocalDiskObjectStore(path.join(restoreRoot, 'objects'));
  const { checked, missing } = await verifyRestoredWorlds(restoreRoot, worlds, backupVault);
  if (!missing.length) { console.log(`World files verified: ${checked} of ${checked} are present and intact.`); return true; }
  console.error(`NOT RECOVERED: ${missing.length} of ${checked} world files are missing or damaged. Keep the service stopped.`);
  for (const key of missing.slice(0, 20)) console.error('  ' + key);
  console.error(`${s3 ? 'Reconnect the matching object store' : 'Copy objects/ from the matching storage backup into the data folder'}, then run --verify-restored-worlds.`);
  return false;
}
const recoveryHold = async () => lstat(path.join(restoreRoot, RECOVERY_HOLD)).then(() => true, error => {
  if (error.code !== 'ENOENT') throw error;
  return false;
});
const review = `Keep the service stopped. Reconcile group ownership and pending cleanup before removing ${RECOVERY_HOLD}.`;
if (values['backup-key-list'] && !values['inventory-data-backups']) throw Error('Use --backup-key-list with --inventory-data-backups.');
if (values['inventory-data-backups']) {
  if (!backupStore || !backupKey) throw Error('Set the backup storage and key to inspect its archive inventory.');
  const keys = values['backup-key-list'] ? (await readFile(path.resolve(values['backup-key-list']), 'utf8')).split(/\r?\n/).filter(Boolean) : [];
  const reader = new DataBackups({ root: restoreRoot, store: backupStore, key: backupKey, paths: [] });
  const inventory = await reader.inventory(keys);
  if (!inventory.listed) console.error('Counts cover indexed, journaled and supplied keys only. Compare with a provider listing; do not delete unknown files.');
  console.log(JSON.stringify(inventory));
  process.exit(0);
}
if (values['verify-restored-worlds']) process.exit(await reportRestoredWorlds() ? 0 : 1);
if (values['restore-data-backup']) {
  if (!backupStore || !backupKey) throw new Error('Restoring needs the backup storage (S3_* or SEEDHOST_BACKUP_DIR) and the key it was made with.');
  const restored = await restoreDataBackup({ ...verifyGroups, requirePremiumDatabase: true, root: restoreRoot, store: backupStore, key: backupKey, materializeWorlds: true, reviewGroups: true });
  console.log(`Restored ${restored.files} files from ${restored.key}${restored.createdAt ? ` (made ${new Date(restored.createdAt).toISOString()})` : ''}. Checking the service records against world storage.`);
  console.log(s3
    ? 'Before serving players, reconnect the matching object store and verify the world files for this restore point.'
    : 'Keep objects/ with these records. Verify world files before serving players; older archives may need a matching storage backup.');
  if (await recoveryHold()) console.log(review);
  // Records restored is not worlds recovered: the exit code says which one happened.
  process.exit(await reportRestoredWorlds() ? 0 : 2);
}

if (await recoveryHold()) throw new Error(review);

// SeedHost Cloud keeps groups online (docs/cloud-groups.md). Off unless explicitly enabled.
let cloud: CloudHome | undefined;
let router: CloudAddressRouter | undefined;
const cloudSuffix = (process.env.CLOUD_ADDRESS_SUFFIX ?? 'play.seedhost.org').trim().toLowerCase();
if (process.env.SEEDHOST_CLOUD_GROUPS === '1') {
  if (!backupVault) throw new Error('SeedHost Cloud needs SEEDHOST_CLOUD_VAULT_KEY (64 hex characters) in the environment file.');
  if (liveBilling && !s3) throw new Error('SeedHost Cloud with live billing keeps worlds in object storage; configure S3_*.');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(cloudSuffix)) throw new Error('Invalid CLOUD_ADDRESS_SUFFIX');
  // Owners' groups live behind home NAT: reach them (and let them reach us) through the account directory splice,
  // end-to-end pinned TLS, exactly as the desktop app does.
  if (accountCfg) setPeerRouteFallback(directoryRouteFallback(accountCfg));
  const vault = backupVault;
  const cloudRoot = path.join(path.resolve(dataRoot), 'cloud');
  const existing = await readGroupRegistry(cloudRoot);
  const identity = await loadIdentity(path.join(cloudRoot, 'device'), vault, { requireExisting: existing !== null });
  cloud = new CloudHome(cloudRoot, {
    identity, vault, suffix: cloudSuffix, deviceName: 'SeedHost Cloud',
    ...(accountCfg ? { directory: accountCfg } : {}),
    ...(s3 ? { objectStore: new S3CompatObjectStore(s3) } : {}),
    log: line => console.log('[cloud] ' + line),
  });
  await cloud.open();
}

const service = new PremiumService({
  // Test Checkout must not launch the user's installed protocol handler. The isolated app polls instead.
  autoOpenDesktop: stripeKeyMode !== 'test',
  root: path.resolve(dataRoot),
  host: values.host ?? process.env.SEEDHOST_PREMIUM_HOST ?? '127.0.0.1',
  port,
  publicBaseUrl,
  tls,
  devMock,
  accountEndpoint: accountCfg,
  stripe: process.env.STRIPE_SECRET_KEY
    ? {
        secretKey: process.env.STRIPE_SECRET_KEY,
        webhookSecret: webhookConfigured ? webhookSecret : undefined,
        portalConfiguration: process.env.STRIPE_PORTAL_CONFIGURATION,
        automaticTax,
        priceIds,
      }
    : undefined,
  s3,
  ...(cloud ? { cloud } : {}),
  deepseek: {
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseUrl: process.env.DEEPSEEK_BASE_URL,
    model: process.env.DEEPSEEK_MODEL,
    devMock,
  },
});

const listening = await service.start();
let cloudInfo: Record<string, unknown> | undefined;
if (cloud) {
  const home = cloud;
  router = new CloudAddressRouter({ suffix: cloudSuffix, resolve: label => home.resolve(label) });
  const gamePort = Number(process.env.CLOUD_GAME_PORT ?? 25565);
  if (!Number.isInteger(gamePort) || gamePort < 0 || gamePort > 65535) throw new Error('Invalid CLOUD_GAME_PORT');
  const game = await router.listen({ host: process.env.CLOUD_GAME_HOST ?? '0.0.0.0', port: gamePort });
  cloudInfo = { device: home.fingerprint, suffix: cloudSuffix, gamePort: game.port, storage: s3 ? 'object-storage' : 'server-disk' };
}
let backups: DataBackups | undefined;
if (backupStore && backupKey) {
  const interval = Number(process.env.SEEDHOST_BACKUP_INTERVAL_MS ?? 10 * 60_000);
  backups = new DataBackups({ root: path.resolve(dataRoot), paths: ['premium.sqlite', 'cloud'], store: backupStore, key: backupKey,
    ...verifyGroups, intervalMs: Number.isFinite(interval) && interval >= 100 ? interval : 10 * 60_000, log: line => console.log('[backup] ' + line) });
  backups.start();
}
console.log('PREMIUM_SERVICE=' + JSON.stringify({
  ...listening,
  backups: backups ? (s3 ? 'object-storage' : 'server-disk') : 'off',
  devMock,
  stripeMode: stripeKeyMode ?? 'unconfigured',
  automaticTax,
  ...(cloudInfo ? { cloud: cloudInfo } : {}),
}));

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await router?.close();
  await service.close();
  await cloud?.close();
  // One last backup so a planned shutdown never loses the newest records.
  await Promise.race([backups?.backupNow().catch(error => console.error('[backup] Final backup failed: ' + (error as Error).message)), new Promise(r => setTimeout(r, 30_000))]);
  await backups?.close();
  process.exit(0);
};
process.once('SIGTERM', () => void stop());
process.once('SIGINT', () => void stop());
