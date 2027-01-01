import test from 'node:test';
import assert from 'node:assert/strict';
import { plan, openShop, calls, hold, release, respond, emit, tick, changeStatus, worldId } from './premium-dashboard-fixture.mjs';

const messages = '#agent-messages', input = '#agent-prompt-input', send = '#agent-send-btn';
const activity = '#agent-activity', card = '.agent-proposal';
const proposalId = '11111111-2222-3333-4444-555555555555';
const proposal = (changes = {}) => ({ id: proposalId, serverId: worldId, serverName: 'Moss hollow', risk: 'safe',
  tool: 'edit_server_property', status: 'pending', title: 'Update view distance', reason: 'Reduce chunk work',
  diffPreview: '- view-distance=12\n+ view-distance=8', requiresStoppedServer: true, ...changes });
const history = (proposals = [], changes = {}) => ({ serverId: worldId, autoApproveSafeFixes: false, quota: null,
  messages: [{ id: 'u', role: 'user', content: 'Check my server', timestamp: Date.now() - 60000 },
    { id: 'a', role: 'assistant', content: 'I found a setting to review.', proposals, timestamp: Date.now() }],
  pendingProposals: proposals.filter(p => p.status === 'pending'), ...changes });
const evt = (requestId, phase, step, summary) => ({ type: 'agent-helper-progress', requestId, phase, step, summary });
async function engineer(t, state = history(), status = plan(), server = {}) {
  const page = await openShop(t, status, { server, values: { agentHelperState: state } });
  await page.click('#engineer-tab');
  await page.waitForSelector(input);
  await tick(page);
  return page;
}
async function selectWorld(page, which = 'b') {
  await page.evaluate(id => {
    const state = window.premiumTest.values.getState;
    state.server = { ...state.server, id, serverDir: '/fixture/' + id, name: id[0] === 'b' ? 'Cedar' : 'Moss hollow' };
    window.dispatchEvent(new CustomEvent('seedhost-state-read', { detail: structuredClone(state) }));
  }, which.repeat(32));
}

test('Engineer shows actual step starts and outcomes before a reply, ignoring unrelated requests and duplicate events', async t => {
  const page = await engineer(t);
  await hold(page, 'agentHelperSend');
  await page.fill(input, 'Why lag?'); await page.click(send);
  const [payload] = await calls(page, 'agentHelperSend');
  assert.match(payload.requestId ?? '', /^[a-f0-9]{32}$/);
  assert.match(await page.innerText(messages), /Why lag/);
  await emit(page, evt('c'.repeat(32), 'checking', 1, 'Wrong request'));
  await emit(page, evt(payload.requestId, 'checking', 1, 'Reading the latest logs'));
  assert.match(await page.innerText(activity), /Reading the latest logs/);
  await emit(page, evt(payload.requestId, 'checked', 1, 'Read latest console logs'));
  await emit(page, evt(payload.requestId, 'checked', 1, 'Read latest console logs'));
  await emit(page, evt(payload.requestId, 'checking', 2, 'Inspecting mods & plugins'));
  assert.match(await page.innerText(activity), /Read latest console logs[\s\S]*Inspecting mods/);
  assert.doesNotMatch(await page.innerText(activity), /Wrong request|Reading the latest logs/);
  assert.equal(await page.locator(`${activity} [data-step]`).count(), 2);
  await release(page, 'agentHelperSend'); await tick(page);
  assert.ok(await page.locator(activity).isHidden());
  await emit(page, evt(payload.requestId, 'checked', 2, 'Late reply'));
  assert.doesNotMatch(await page.innerText(messages), /Late reply/);
});

test('World change drops old prompts, drafts, progress and delayed history before the next response', async t => {
  const page = await engineer(t);
  await hold(page, 'agentHelperSend');
  await page.fill(input, 'Only on Moss'); await page.click(send);
  const [request] = await calls(page, 'agentHelperSend');
  await hold(page, 'agentHelperState');
  await selectWorld(page);
  await emit(page, evt(request.requestId, 'checking', 1, 'Only on Moss'));
  assert.doesNotMatch(await page.innerText(messages), /Moss|Check my server/);
  await release(page, 'agentHelperSend'); await release(page, 'agentHelperState'); await tick(page);
  assert.doesNotMatch(await page.innerText(messages), /Moss|Check my server/);
  await page.fill(input, 'Cedar private draft'); await selectWorld(page, 'a'); await tick(page);
  assert.equal(await page.inputValue(input), '');
});

