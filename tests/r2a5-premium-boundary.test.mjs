import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { getPremiumCatalog } from '../dist/src/premium/plans.js';

// Execute the complete renderer module. No browser, payment service, provider or live account.
const script = await readFile(new URL('../apps/desktop/premium.js', import.meta.url), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
class Element {
  handlers = new Map(); children = []; dataset = {}; value = ''; hidden = false; disabled = false; open = false;
  classList = { toggle() {}, add() {}, remove() {} };
  append(...children) { for (const child of children) { child.parentElement = this; this.children.push(child); } }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  addEventListener(name, handler) { this.handlers.set(name, handler); }
  emit(type, detail) { return this.handlers.get(type)?.({ detail, currentTarget: this, target: this, preventDefault() {} }); }
  click() { if (!this.disabled) return this.emit('click'); }
  setAttribute() {}
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; this.emit('close'); }
  set textContent(value) { this.text = value; this.children = []; }
  get textContent() { return (this.text ?? '') + this.children.map(child => child.textContent).join(''); }
}
function status(username, { offline = false, active = true } = {}) {
  const signedIn = Boolean(username) && !offline;
  const agent = active ? 'agent_starter' : 'none';
  return { signedIn, account: { signedIn: Boolean(username), username }, catalog: getPremiumCatalog(), subscription: signedIn ? {
    username, selection: { agent, cloudSync: 'none' }, hasStripeCustomer: true, hasActiveSubscription: active,
    status: active ? 'active' : 'none', entitlements: { active, agentTier: agent }, formattedMonthly: 'fixture',
  } : null };
}
const world = (id, snapshotId = 'r1') => ({ server: { id, name: id, snapshotId, serverDir: id, state: 'offline' } });
const history = content => ({ autoApproveSafeFixes: true, quota: null, messages: [{ role: 'user', content }], pendingProposals: [] });
async function ui() {
  const window = new Element(), chat = new Element();
  const ids = 'agent-approve-all-safe-btn agent-reset-btn agent-prompt-input agent-helper-drawer agent-composer-form agent-auto-approve-toggle agent-messages engineer-tab engineer-panel premium-signed-in-user premium-account-pill premium-account-toggle-btn premium-portal-btn premium-checkout-btn premium-checkout-pending premium-refresh-btn premium-plan-badge premium-account-panel agent-paywall-card agent-chat-body error-ask-ai error-text cloud-sync-list cloud-sync-note cloud-sync-passphrase cloud-backups-dialog cloud-sync-auto-toggle cloud-sync-upload-btn modular-agent-tiers';
  const nodes = Object.fromEntries(ids.split(' ').map(id => [id, new Element()]));
  const $ = id => nodes[id] ?? null;
  $('agent-helper-drawer').append(chat);
  $('engineer-tab').hidden = true;
  $('premium-checkout-pending').hidden = true;
  const document = { getElementById: $, querySelector: sel => sel === '.agent-drawer-inner' ? chat : null, querySelectorAll: () => [],
    createElement: () => new Element(), createTextNode: textContent => ({ textContent }) };
  const calls = [], toasts = [], timers = new Set();
  const replies = {
    premiumStatus: () => status('alice'), agentHelperState: () => history('Alice chat'),
    cloudSyncList: () => ({ entitled: true, snapshots: [{ id: 's1', serverName: 'Alice backup', createdAt: 1 }] }),
  };
  let page = 'premium', event;
  window.seedNav = { current: () => page, select: name => { page = name; } };
  window.seedToast = (msg, kind) => toasts.push({ msg, kind });
  window.dispatchEvent = ev => window.emit(ev.type, ev.detail);
  window.seedhost = { onEvent(fn) { event = fn; }, async call(method, args) {
    calls.push({ method, args: structuredClone(args) });
    return replies[method]?.(args);
  } };
  vm.runInNewContext(script, { window, document, CustomEvent,
    setInterval(fn) { timers.add(fn); return fn; }, clearInterval(fn) { timers.delete(fn); } });
  await flush();
  window.emit('seedhost-state-read', world('A'));
  assert.match($('premium-account-pill').textContent, /alice/);
  return { window, $, calls, replies, toasts, timers, event, count: method => calls.filter(call => call.method === method).length };
}

