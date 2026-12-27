// The visual contract of the refined desktop: one selected state, one page column, quiet cards and a setup guide
// that names each step and grows with it. Real renderer in Electron through the test-only fixture bridge.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { launch, context } from '../tools/desktop-feature-qa-check.mjs';
import { empty, solo } from '../tools/redesign-baseline.mjs';

let app, page, errors, root;
before(async () => {
  root = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), 'seed-refined-'));
  ({ app, page, errors } = await launch(root));
});
after(async () => { await app?.close(); assert.deepEqual(errors, []); });
const qa = (size = [1000, 700], theme = 'dark') => context({ app, page, root, size, theme });
const STEPS = ['server', 'address', 'runtime', 'friends', 'ready'];
const visitStep = async step => {
  await page.locator(`[data-setup-step="${step}"]`).click();
  await page.waitForFunction(id => !document.querySelector(`[data-setup-panel="${id}"]`).hidden, step);
};
const openGuide = async () => { await page.locator('#nav-setup').click(); await page.waitForFunction(() => document.querySelector('#setup-dialog').open); };
const welcome = async () => {
  await openGuide();
  if (!(await page.locator('#setup-choices').isVisible())) await page.locator('#setup-back').click();
  await page.locator('#setup-choose-create').waitFor();
};

test('every place in the sidebar shows the same selected state', async () => {
  await qa().reset(solo);
  const looks = [];
  for (const id of ['home-tab', 'friends-tab', 'settings-tab']) {
    await page.locator('#' + id).click();
    const look = async () => { await page.waitForTimeout(260); /* past the colour transition */ return page.locator('#' + id).evaluate(n => [getComputedStyle(n).backgroundColor, getComputedStyle(n.querySelector('.nav-text')).color]); };
    const hovered = await look();
    await page.mouse.move(600, 400);
    looks.push(await look());
    assert.deepEqual(hovered, looks.at(-1), id + ' stays selected while the pointer is on it');
  }
  assert.deepEqual(looks[1], looks[0], 'Friends matches Home');
  assert.deepEqual(looks[2], looks[0], 'App settings matches Home');
});

test('a page keeps its left edge whether or not it scrolls', async () => {
  await qa([1440, 900]).reset(solo);
  const left = async id => { await page.locator('#' + id).click(); await page.waitForTimeout(260); return page.locator('.page:not([hidden]) h1').first().evaluate(n => Math.round(n.getBoundingClientRect().left)); };
  const home = await left('home-tab');
  await page.evaluate(() => { const filler = document.createElement('div'); filler.id = 'filler'; filler.style.height = '3000px'; document.querySelector('#friends-panel .page-inner').append(filler); });
  assert.equal(await left('friends-tab'), home);
  await page.evaluate(() => document.querySelector('#filler').remove());
});

test('the join address on a world card is plain: no stripe, no capitals', async () => {
  await qa().reset(solo);
  const [stripe, transform] = await page.locator('.server-card-address:has(.server-address-value)').first().evaluate(n => [getComputedStyle(n, '::before').content, getComputedStyle(n.querySelector('.server-address-label')).textTransform]);
  assert.equal(stripe, 'none');
  assert.equal(transform, 'none');
});

test('the guide heading names the step, and the panel does not repeat it', async () => {
  await qa().reset(solo);
  await openGuide();
  const titles = [];
  for (const step of STEPS) {
    await visitStep(step);
    const title = (await page.locator('#setup-title').textContent()).trim();
    titles.push(title);
    assert.notEqual(title, 'Setup guide', step);
    const headings = await page.locator(`[data-setup-panel="${step}"] h3:visible`).allTextContents();
    assert.ok(headings.every(text => !text.trim().startsWith(title)), `${step} repeats “${title}”`);
  }
  assert.equal(new Set(titles).size, STEPS.length);
});

test('the sprout in the guide grows one stage per step and is complete on the last', async () => {
  await qa().reset(solo);
  await openGuide();
  const frames = [];
  for (const step of STEPS) {
    await visitStep(step);
    frames.push(await page.locator('.setup-art .sprout img').evaluate(image => {
      for (const a of image.getAnimations()) a.finish();
      const strip = new DOMMatrix(getComputedStyle(image).transform);
      return Math.round(-(image.offsetLeft + strip.e) / image.parentElement.clientWidth);
    }));
  }
  assert.ok(frames[0] < 5, 'starts as a seed, got frame ' + frames[0]);
  assert.ok(frames.every((n, i) => !i || n > frames[i - 1]), 'grows every step: ' + frames);
  assert.equal(frames.at(-1), 11);
});

test('the welcome choices fit the minimum window with one leading choice', async () => {
  const at = qa();
  await at.reset(empty);
  await welcome();
  const boxes = {};
  for (const id of ['setup-choose-create', 'setup-choose-modpack', 'setup-import', 'setup-choose-join']) boxes[id] = await page.locator('#' + id).boundingBox();
  const body = await page.locator('.setup-body').boundingBox();
  for (const [id, box] of Object.entries(boxes)) assert.ok(box.y >= body.y - 1 && box.y + box.height <= body.y + body.height + 1, `${id} is fully on screen`);
  const area = b => b.width * b.height;
  for (const id of ['setup-choose-modpack', 'setup-import', 'setup-choose-join']) assert.ok(area(boxes['setup-choose-create']) > 1.8 * area(boxes[id]), `Create leads ${id}`);
});

test('UI hints is one tidy row in the guide', async () => {
  await qa().reset(empty);
  await welcome();
  const [label, control] = await page.locator('.setup-ui-hints').evaluate(n => ['strong', '.switch'].map(s => { const r = n.querySelector(s).getBoundingClientRect(); return { left: r.left, right: r.right, mid: r.top + r.height / 2, bottom: r.bottom, top: r.top }; }));
  assert.ok(control.left > label.right, 'the switch sits beside the label');
  assert.ok(control.top < label.bottom && control.bottom > label.top, 'on the same line');
});

for (const theme of ['dark', 'light']) test(`${theme}: guide text stays readable and nothing scrolls sideways`, async () => {
  const at = qa([1000, 700], theme);
  await at.reset(solo);
  await openGuide();
  for (const step of STEPS) {
    await visitStep(step);
    await at.audit({
      clip: ['#setup-dialog', '.setup-main', '.setup-body', '.setup-rail', '.setup-footer', '.setup-footer button'],
      contrast: { '#setup-title': 7, '#setup-position': 4.5, '.setup-steps .step-name': 4.5, '.setup-steps small': 4.5, '.setup-status': 4.5, '.setup-body .field-help': 4.5, '.setup-footer .button-primary': 4.5 },
    });
  }
});
