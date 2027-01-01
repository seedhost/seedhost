// Real Chromium renderer, disposable state and a controllable IPC bridge. No payment or provider traffic.
import { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { getPremiumCatalog, quoteModularSelection } from '../dist/src/premium/plans.js';

let browser;
before(async () => { browser = await chromium.launch({ headless: true,
  executablePath: existsSync(chromium.executablePath()) ? chromium.executablePath() : '/usr/bin/chromium' }); });
after(async () => { await browser?.close(); });

export const gib = 1024 ** 3;
export const worldId = 'a'.repeat(32);
export function plan(agent = 'agent_starter', cloudSync = 'sync_15gb', changes = {}) {
  const q = quoteModularSelection({ agent, cloudSync });
  const username = changes.username ?? 'river', active = q.entitlements.active;
  const budget = q.entitlements.agentBudgetMicroUsd;
  const usage = { periodYm: new Date().toISOString().slice(0, 7), messagesUsed: budget ? 6 : 0, tokensUsed: budget ? 9000 : 0,
    spendMicroUsd: budget * .2, reservedMicroUsd: budget * .1, availableMicroUsd: budget * .7,
    budgetMicroUsd: budget, budgetPercentUsed: budget ? 20 : 0 };
  const quota = q.entitlements.cloudSyncQuotaBytes;
  return { account: { signedIn: true, username }, signedIn: true, autoSyncOnStop: false, catalog: structuredClone(getPremiumCatalog()),
    subscription: { username, status: active ? 'active' : 'none', selection: q.selection, monthlyCents: q.totalCents,
      formattedMonthly: q.formattedMonthly, hasStripeCustomer: active, hasActiveSubscription: active,
      cancelAtPeriodEnd: false, currentPeriodEnd: active ? Date.now() + 864000000 : null,
      entitlements: q.entitlements, aiUsage: usage, cloudSync: { usedBytes: quota ? 5 * gib : 0, soloBytes: quota ? 3 * gib : 0,
        groupBytes: quota ? 2 * gib : 0, groupsAvailable: true, quotaBytes: quota, snapshotCount: quota ? 2 : 0 }, ...changes } };
}

export const tick = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
export const calls = (page, name) => page.evaluate(name => window.premiumTest.calls.filter(c => c.method === name).map(c => c.payload), name);
export const hold = (page, name) => page.evaluate(name => { window.premiumTest.held.add(name); }, name);
export const release = (page, name) => page.evaluate(name => window.premiumTest.release(name), name);
export const emit = (page, event) => page.evaluate(event => window.premiumTest.emit(event), event);
export async function respond(page, values) {
  await page.evaluate(values => { Object.assign(window.premiumTest.values, values); }, values);
}
export async function changeStatus(page, status) {
  await respond(page, { premiumStatus: status });
  await page.evaluate(() => window.seedPremium.refresh());
  await tick(page);
}
export async function openShop(t, status = plan(), options = {}) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  t.after(async () => { await page.close(); assert.deepEqual(errors, [], 'renderer errors'); });
  await page.route(/^https?:/, route => { errors.push('unexpected network request'); return route.abort(); });
  const server = { id: worldId, name: 'Moss hollow', state: 'offline', game: 'minecraft', serverDir: '/fixture/world',
    storeDir: '/fixture/store', snapshotId: 'f'.repeat(64), ownership: { state: 'owned', owner: 'd'.repeat(64) },
    profile: { executable: 'fixture', args: ['-Xmx2048M', '-jar', 'server.jar'] }, mods: { server: [], client: [] },
    modTarget: { loader: 'fabric', gameVersion: '1.21.1' }, ...options.server };
  const state = { version: 'test', deviceId: 'd'.repeat(64), server, system: { totalMemoryMiB: 8192 },
    servers: [{ ...server, active: true, configured: true }], peers: [], settings: {}, relay: null, logs: [],
    onboarding: { version: 1, step: 'ready', dismissed: true, completed: true, skipped: [], draft: {} },
    gateway: { enabled: false, localPort: 25565, state: 'off', detail: '' } };
  const values = { getState: state, accountStatus: { configured: false, signedIn: false, online: false },
    listSnapshots: [], accountRequests: [], accountFriends: [], accountFriendRequests: [], discoverJava: [],
    premiumStatus: status, cloudSyncList: { ...status.subscription?.cloudSync, entitled: true, snapshots: [] },
    agentHelperState: { messages: [], quota: null, pendingProposals: [], autoApproveSafeFixes: false }, ...options.values };
  await page.addInitScript(values => {
    const listeners = new Set(), waits = new Map();
    const f = window.premiumTest = { values, errors: {}, calls: [], held: new Set(),
      emit(event) { for (const fn of listeners) fn(structuredClone(event)); },
      release(name) { f.held.delete(name); for (const done of waits.get(name) ?? []) done(); waits.delete(name); },
    };
    window.seedhost = {
      onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      async call(method, payload) {
        f.calls.push({ method, payload: structuredClone(payload ?? null) });
        if (f.held.has(method)) await new Promise(done => {
          if (!waits.has(method)) waits.set(method, []);
          waits.get(method).push(done);
        });
        if (f.errors[method]) throw new Error(f.errors[method]);
        return structuredClone(f.values[method]);
      },
    };
  }, values);
  await page.goto(new URL('../apps/desktop/index.html', import.meta.url).href);
  await page.waitForFunction(() => document.querySelector('#splash').hidden);
  await page.locator('#premium-tab').click();
  await tick(page);
  return page;
}
