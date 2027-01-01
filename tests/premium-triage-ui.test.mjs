import test from 'node:test';
import assert from 'node:assert/strict';
import { plan, openShop, calls, hold, release, respond, emit, tick, changeStatus, worldId } from './premium-dashboard-fixture.mjs';

const check = '#agent-triage', ask = 'agentHelperSend';
const crash = { at: Date.now() - 5000, category: 'oom', headline: 'Server ran out of memory', suggestion: 'Check available RAM.' };
const lag = () => ({ state: 'running', processAlive: true, tickHealth: { sampledAt: Date.now(), status: 'lagging', tps1m: 17, mspt: 57.9 } });
const result = {
  serverId: worldId, history: 'account', pendingProposals: [], autoApproveSafeFixes: true,
  messages: [{ role: 'user', content: 'Check lag' }, { role: 'assistant', content: 'The server missed its **50 ms** target.', timestamp: Date.now(),
    triage: [{ label: 'Tick load', value: '17 TPS · 57.9 ms/tick', attention: true },
      { label: 'Crash evidence', value: 'No recent signal', attention: false },
      { label: 'Java heap', value: '2048 MiB', attention: false }, { label: 'Mod scan', value: '4 checked', attention: false }] }],
};
async function pageFor(t, server = {}, status = plan(), tab = 'engineer') {
  const page = await openShop(t, status, { server });
  await page.evaluate(tab => window.seedNav.select(tab), tab); await tick(page);
  return page;
}
async function update(page, patch) {
  await page.evaluate(patch => {
    const s = window.premiumTest.values.getState;
    Object.assign(s.server, patch);
    window.dispatchEvent(new CustomEvent('seedhost-state-read', { detail: structuredClone(s) }));
  }, patch);
  await tick(page);
}

test('Triage is opt-in, keyboard accessible and read-only even when automatic fixes are on', async t => {
  const page = await pageFor(t, lag());
  assert.ok(await page.isVisible(check)); assert.match(await page.innerText(check), /crash.*lag/i);
  assert.match(await page.innerText('#agent-triage-note'), /read.only.*allowance/i);
  assert.match(await page.innerText('#agent-context-text'), /lag|17 TPS/i);
  assert.deepEqual(await calls(page, ask), []);
  await hold(page, ask); await respond(page, { agentHelperState: result });
  await page.fill('#agent-prompt-input', 'Keep this draft');
  await page.focus(check); await page.keyboard.press('Enter');
  const [data] = await calls(page, ask);
  assert.equal(data.serverId, worldId); assert.equal(data.triage, true); assert.match(data.requestId, /^[a-f0-9]{32}$/);
  assert.match(data.prompt, /crash.*lag/i); assert.doesNotMatch(data.prompt, /Moss hollow|Keep this draft/);
  assert.ok(await page.isDisabled(check));
  await emit(page, { type: 'agent-helper-progress', requestId: data.requestId, phase: 'checking', step: 1, summary: 'Checking ticks, crashes and mods' });
  assert.match(await page.innerText('#agent-activity'), /Checking ticks/);
  await release(page, ask); await page.waitForSelector('.agent-triage-report'); await tick(page);
  assert.match(await page.innerText('.agent-triage-report'), /read.only[\s\S]*17 TPS[\s\S]*2048 MiB/i);
  assert.equal(await page.locator('.agent-triage-report dt').count(), 4);
  assert.equal(await page.locator('.agent-triage-report button, .agent-proposal').count(), 0);
  assert.equal(await page.inputValue('#agent-prompt-input'), 'Keep this draft');
  assert.equal((await calls(page, ask)).length, 1); assert.deepEqual(await calls(page, 'agentHelperApprove'), []);
});