test('actual sign-out event immediately clears Premium, cloud and Engineer before status responds', async () => {
  const { window, $, replies, count } = await ui();
  window.seedPremium.openTab('sync');
  window.seedPremium.openAgent();
  await flush();
  assert.match($('agent-messages').textContent, /Alice chat/);
  assert.match($('cloud-sync-list').textContent, /Alice backup/);
  $('agent-prompt-input').value = 'private draft';
  $('cloud-sync-note').value = 'private note';
  const gate = Promise.withResolvers();
  replies.premiumStatus = () => gate.promise;
  // accounts.js emits this on logout, not the general account-changed event.
  window.emit('seedhost-premium-account');
  assert.doesNotMatch($('premium-account-pill').textContent, /alice/);
  assert.doesNotMatch($('agent-messages').textContent, /Alice chat/);
  assert.doesNotMatch($('cloud-sync-list').textContent, /Alice backup/);
  assert.equal($('agent-prompt-input').value, '');
  assert.equal($('cloud-sync-note').value, '');
  assert.equal($('agent-auto-approve-toggle').checked, false);
  $('premium-portal-btn').click();
  assert.equal(count('premiumPortal'), 0);
  gate.resolve(status(null));
  await flush();
  assert.equal($('engineer-tab').hidden, true);
});

test('an offline second user cannot inherit Engineer ownership or a late chat response', async () => {
  const { window, $, replies, count } = await ui();
  assert.equal($('engineer-tab').hidden, false);
  const gate = Promise.withResolvers();
  replies.agentHelperState = () => gate.promise;
  window.seedNav.select('engineer');
  window.emit('seedhost-page-changed');
  assert.equal(count('agentHelperState'), 1);
  $('agent-prompt-input').value = 'Alice only';
  replies.premiumStatus = () => status('bob', { offline: true });
  window.emit('seedhost-account-changed');
  await flush();
  gate.resolve(history('Alice private history'));
  await flush();
  assert.match($('premium-account-pill').textContent, /bob/);
  assert.equal($('engineer-tab').hidden, true);
  assert.equal($('agent-prompt-input').value, '');
  assert.doesNotMatch($('agent-messages').textContent, /Alice private/);
});

test('same-user offline refresh retains the Engineer tab and unsent draft', async () => {
  const { window, $, replies } = await ui();
  $('agent-prompt-input').value = 'my draft';
  replies.premiumStatus = () => status('alice', { offline: true });
  window.seedPremium.refresh();
  await flush();
  assert.equal($('engineer-tab').hidden, false);
  assert.equal($('agent-prompt-input').value, 'my draft');
});

test('switching between two entitled accounts removes previous messages and authority without moving the chat', async () => {
  const { window, $, replies } = await ui();
  window.seedPremium.openAgent();
  await flush();
  assert.match($('agent-messages').textContent, /Alice chat/);
  assert.equal($('agent-auto-approve-toggle').checked, true);
  $('agent-prompt-input').value = 'Alice private draft';
  replies.premiumStatus = () => status('bob');
  window.seedPremium.refresh();
  await flush();
  assert.match($('premium-account-pill').textContent, /bob/);
  assert.equal($('engineer-tab').hidden, false);
  assert.doesNotMatch($('agent-messages').textContent, /Alice chat/);
  assert.equal($('agent-chat-body').hidden, false);
  assert.equal($('agent-auto-approve-toggle').checked, false);
  assert.equal($('agent-prompt-input').value, '');
});

for (const change of ['same target', 'other world', 'changed revision', 'switch back', 'account']) {
  test(`Ask about this error cancels a stale automatic prompt: ${change}`, async () => {
    const { window, $, replies, calls } = await ui();
    const gate = Promise.withResolvers();
    replies.agentHelperState = () => gate.promise;
    $('error-text').textContent = 'world A marker';
    $('error-ask-ai').click();
    await flush();
    assert.equal(calls.at(-1).method, 'agentHelperState');
    if (change === 'other world' || change === 'switch back') window.emit('seedhost-state-read', world('B'));
    if (change === 'changed revision') window.emit('seedhost-state-read', world('A', 'r2'));
    if (change === 'switch back' || change === 'same target') window.emit('seedhost-state-read', world('A'));
    if (change === 'account') {
      replies.premiumStatus = () => status('bob');
      window.emit('seedhost-account-changed');
      await flush();
    }
    gate.resolve(history('old request'));
    await flush();
    const sent = calls.filter(call => call.method === 'agentHelperSend');
    assert.equal(sent.length, change === 'same target' ? 1 : 0);
    if (sent.length) assert.match(sent[0].args.prompt, /world A marker/);
  });
}

const checkout = { mode: 'stripe', checkoutUrl: 'https://example.invalid/test', sessionId: 'cs_test_new_0000' };
function pickPlan($) {
  const pro = $('modular-agent-tiers').children.find(button => button.dataset.tier === 'agent_pro');
  pro.click();
  assert.equal($('premium-checkout-btn').disabled, false);
}