test('An auto-apply change submits the user’s actual checkbox value, never the previous rendered value', async t => {
  const page = await engineer(t);
  await respond(page, { agentHelperState: history([], { autoApproveSafeFixes: true }) });
  await page.check('#agent-auto-approve-toggle');
  assert.deepEqual(await calls(page, 'agentHelperSetAutoApprove'), [{ enabled: true, serverId: worldId }]);
  await respond(page, { agentHelperState: history() });
  await page.uncheck('#agent-auto-approve-toggle');
  assert.deepEqual(await calls(page, 'agentHelperSetAutoApprove'), [{ enabled: true, serverId: worldId }, { enabled: false, serverId: worldId }]);
});

test('Receipt shows spent, pending and available quota plus the UTC renewal; a fresh month beats prior chat usage', async t => {
  const old = { periodYm: '2024-11', spendMicroUsd: 1500000, budgetMicroUsd: 1500000, availableMicroUsd: 0,
    messagesUsed: 60, budgetPercentUsed: 100 };
  const page = await engineer(t, history([], { quota: old }));
  const usage = await page.innerText('.agent-quota-wrap');
  assert.match(usage, /20\.0% used \(6 turns\)/);
  assert.match(usage, /\$0\.30.*\$1\.50/);
  assert.match(usage, /\$0\.15 pending/);
  assert.match(usage, /\$1\.05 (?:left|available)/);
  assert.match(usage, /resets.*UTC/i);
  assert.ok(await page.isEnabled(send));
  const exhausted = plan();
  Object.assign(exhausted.subscription.aiUsage, { spendMicroUsd: 1400000, reservedMicroUsd: 100000, availableMicroUsd: 0, budgetPercentUsed: 93.3 });
  await changeStatus(page, exhausted);
  assert.ok(await page.isDisabled(send));
  assert.match(await page.innerText('.agent-quota-wrap'), /pending/);
  assert.ok(await page.isEnabled(input), 'an exhausted quota must not erase or lock the user’s draft');
});

test('A failed question restores its draft, updates unresolved holds and exposes a useful retry message locally', async t => {
  const page = await engineer(t);
  const status = plan();
  status.subscription.aiUsage.reservedMicroUsd = 400000;
  status.subscription.aiUsage.availableMicroUsd = 800000;
  await respond(page, { premiumStatus: status });
  await page.evaluate(() => { window.premiumTest.errors.agentHelperSend = "Error invoking remote method 'send': Error: Request timed out"; });
  await page.fill(input, 'Check my tick health'); await page.click(send); await tick(page);
  assert.equal(await page.inputValue(input), 'Check my tick health');
  const ui = await page.innerText('#engineer-panel');
  assert.match(ui, /timed out/i); assert.doesNotMatch(ui, /remote method/);
  assert.match(ui, /\$0\.40 pending/);
});

test('A proposal separates before and after values, keeps untrusted text literal and includes the stop in the action', async t => {
  const page = await engineer(t, history([proposal({ diffPreview: '- motd=One\n+ motd=<img src=x>\n- max-players=20\n+ max-players=15' })]), plan(), { state: 'running' });
  assert.equal(await page.locator(`${card} .agent-change-pair`).count(), 2);
  const text = await page.innerText(card);
  assert.match(text, /Before[\s\S]*After/i); assert.match(text, /motd=<img src=x>/); assert.match(text, /Safe fix/i);
  assert.equal(await page.locator(`${card} img`).count(), 0);
  assert.match(text, /Stop, Apply & Restart/i);
  await page.locator(`${card} [data-action=approve]`).click();
  assert.deepEqual(await calls(page, 'agentHelperApprove'), [{ proposalId, stopAndRestartIfRunning: true }]);
});