for (const [entry, server] of [['crash', { lastCrash: crash, state: 'failed' }], ['tick', lag()]]) {
  test(`The ${entry} signal offers one opt-in Engineer check from Overview, not an automatic paid request`, async t => {
    const page = await pageFor(t, server, plan(), 'operate');
    const button = `#${entry}-triage`;
    assert.ok(await page.isVisible(button), `${entry} action`);
    assert.match(await page.getAttribute(button, 'data-hint'), /allowance/i);
    assert.deepEqual(await calls(page, ask), []);
    await hold(page, ask); await page.click(button); await tick(page);
    assert.ok(await page.isVisible('#agent-prompt-input'));
    const sent = await calls(page, ask); assert.equal(sent.length, 1); assert.equal(sent[0].triage, true);
    await release(page, ask); await tick(page);
    for (const method of ['probeTickHealth', 'startServer', 'stopServer', 'premiumCheckout']) assert.deepEqual(await calls(page, method), []);
  });
}

test('Unverified, stale or free contexts have no paid dashboard prompt; ownership and allowance are rechecked on click', async t => {
  const page = await pageFor(t, { ...lag(), lastCrash: crash }, plan('none', 'none'), 'operate');
  assert.equal(await page.locator('#tick-triage, #crash-triage, #agent-triage').count(), 3);
  for (const selector of ['#tick-triage', '#crash-triage', check]) assert.ok(await page.isHidden(selector));
  await changeStatus(page, plan()); await update(page, { tickHealth: { ...lag().tickHealth, sampledAt: Date.now() - 180000 } });
  assert.ok(await page.isHidden('#tick-triage'));
  await update(page, { ownership: { state: 'transferred', owner: 'other' } });
  assert.ok(await page.isHidden('#crash-triage'));
  await page.click('#engineer-tab'); assert.ok(await page.isDisabled(check));
  await page.dispatchEvent(check, 'click');
  await update(page, { ownership: { state: 'owned', owner: 'd'.repeat(64) } });
  assert.ok(await page.isEnabled(check));
  const drained = plan(); drained.subscription.aiUsage.availableMicroUsd = 0;
  await changeStatus(page, drained); assert.ok(await page.isDisabled(check));
  await page.dispatchEvent(check, 'click');
  assert.deepEqual(await calls(page, ask), []);
});

test('Receipts are local text, not markup; long readings and the actions fit both themes and minimum size', async t => {
  const page = await pageFor(t, { ...lag(), name: 'Cedar'.repeat(12) });
  const saved = structuredClone(result); const reply = saved.messages.at(-1); reply.archived = true;
  reply.triage[1].value = '<img src=x>' + 'LongLabel'.repeat(12);
  await respond(page, { agentHelperState: saved });
  await page.evaluate(() => window.dispatchEvent(new Event('seedhost-page-changed'))); await tick(page);
  assert.ok(await page.isVisible('.agent-triage-report'));
  assert.equal(await page.locator('.agent-triage-report img').count(), 0);
  assert.match(await page.innerText('.agent-triage-report'), /<img src=x>/);
  for (const theme of ['dark', 'light']) {
    await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
    for (const [width, height] of [[960, 660], [1280, 820], [1440, 900], [640, 440]]) {
      await page.setViewportSize({ width, height }); await tick(page);
      const clipped = await page.evaluate(() => [...document.querySelectorAll('#agent-context-bar, #agent-context-text, #agent-triage, #agent-starters, .agent-triage-report, .agent-triage-report dd, #agent-messages, #engineer-panel')]
        .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.tagName));
      assert.deepEqual(clipped, [], `${width} ${theme}: ${clipped}`);
    }
  }
});

test('Both Overview prompts keep the crash and lag actions usable at the minimum window size', async t => {
  const page = await pageFor(t, { lastCrash: crash, state: 'failed' }, plan(), 'operate');
  for (const [width, height] of [[960, 660], [1280, 820]]) {
    await page.setViewportSize({ width, height }); await tick(page);
    for (const state of [{ state: 'failed', lastCrash: crash, tickHealth: null }, { ...lag(), lastCrash: null }]) {
      await update(page, state);
      const view = await page.locator('#operate-panel').evaluate(p => ({ height: p.scrollHeight - p.clientHeight, width: p.scrollWidth - p.clientWidth }));
      assert.ok(view.height <= 1 && view.width <= 1, `${state.state} at ${width}: ${JSON.stringify(view)}`);
      const button = page.locator(state.lastCrash ? '#crash-triage' : '#tick-triage');
      assert.ok(await button.evaluate(el => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.left + 9, r.top + 9)); }));
    }
  }
});