test('a delayed checkout answer cannot start verification under another account', async () => {
  const { window, $, replies, timers, count } = await ui();
  const gate = Promise.withResolvers();
  replies.premiumCheckout = () => gate.promise;
  pickPlan($);
  $('premium-checkout-btn').click();
  assert.equal(count('premiumCheckout'), 1);
  replies.premiumStatus = () => status('bob');
  window.emit('seedhost-account-changed');
  await flush();
  gate.resolve(checkout);
  await flush();
  window.emit('focus');
  assert.equal(count('premiumVerifyCheckout'), 0);
  assert.equal(timers.size, 0);
  assert.equal($('premium-checkout-pending').hidden, true);
});

for (const challenge of ['switch', 'offline', 'ordinary change']) {
  test(`a pending portal status check does not claim false success: ${challenge}`, async () => {
    const { window, $, replies, timers, toasts } = await ui();
    replies.premiumPortal = () => ({ portalUrl: 'https://example.invalid/portal' });
    $('premium-portal-btn').click();
    await flush();
    assert.equal(timers.size, 1);
    const gate = Promise.withResolvers();
    replies.premiumStatus = () => gate.promise;
    window.emit('focus');
    if (challenge === 'switch') {
      replies.premiumStatus = () => status('bob');
      window.emit('seedhost-account-changed');
      await flush();
      assert.match($('premium-account-pill').textContent, /bob/);
    }
    gate.resolve(status('alice', { active: false, offline: challenge === 'offline' }));
    await flush();
    assert.match($('premium-account-pill').textContent, challenge === 'switch' ? /bob/ : /alice/);
    assert.equal(toasts.some(item => item.kind === 'success'), challenge === 'ordinary change');
    assert.equal(timers.size, challenge === 'offline' ? 1 : 0);
  });
}

test('a stale browser return cannot cancel the current checkout', async () => {
  const { $, replies, timers, event, count } = await ui();
  replies.premiumCheckout = () => checkout;
  pickPlan($);
  $('premium-checkout-btn').click();
  await flush();
  assert.equal(timers.size, 1);
  event({ type: 'premium-return', status: 'canceled', sessionId: 'cs_test_old_1234' });
  assert.equal(timers.size, 1);
  event({ type: 'premium-return', status: 'success', sessionId: 'cs_test_old_1234' });
  assert.equal(count('premiumVerifyCheckout'), 0);
  event({ type: 'premium-return', status: 'canceled', sessionId: checkout.sessionId });
  assert.equal(timers.size, 0);
});

test('a late checkout verification cannot mark a different user active', async () => {
  const { window, $, replies, toasts, count } = await ui();
  const gate = Promise.withResolvers();
  replies.premiumCheckout = () => checkout;
  replies.premiumVerifyCheckout = () => gate.promise;
  pickPlan($);
  $('premium-checkout-btn').click();
  await flush();
  window.emit('focus');
  assert.equal(count('premiumVerifyCheckout'), 1);
  replies.premiumStatus = () => status('bob', { active: false });
  window.emit('seedhost-account-changed');
  await flush();
  gate.resolve({ synced: true, subscription: status('alice').subscription });
  await flush();
  assert.match($('premium-account-pill').textContent, /bob/);
  assert.equal(toasts.some(item => item.kind === 'success'), false);
});

test('a pending identity lookup blocks the old plan and portal actions', async () => {
  const { window, $, replies, count } = await ui();
  const gate = Promise.withResolvers();
  replies.premiumStatus = () => gate.promise;
  pickPlan($);
  window.emit('seedhost-account-changed');
  $('premium-checkout-btn').click();
  await flush();
  $('premium-portal-btn').click();
  gate.resolve(status('bob'));
  await flush();
  assert.equal(count('premiumCheckout'), 0);
  assert.equal(count('premiumPortal'), 0);
  assert.match($('premium-account-pill').textContent, /bob/);
});

test('verified checkout for the current user still finishes once after overlapping focus checks', async () => {
  const { window, $, replies, timers, toasts } = await ui();
  replies.premiumCheckout = () => checkout;
  const gate = Promise.withResolvers();
  replies.premiumVerifyCheckout = () => gate.promise;
  pickPlan($);
  $('premium-checkout-btn').click();
  await flush();
  window.emit('focus');
  window.emit('focus');
  gate.resolve({ synced: true, subscription: status('alice').subscription });
  await flush();
  assert.equal(timers.size, 0);
  assert.equal(toasts.filter(item => item.kind === 'success').length, 1);
});