test('A destructive wipe requires a second explicit decision, names the offline outcome, and cannot carry across worlds', async t => {
  const wipe = proposal({ tool: 'wipe_rust_map', risk: 'destructive', title: 'Reset Rust map', diffPreview: '- *.map, *.sav\n+ New seed: random' });
  const page = await engineer(t, history([wipe]), plan(), { game: 'rust', state: 'running' });
  assert.match(await page.innerText(card), /Destructive/i);
  assert.match(await page.innerText(card), /stays stopped|won’t restart|remains stopped/i);
  await page.locator(`${card} [data-action=approve]`).click();
  assert.equal((await calls(page, 'agentHelperApprove')).length, 0);
  assert.ok(await page.locator(`${card} [data-action=confirm]`).isVisible());
  await selectWorld(page); await tick(page);
  assert.equal(await page.locator(`${card} [data-action=confirm]`).count(), 0);
  assert.equal((await calls(page, 'agentHelperApprove')).length, 0);
});

test('One-click restore uses only a valid proposal receipt, renders the result and disappears after Undo', async t => {
  const applied = proposal({ status: 'applied', resultMessage: 'Updated.', backupId: 'f'.repeat(64), undoLabel: 'Restore pre-edit backup' });
  const page = await engineer(t, history([applied]));
  const undo = page.locator(`${card} [data-action=undo]`);
  assert.ok(await undo.isEnabled({ timeout: 1000 }));
  const undone = { ...applied, status: 'undone', undoLabel: undefined, resultMessage: 'Restored the previous copy' };
  await respond(page, { agentHelperUndo: undone, agentHelperState: history([undone]) });
  await undo.click(); await tick(page);
  assert.deepEqual(await calls(page, 'agentHelperUndo'), [{ proposalId }]);
  assert.ok(await undo.isHidden()); assert.match(await page.innerText(card), /Restored the previous copy/);
});

test('An expired proposal cannot stop or edit a different world and quick prompts keep focus across normal polls', async t => {
  const page = await engineer(t, history([proposal({ serverId: 'b'.repeat(32), serverName: 'Other world' })]));
  assert.equal(await page.locator(`${card} button:enabled`).count(), 0);
  const quick = page.locator('#agent-starters button').first();
  await quick.focus();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('seedhost-state-read', { detail: window.premiumTest.values.getState })));
  assert.ok(await quick.evaluate(btn => btn === document.activeElement));
});

test('Checking the account removes private question text immediately, even when the identity lookup is slow', async t => {
  const page = await engineer(t);
  await hold(page, 'premiumStatus');
  await page.fill(input, 'Private draft');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('seedhost-account-changed')));
  assert.doesNotMatch(await page.innerText(messages), /Check my server/);
  assert.equal(await page.inputValue(input), '');
  await release(page, 'premiumStatus'); await tick(page);
});

test('Bulk approval skips foreign or retired fixes and stops at the first refusal instead of promising success', async t => {
  const candidates = [proposal({ id: 'old', archived: true }), proposal({ id: 'other', serverId: 'b'.repeat(32) }),
    proposal({ id: 'first' }), proposal({ id: 'second' })];
  const page = await engineer(t, history(candidates));
  await respond(page, { agentHelperApprove: { status: 'failed', resultMessage: 'A newer save exists.' } });
  assert.match(await page.innerText('#agent-bulk-label'), /2 safe/);
  await page.click('#agent-approve-all-safe-btn'); await tick(page);
  assert.deepEqual(await calls(page, 'agentHelperApprove'), [{ proposalId: 'first' }]);
  assert.match(await page.innerText('#engineer-panel'), /newer save/);
});

test('Reviewing a receipt after the server starts does not permit undo or erase another world’s history', async t => {
  const page = await engineer(t, history([proposal({ status: 'applied', undoLabel: 'Undo memory change' })]));
  await page.evaluate(() => {
    const s = structuredClone(window.premiumTest.values.getState); s.server.state = 'running';
    window.dispatchEvent(new CustomEvent('seedhost-state-read', { detail: s }));
  });
  assert.ok(await page.locator('[data-action=undo]').isDisabled({ timeout: 900 }));
  assert.match(await page.innerText(messages), /Check my server/);
});

