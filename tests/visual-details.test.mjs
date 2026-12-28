// The small things that make the desktop feel finished: readable help text, controls that line up, tabs that stay
// put, one kind of switch and checkbox. Real renderer in Electron through the test-only fixture bridge.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { launch, context, openTab } from '../tools/desktop-feature-qa-check.mjs';
import { solo, running, ownerGroups } from '../tools/redesign-baseline.mjs';

let app, page, errors, root;
before(async () => {
  root = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), 'seed-details-'));
  ({ app, page, errors } = await launch(root));
});
after(async () => { await app?.close(); assert.deepEqual(errors, []); });
const WORLD_TABS = ['operate-tab', 'console-tab', 'players-tab', 'mods-tab', 'backups-tab', 'sharing-tab', 'world-settings-tab'];
const open = async (state, id, size = [1440, 900]) => {
  const qa = context({ app, page, root, size, theme: 'dark' });
  await qa.reset(state);
  if (id) { await qa.open('alpha'); await openTab(page, id); await page.waitForTimeout(260); /* past the page fade */ }
  return qa;
};
const box = selector => page.locator(selector).first().evaluate(n => { const r = n.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), height: Math.round(r.height), middle: Math.round(r.top + r.height / 2) }; });

test('help text is 12px or larger on every page', async () => {
  await open(solo);
  const small = () => page.evaluate(() => [...document.querySelectorAll('.page:not([hidden]) :is(.field-help, .warning-copy, small, .summary-meta)')]
    .filter(n => n.getClientRects().length && n.textContent.trim() && parseFloat(getComputedStyle(n).fontSize) < 12).map(n => (n.id || n.className) + ': ' + n.textContent.trim().slice(0, 40)));
  for (const id of ['friends-tab', 'settings-tab']) { await page.locator('#' + id).click(); assert.deepEqual(await small(), [], id); }
  await open(solo, 'operate-tab');
  for (const id of ['operate-tab', 'console-tab', 'players-tab', 'mods-tab', 'backups-tab', 'peers-tab', 'tunnels-tab', 'server-settings-tab', 'scheduler-tab', 'server-files-tab']) {
    await openTab(page, id);
    assert.deepEqual(await small(), [], id);
  }
});

test('world tabs keep their place whichever one is open', async () => {
  await open(solo, 'operate-tab');
  const places = () => page.evaluate(ids => ids.map(id => document.getElementById(id).getBoundingClientRect().left), WORLD_TABS);
  const start = await places();
  for (const id of WORLD_TABS) { await page.locator('#' + id).click(); assert.deepEqual(await places(), start, id); }
});

test('every page starts with its title, on the same left edge', async () => {
  await open(solo);
  const left = () => page.locator('.page:not([hidden]) h1').first().evaluate(n => Math.round(n.getBoundingClientRect().left));
  const home = await left();
  await page.locator('#settings-tab').click(); await page.waitForTimeout(260);
  assert.equal(await left(), home, 'App settings lines up with Home');
  await open(solo, 'scheduler-tab');
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('#scheduler-panel :is(h1, h2)')].find(n => n.getClientRects().length).textContent.trim()), 'Automation');
});

test('one switch and one checkbox: same size everywhere, and off looks off', async () => {
  const looks = selector => page.evaluate(s => [...document.querySelectorAll(s)].filter(n => n.getClientRects().length).map(n => { const c = getComputedStyle(n); return { id: n.id, on: n.checked, disabled: n.disabled, size: c.width + ' ' + c.height, fill: c.backgroundColor }; }), selector);
  const switches = [], boxes = [];
  await open(solo, 'server-settings-tab');
  switches.push(...await looks('input:is(.switch, [role=switch])')); boxes.push(...await looks('input[type=checkbox]:not(.switch, [role=switch])'));
  await page.locator('#settings-tab').click();
  switches.push(...await looks('input.switch'));
  await page.locator('#nav-setup').click(); await page.waitForFunction(() => document.querySelector('#setup-dialog').open);
  switches.push(...await looks('#setup-dialog input:is(.switch, [role=switch])'));
  await page.keyboard.press('Escape');
  assert.ok(switches.some(s => s.on) && switches.some(s => !s.on));
  assert.deepEqual([...new Set(switches.map(s => s.size))], ['38px 22px']);
  assert.deepEqual([...new Set(boxes.map(s => s.size))], ['18px 18px']);
  assert.equal(new Set(switches.filter(s => !s.on && !s.disabled).map(s => s.fill)).size, 1, 'one off colour');
  const off = switches.find(s => !s.on && !s.disabled).fill.match(/[\d.]+/g).map(Number);
  assert.ok((off[3] ?? 1) === 0 || Math.max(...off.slice(0, 3)) < 80, 'an off switch is not a bright block: ' + off);
});

test('rows line up: Mods search, Backups list, Overview facts', async () => {
  await open(solo, 'mods-tab');
  const search = await box('#mod-query');
  for (const id of ['#search-mods', '#mod-filters-button']) { const b = await box(id); assert.equal(b.height, search.height, id); assert.equal(b.middle, search.middle, id); }
  assert.equal(await page.locator('.mods-warning').evaluate(n => getComputedStyle(n).paddingLeft), '0px');
  await openTab(page, 'backups-tab');
  await page.locator('#snapshot-list > li').first().waitFor();
  const policy = await box('#backup-policy-bar'), row = await box('#snapshot-list > li');
  assert.deepEqual([row.left, row.right], [policy.left, policy.right]);
  await open(f => running(f), 'operate-tab');
  const middles = await page.locator('.overview-fact dd').evaluateAll(ns => ns.map(n => { const r = n.getBoundingClientRect(); return Math.round(r.top + r.height / 2); }));
  assert.equal(new Set(middles).size, 1, middles.join());
  const widths = await page.locator('.performance-grid > *').evaluateAll(ns => ns.map(n => Math.round(n.getBoundingClientRect().width)));
  assert.ok(Math.max(...widths) - Math.min(...widths) <= 1, 'equal tiles: ' + widths);
});

test('sections that open show an arrow', async () => {
  await open(solo, 'tunnels-tab');
  assert.equal(await page.locator('#playit-panel > summary .summary-chevron').count(), 1);
  await openTab(page, 'console-tab');
  assert.equal(await page.locator('.crash-reports-summary .summary-chevron').count(), 1);
});

test('inside a world, Start is the only filled button on Server settings and Storage', async () => {
  for (const id of ['server-settings-tab', 'server-files-tab']) {
    await open(solo, id);
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.page:not([hidden]) .button-primary')].filter(n => n.getClientRects().length && !n.disabled).map(n => n.id)), [], id);
  }
});

test('a group you own lists you once: “You”, not “You (you)”', async () => {
  await open(ownerGroups);
  await page.locator('#friends-tab').click();
  await page.locator('.group-member-name').first().waitFor();
  assert.deepEqual(await page.locator('.group-member-name').allTextContents().then(names => names.filter(n => /you/i.test(n))), ['You']);
});