for (const endpoint of ['premiumCheckout', 'premiumPortal']) {
  test(`a missing browser handoff URL is not reported as opened: ${endpoint}`, async () => {
    const { $, replies, count, timers, toasts } = await ui();
    replies[endpoint] = () => endpoint === 'premiumPortal' ? { portalUrl: null } : { mode: 'stripe' };
    pickPlan($);
    $(endpoint === 'premiumPortal' ? 'premium-portal-btn' : 'premium-checkout-btn').click();
    await flush();
    assert.equal(count(endpoint), 1);
    assert.equal(timers.size, 0);
    assert.equal(toasts.at(-1).kind, 'error');
  });
}

test('sign-out during Approve all stops the remaining actions and suppresses the old result', async () => {
  const { window, $, replies, count, toasts } = await ui();
  const gate = Promise.withResolvers();
  replies.agentHelperState = () => ({ ...history('Alice'), pendingProposals: ['one', 'two'].map(id => ({ id, status: 'pending', risk: 'safe' })) });
  replies.agentHelperApprove = () => gate.promise;
  window.seedPremium.openAgent();
  await flush();
  $('agent-approve-all-safe-btn').click();
  assert.equal(count('agentHelperApprove'), 1);
  replies.premiumStatus = () => status(null);
  window.emit('seedhost-premium-account');
  await flush();
  gate.resolve({ status: 'applied' });
  await flush();
  assert.equal(count('agentHelperApprove'), 1);
  assert.equal(toasts.length, 0);
});

for (const fail of [false, true]) {
  test(`sign-out discards a late Engineer send result (failed: ${fail})`, async () => {
    const { window, $, replies, count, toasts } = await ui();
    const gate = Promise.withResolvers();
    replies.agentHelperSend = () => gate.promise;
    $('agent-prompt-input').value = 'Alice draft';
    $('agent-composer-form').emit('submit');
    assert.equal(count('agentHelperSend'), 1);
    assert.match($('agent-messages').textContent, /Alice draft/);
    replies.premiumStatus = () => status('bob');
    window.emit('seedhost-premium-account');
    await flush();
    if (fail) gate.reject(new Error('Alice private problem'));
    else gate.resolve({});
    await flush();
    assert.doesNotMatch($('agent-messages').textContent, /Alice/);
    assert.equal(count('agentHelperState'), 0, 'do not reload a new user from the previous send');
    assert.equal(toasts.length, 0, 'do not leak the previous error');
  });
}

test('a later chat refresh wins over a delayed older read', async () => {
  const { window, $, replies } = await ui();
  const gate = Promise.withResolvers();
  replies.agentHelperState = () => gate.promise;
  window.seedNav.select('engineer');
  window.emit('seedhost-page-changed');
  replies.agentHelperState = () => history('new conversation');
  window.emit('seedhost-page-changed');
  await flush();
  gate.resolve(history('discarded conversation'));
  await flush();
  assert.match($('agent-messages').textContent, /new conversation/);
});

test('the next account can send its own message before the prior send settles', async () => {
  const { window, $, replies, count } = await ui();
  const old = Promise.withResolvers(), next = Promise.withResolvers();
  replies.agentHelperSend = () => old.promise;
  $('agent-prompt-input').value = 'Alice draft';
  $('agent-composer-form').emit('submit');
  replies.premiumStatus = () => status('bob');
  window.emit('seedhost-premium-account');
  await flush();
  assert.equal($('agent-prompt-input').disabled, false);
  replies.agentHelperSend = () => next.promise;
  replies.agentHelperState = () => history('Bob complete');
  $('agent-prompt-input').value = 'Bob pending';
  $('agent-composer-form').emit('submit');
  assert.equal(count('agentHelperSend'), 2);
  old.resolve({});
  await flush();
  assert.match($('agent-messages').textContent, /Bob pending/);
  assert.equal($('agent-prompt-input').disabled, true);
  next.resolve({});
  await flush();
  assert.match($('agent-messages').textContent, /Bob complete/);
  assert.equal($('agent-prompt-input').disabled, false);
});