test('A paywall explains the real allowance and takes the user to a selection, never straight to checkout', async t => {
  const page = await openShop(t, plan('none', 'none'));
  await page.evaluate(() => window.seedPremium.openAgent());
  await page.waitForSelector('#agent-paywall-card');
  assert.deepEqual(await calls(page, 'agentHelperState'), []);
  assert.match(await page.innerText('#agent-paywall-card'), /\$1.50[\s\S]*\$3.00/);
  await page.click('#agent-paywall-upgrade-btn');
  assert.equal(await page.evaluate(() => window.seedNav.current()), 'premium');
  assert.equal((await calls(page, 'premiumCheckout')).length, 0);
  assert.equal(await page.locator('[data-tier=agent_starter]').getAttribute('aria-checked'), 'true');
});

test('Real money is displayed without independently rounding a half-cent of spend and availability upward', async t => {
  const p = plan();
  Object.assign(p.subscription.aiUsage, { spendMicroUsd: 435000, reservedMicroUsd: 20000, availableMicroUsd: 1045000 });
  const page = await engineer(t, history(), p);
  const text = await page.innerText('#agent-quota-detail');
  assert.match(text, /\$0\.435 .*\$1\.50.*\$0\.02 pending.*\$1\.045 left/);
});

test('Long settings and commands wrap, the review remains readable and the composer is reachable in both themes', async t => {
  const page = await engineer(t, history([proposal({ diffPreview: `- motd=hello\n+ motd=${'LongName'.repeat(34)}` }),
    proposal({ id: 'two', tool: 'edit_rust_plugin_config', diffPreview: `+ ${'setting'.repeat(60)}` })]));
  for (const theme of ['light', 'dark']) {
    await page.evaluate(v => { document.documentElement.dataset.theme = v; }, theme);
    for (const [width, height] of [[960, 660], [1440, 900], [640, 440]]) {
      await page.setViewportSize({ width, height }); await tick(page);
      const checks = await page.evaluate(() => {
        const $ = id => document.querySelector(id), list = $('#agent-messages');
        const controls = [...document.querySelectorAll('#engineer-panel :is(.agent-proposal,.agent-changes,.agent-diff,.agent-composer,.agent-toolbar,.agent-bubble,button)')];
        const cut = controls.filter(n => n.clientWidth && n.scrollWidth > n.clientWidth + 1).map(n => n.className);
        return { cut, table: getComputedStyle($('.agent-changes')).tableLayout, chatHeight: list.clientHeight };
      });
      assert.deepEqual(checks.cut, [], `${theme} ${width}: ${checks.cut}`);
      assert.equal(checks.table, 'fixed');
      assert.ok(checks.chatHeight >= 112, `${theme} ${width}: ${checks.chatHeight} px left for conversation`);
      const btn = page.locator(send);
      await btn.scrollIntoViewIfNeeded(); await tick(page);
      assert.ok(await btn.evaluate(el => { const r = el.getBoundingClientRect(); return document.elementFromPoint(r.x + 8, r.y + 8) === el; }));
    }
  }
});

test('Fixed Premium and Engineer actions sit outside the landscape fade, even at minimum height', async t => {
  const page = await openShop(t);
  await page.click('[data-tier=agent_pro]');
  await page.setViewportSize({ width: 960, height: 660 });
  for (const [tab, id, action] of [['premium', 'premium-panel', 'premium-checkout-btn'], ['engineer', 'engineer-panel', 'agent-send-btn']]) {
    await page.click(`#${tab}-tab`); await tick(page);
    const state = await page.evaluate(({ id, action }) => {
      const panel = document.getElementById(id), end = document.getElementById(action).getBoundingClientRect().bottom;
      return { mask: getComputedStyle(panel).maskImage, bottom: panel.getBoundingClientRect().bottom - end };
    }, { id, action });
    assert.equal(state.mask, 'none', `${tab}: the page fade masks buttons on the last row (${state.bottom} px inset)`);
  }
});

test('A held request cannot refill an old question or accept late steps during an identity check', async t => {
  const page = await engineer(t);
  await hold(page, 'agentHelperSend');
  await page.fill(input, 'Question for river'); await page.click(send);
  const [request] = await calls(page, 'agentHelperSend');
  await hold(page, 'premiumStatus');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('seedhost-account-changed')));
  await emit(page, evt(request.requestId, 'checking', 1, 'Old activity'));
  assert.doesNotMatch(await page.innerText(messages), /Question for river|Old activity/);
  await release(page, 'agentHelperSend'); await release(page, 'premiumStatus'); await tick(page);
  assert.equal(await page.inputValue(input), '');
});

