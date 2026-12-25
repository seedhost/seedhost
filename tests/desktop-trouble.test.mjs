// The desktop shell when something goes wrong: a Quit that is refused, a window that stops twice, notices that must go
// away again, and a Linux PC without a keyring. Runs the app's own main-process functions with stand-in services.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { validateCall } from '../dist/src/core/ipc-policy.js';
import * as plain from '../dist/src/core/plain-errors.js';
import { renderer, appState, server } from '../tools/ui-renderer-fixture.mjs';

const main = await readFile(new URL('../dist/apps/desktop/main.js', import.meta.url), 'utf8');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const shell = main.slice(main.indexOf('async function quit()'), main.indexOf('/** Move the entire profile'));
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

/** The real quit and window functions around stand-in services; `log` is what happened, in order. */
function desktop({ close = async () => {}, running = false, answer = 1, addressClose } = {}) {
  const log = [], step = name => async () => { log.push(name); };
  const backend = { getState: async () => ({ busy: null, server: { processAlive: running } }), needsSafeStop: running, close: async () => { log.push('save and stop'); await close(); } };
  const keepOnline = { close: step('keep-online off'), restore: step('keep-online on'), start: () => log.push('keep-online checks') };
  const app = { quit: () => log.push('exit'), releaseSingleInstanceLock() {}, exit() {} };
  const dialog = { showErrorBox: title => log.push('box: ' + title), showMessageBox: async options => { log.push('message: ' + options.detail); return { response: answer }; } };
  const window = { isDestroyed: () => false, isMinimized: () => false, show() { log.push('show'); }, focus() {}, hide() {}, reload: () => log.push('reload'), webContents: { send() {} } };
  const show = main.slice(main.indexOf('function show()'), main.indexOf('const WINDOW_THEME_BG'));
  return new Function('backend', 'keepOnline', 'publicAddress', 'helpers', 'incomingHandoff', 'app', 'dialog', 'window', 'process', 'log', `
    let quitting=false,appNotice=null,quitAllowed=false,windowDown=false,tray; const confirmForceStop=async()=>true;
    ${show}
    ${shell}
    return { log, quit, show, windowLost: typeof windowLost === 'function' ? windowLost : null, get notice() { return appNotice; }, get quitAllowed() { return quitAllowed; } };`)(
    backend, keepOnline, { close: addressClose ?? step('address off') }, { closeAll: step('helpers off') }, { close() {} }, app, dialog, window, { env: {}, platform: 'win32' }, log);
}

test('a refused Quit turns “keep this group online” back on', async () => {
  const d = desktop({ running: true, close: async () => { throw new Error('The server did not stop in time'); } });
  assert.equal(await d.quit(), false); await settle();
  assert.match(d.notice, /Could not quit safely/);
  assert.deepEqual(d.log.slice(d.log.indexOf('save and stop') + 1).filter(line => line.startsWith('keep-online')), ['keep-online on', 'keep-online checks']);
  assert.equal(d.log.includes('address off'), false);
});

test('a Quit that works does not turn it on again', async () => {
  const d = desktop(); assert.equal(await d.quit(), true); await settle();
  assert.equal(d.log.includes('keep-online on'), false); assert.ok(d.log.includes('exit'));
});

test('a world that was saved and stopped always lets the app close, even if an address does not', async () => {
  const d = desktop({ addressClose: async () => { throw new Error('playit did not answer'); } });
  assert.equal(await d.quit(), true); assert.ok(d.log.includes('exit')); assert.equal(d.notice, null);
});

test('a window that stops for good leaves a running server on, and comes back when asked', async () => {
  const d = desktop({ running: true });
  await d.windowLost('Seed Hosting window stopped', 'The interface stopped unexpectedly.'); await settle();
  assert.equal(d.log.includes('exit'), false, 'players stay online'); assert.equal(d.log.includes('save and stop'), false);
  assert.match(d.log.find(line => line.startsWith('message: ')), /server keeps running/);
  d.show(); assert.ok(d.log.includes('reload'), 'opening the app loads the window again');
  d.log.length = 0; d.show(); assert.equal(d.log.includes('reload'), false, 'only once');
});