for (const endpoint of ['agentHelperSetAutoApprove', 'agentHelperReset', 'agentHelperApprove', 'premiumSetAutoSync']) {
  test(`no ${endpoint} dispatched while the account is being checked`, async () => {
    const { $, replies, window, count } = await ui();
    replies.agentHelperState = () => ({ ...history('Alice'), pendingProposals: ['one', 'two'].map(id => ({ id, status: 'pending', risk: 'safe' })) });
    window.seedPremium.openAgent();
    await flush();
    const gate = Promise.withResolvers();
    replies.premiumStatus = () => gate.promise;
    window.emit('seedhost-account-changed');
    if (endpoint === 'agentHelperSetAutoApprove') $('agent-auto-approve-toggle').emit('change');
    if (endpoint === 'agentHelperReset') $('agent-reset-btn').click();
    if (endpoint === 'agentHelperApprove') $('agent-approve-all-safe-btn').click();
    if (endpoint === 'premiumSetAutoSync') $('cloud-sync-auto-toggle').emit('change');
    gate.resolve(status('bob'));
    await flush();
    assert.equal(count(endpoint), 0);
    assert.equal($('agent-reset-btn').disabled, false);
  });
}

test('an identity check between approvals stops dispatch before the second action', async () => {
  const { window, $, replies, count } = await ui();
  const gate = Promise.withResolvers(), identity = Promise.withResolvers();
  replies.agentHelperState = () => ({ ...history('Alice'), pendingProposals: ['one', 'two'].map(id => ({ id, status: 'pending', risk: 'safe' })) });
  replies.agentHelperApprove = () => gate.promise;
  window.seedPremium.openAgent();
  await flush();
  $('agent-approve-all-safe-btn').click();
  assert.equal(count('agentHelperApprove'), 1);
  replies.premiumStatus = () => identity.promise;
  window.emit('seedhost-account-changed');
  gate.resolve({ status: 'applied' });
  await flush();
  assert.equal(count('agentHelperApprove'), 1);
  identity.resolve(status('bob'));
  await flush();
});

test('a late auto-sync completion cannot toast success for the next user', async () => {
  const { $, replies, window, toasts, count } = await ui();
  const gate = Promise.withResolvers();
  replies.premiumSetAutoSync = () => gate.promise;
  $('cloud-sync-auto-toggle').checked = true;
  $('cloud-sync-auto-toggle').emit('change');
  assert.equal(count('premiumSetAutoSync'), 1);
  replies.premiumStatus = () => status('bob');
  window.emit('seedhost-premium-account');
  await flush();
  const reads = count('premiumStatus');
  gate.resolve({});
  await flush();
  assert.equal(toasts.length, 0);
  assert.equal(count('premiumStatus'), reads);
});

test('cancellation without session ID cannot cancel a newer browser checkout', async () => {
  const { parsePremiumReturnDeepLink } = await import('../dist/src/core/deep-link.js');
  const { $, replies, event, timers, toasts } = await ui();
  replies.premiumCheckout = () => checkout;
  pickPlan($);
  $('premium-checkout-btn').click();
  await flush();
  assert.equal(timers.size, 1);
  event({ type: 'premium-return', ...parsePremiumReturnDeepLink('seedhost://premium/return?status=canceled') });
  await flush();
  assert.equal(timers.size, 1);
  assert.equal(toasts.some(({ msg }) => /no charge/i.test(msg)), false);
});

test('an old checkout link arriving after sign-out cannot verify under the next user', async () => {
  const { $, window, replies, event, count } = await ui();
  replies.premiumCheckout = () => checkout;
  pickPlan($);
  $('premium-checkout-btn').click();
  await flush();
  replies.premiumStatus = () => status('bob');
  window.emit('seedhost-premium-account');
  await flush();
  event({ type: 'premium-return', status: 'success', sessionId: checkout.sessionId });
  await flush();
  assert.equal(count('premiumVerifyCheckout'), 0);
});

for (const interrupted of [false, true]) {
  test(`a paid user's add-on draft survives same-plan refresh (interrupted: ${interrupted})`, async () => {
    const { $, window, replies, calls } = await ui();
    pickPlan($);
    if (interrupted) {
      replies.premiumStatus = () => status('alice', { offline: true });
      window.seedPremium.refresh();
      await flush();
      assert.equal($('premium-checkout-btn').textContent, 'Retry Premium');
      replies.premiumStatus = () => status('alice');
      $('premium-checkout-btn').click();
    } else window.seedPremium.refresh();
    await flush();
    assert.equal(calls.some(c => c.method === 'premiumCheckout'), false);
    assert.equal($('premium-checkout-btn').disabled, false);
    replies.premiumCheckout = () => checkout;
    $('premium-checkout-btn').click();
    await flush();
    assert.equal(calls.find(c => c.method === 'premiumCheckout').args.selection.agent, 'agent_pro');
  });
}