test('A question and automatic edits carry the visible server, never a path or an account chosen by the renderer', async t => {
  const page = await engineer(t);
  await page.fill(input, 'Does it have enough memory?'); await page.click(send); await tick(page);
  const [request] = await calls(page, 'agentHelperSend');
  assert.deepEqual(Object.keys(request).sort(), ['prompt', 'requestId', 'serverId']);
  assert.equal(request.serverId, worldId);
  await page.click('#agent-auto-approve-toggle');
  assert.deepEqual(await calls(page, 'agentHelperSetAutoApprove'), [{ enabled: true, serverId: worldId }]);
});

test('Local history identifies its lifetime and distinguishes archived fixes from current approvals', async t => {
  const previous = history([proposal({ status: 'expired', archived: true }),
    proposal({ status: 'applied', id: 'older', archived: true, undoLabel: 'Restore' })], { history: 'account' });
  for (const m of previous.messages) m.archived = true;
  const page = await engineer(t, previous);
  assert.match(await page.innerText('#engineer-panel'), /saved on this PC/i);
  assert.equal(await page.locator(`${messages} time[datetime]`).count(), 1);
  assert.match(await page.innerText(messages), /earlier|history|saved conversation/i);
  assert.match(await page.innerText(messages), /Expired/);
  assert.equal(await page.locator(`${card} button`).count(), 0);
  for (const [mode, label] of [['session', /this login/i], ['memory', /not saved/i], ['unavailable', /history unavailable/i]]) {
    await respond(page, { agentHelperState: history([], { history: mode }) });
    await page.evaluate(() => window.dispatchEvent(new Event('seedhost-page-changed'))); await tick(page);
    assert.match(await page.innerText('#engineer-panel'), label);
  }
});

test('Clear chat needs confirmation for the named world, cancels safely and never deletes a backup', async t => {
  const page = await engineer(t, history([], { history: 'account' }));
  const start = '#agent-reset-btn', again = '#agent-clear-yes', back = '#agent-clear-back';
  await page.click(start);
  assert.deepEqual(await calls(page, 'agentHelperReset'), []);
  assert.match(await page.innerText('#agent-confirm-reset'), /Moss hollow.*(?:backup|world)/i);
  assert.ok(await page.locator(back).evaluate(n => n === document.activeElement));
  await page.keyboard.press('Escape'); await tick(page);
  assert.ok(await page.locator(again).isHidden());
  await page.click(start); await page.click(back);
  assert.deepEqual(await calls(page, 'agentHelperReset'), []);
  await page.click(start);
  await respond(page, { agentHelperState: history([], { messages: [], history: 'account' }) });
  await page.click(again); await tick(page);
  assert.deepEqual(await calls(page, 'agentHelperReset'), [{ serverId: worldId }]);
  assert.ok(await page.locator(again).isHidden());
  assert.doesNotMatch(await page.innerText(messages), /Check my server/);
  assert.deepEqual(await calls(page, 'deleteSnapshot'), []);
});

test('A switched world or a failed receipt closes the old Clear prompt and hides stale decisions', async t => {
  const page = await engineer(t, history([proposal()], { history: 'account' }));
  await page.click('#agent-reset-btn');
  assert.equal((await calls(page, 'agentHelperReset')).length, 0);
  await selectWorld(page); await tick(page);
  assert.ok(await page.locator('#agent-confirm-reset').isHidden());
  await selectWorld(page, 'a'); await tick(page);
  assert.match(await page.innerText(messages), /Check my server/);
  await page.evaluate(() => {
    window.premiumTest.errors.agentHelperState = 'The account could not be confirmed.';
    window.dispatchEvent(new Event('seedhost-page-changed'));
  }); await tick(page);
  assert.doesNotMatch(await page.innerText(messages), /Check my server/);
  assert.equal(await page.locator(`${card} button`).count(), 0);
  assert.match(await page.innerText('#engineer-panel'), /account could not be confirmed/i);
});