test('with nothing running, a lost window closes the app the ordinary way', async () => {
  const d = desktop(); await d.windowLost('Seed Hosting window stopped', 'The interface stopped unexpectedly.');
  assert.ok(d.log.indexOf('save and stop') >= 0 && d.log.indexOf('save and stop') < d.log.indexOf('exit'), d.log.join(', '));
});

test('both ways a window can fail use it', () => {
  for (const event of ['render-process-gone', 'did-fail-load']) {
    const at = main.indexOf(`window.webContents.on('${event}'`), body = main.slice(at, main.indexOf('\n        });', at));
    assert.match(body, /windowLost\(/, event); assert.doesNotMatch(body, /quitAllowed = true/, event);
  }
});

// ------------------------------------------------------------------------------------------------------- notices
const url = 'file:///x', ctx = { senderId: 1, expectedSenderId: 1, isMainFrame: true };
function notices(appNotice, { busy = null, bedrock = null } = {}) {
  const start = main.indexOf("case 'getState':"), end = main.indexOf("case '", main.indexOf('checks.ready', start));
  const dismissAt = main.indexOf("case 'dismissAppNotice':"), dismiss = dismissAt < 0 ? '' : main.slice(dismissAt, main.indexOf("case '", dismissAt + 10));
  const publicAddress = { bedrockNotice: () => bedrock, bedrockStatus: () => ({ state: 'off' }), status: () => ({}), agentApproved: async () => false };
  return new AsyncFunction('backend', 'helperForSelected', 'helpers', 'onboardingChecks', 'publicAddress', 'app', 'incomingHandoff', 'appNotice', `
    let appNoticeAction = null; const syncHolderEndpoint = () => {};
    const call = async (method, p) => { switch (method) { ${main.slice(start, end)} ${dismiss} } }; return call;`)(
    { getState: async () => ({ busy, server: null, servers: [], onboarding: {} }) }, async () => ({ status: async () => ({ running: false }) }), { list: () => [], runningGamePorts: async () => [] }, async () => ({}), publicAddress, { getVersion: () => 't' }, { status: () => null }, appNotice);
}

test('dismissing a notice clears it for good and shows the Bedrock one behind it', async () => {
  const text = 'Auto-start for “A” did not complete: x', call = await notices(text, { bedrock: 'Bedrock players can’t join' });
  assert.equal((await call('getState')).appNotice, text);
  assert.deepEqual(validateCall('dismissAppNotice', { text }, url, url, ctx), { text });
  assert.throws(() => validateCall('dismissAppNotice', { text: 5 }, url, url, ctx));
  await call('dismissAppNotice', { text: 'an older notice' }); assert.equal((await call('getState')).appNotice, text, 'a newer notice stays');
  await call('dismissAppNotice', { text }); assert.equal((await call('getState')).appNotice, 'Bedrock players can’t join');
});

test('“an operation is still in progress” goes away when it has finished', async () => {
  const text = 'An operation is still in progress. Wait until it completes before quitting.';
  assert.equal((await (await notices(text, { busy: 'createSnapshot' }))('getState')).appNotice, text);
  assert.equal((await (await notices(text))('getState')).appNotice, null);
});

test('the dismiss button tells the app', async t => {
  const page = await renderer(t, { ...appState(server()), appNotice: 'Server started, but its public address could not be set up: x' });
  if (await page.locator('#setup-dialog').isVisible()) await page.locator('#setup-later').click();
  await page.locator('#app-notice-dismiss').click();
  assert.deepEqual(await page.evaluate(() => window.fixture.calls.filter(c => c.method === 'dismissAppNotice').map(c => c.payload)), [{ text: 'Server started, but its public address could not be set up: x' }]);
  await page.locator('#app-notice').waitFor({ state: 'hidden' }); // It fades out.
});

// ------------------------------------------------------------------------------------------------------- keyring
test('a Linux PC without a keyring is told what to install', () => {
  const said = plain.keyStoreMissing('linux');
  assert.match(said, /gnome-keyring/); assert.match(said, /sudo apt install/); assert.match(said, /sudo dnf install/); assert.match(said, /sudo pacman -S/); assert.match(said, /sign out/i);
  assert.ok(said.length < 800, 'it fits the start-up error box');
  assert.doesNotMatch(plain.keyStoreMissing('win32'), /apt|gnome/);
  assert.match(main, /isEncryptionAvailable\(\)\)\s*throw new Error\(keyStoreMissing\(process\.platform\)\)/);
});
