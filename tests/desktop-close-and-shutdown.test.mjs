// The real app window: Alt+F4 follows the close button's setting, and Windows shutting down while a server runs saves the
// world first. Windows' own question ("may the session end?") is sent to this one test window: nothing is shut down.
// Isolated profile and a stand-in server process: never real Minecraft.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { _electron as electron } from 'playwright';
import { desktopArtifactLaunch } from '../tools/desktop-artifact-launch.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await check()) return true; return false; };
async function launch(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'seedhost-close-')), env = { ...process.env, SEEDHOST_TEST_LOOPBACK: '1' }; delete env.ELECTRON_RUN_AS_NODE; delete env.SEEDHOST_ACCOUNT_SERVICE;
  const app = await electron.launch({ ...desktopArtifactLaunch(process.cwd(), path.join(root, 'profile')), env }), f = { app, root, closed: false }; app.on('close', () => { f.closed = true; });
  t.after(async () => { if (!f.closed) { app.process().kill(); await until(() => f.closed, 5000); } await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {}); });
  f.page = await app.firstWindow(); await f.page.waitForFunction(() => document.querySelector('#activity-message')?.textContent.startsWith('Ready'));
  f.call = (method, payload) => f.page.evaluate(([m, p]) => p === undefined ? window.seedhost.call(m) : window.seedhost.call(m, p), [method, payload]);
  f.visible = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible());
  f.close = () => app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].close(); }); // What Alt+F4 and the taskbar do.
  f.server = async () => {
    const source = path.join(root, 'source'); await mkdir(source); await writeFile(path.join(source, 'eula.txt'), 'eula=true\n'); await writeFile(path.join(source, 'server.properties'), 'server-port=0\n');
    // Saves its world only when it is asked to stop.
    const script = path.join(root, 'server.mjs'); await writeFile(script, `import fs from 'node:fs';console.log('Done (1.0s)! For help, type "help"');process.stdin.on('data',d=>{if(String(d).includes('stop'))setTimeout(()=>{fs.writeFileSync('saved.txt','saved on stop');process.exit(0)},1500)});setTimeout(()=>{},600000);`);
    await app.evaluate(({ dialog }, source) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] }); dialog.showMessageBox = async () => ({ response: 1 }); }, source);
    await f.call('importServer'); await f.call('saveProfile', { executable: process.execPath, args: [script] }); await f.call('startServer');
    const { server } = await f.call('getState'); assert.equal(server.state, 'running'); return server;
  };
  return f;
}
/** Ask the window the question Windows asks every window before a shutdown. False: "wait, I'm not done". */
async function mayEndSession(app) {
  const handle = await app.evaluate(({ BrowserWindow }) => { const b = BrowserWindow.getAllWindows()[0].getNativeWindowHandle(); return String(b.length === 8 ? b.readBigUInt64LE() : b.readUInt32LE()); });
  const script = `Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, IntPtr l, uint f, uint t, out IntPtr r);'; $r=[IntPtr]::Zero; $ok=[W.U]::SendMessageTimeout([IntPtr]${handle},0x11,[IntPtr]::Zero,[IntPtr]::Zero,2,8000,[ref]$r); "$ok $r"`;
  const out = await new Promise((resolve, reject) => execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout.trim())));
  assert.notEqual(out.split(' ')[0], '0', 'the window answered'); return out.split(' ')[1] !== '0';
}

test('Alt+F4 hides to the tray or quits safely, as the close button is set', { timeout: 90000 }, async t => {
  const f = await launch(t); await f.close(); assert.ok(await until(async () => !await f.visible(), 5000), 'hidden to the tray'); assert.equal(f.closed, false);
  await f.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show());
  await f.page.evaluate(() => { const quit = document.querySelector('input[name="close"][value="quit"]'); quit.checked = true; quit.dispatchEvent(new Event('change', { bubbles: true })); });
  const server = await f.server(); await f.close().catch(() => {}); assert.ok(await until(() => f.closed, 30000), 'the app quit');
  assert.equal(await readFile(path.join(server.serverDir, 'saved.txt'), 'utf8'), 'saved on stop');
});

test('a Windows shutdown waits until the running server has saved, and is never held up without one', { timeout: 90000, skip: process.platform !== 'win32' }, async t => {
  const f = await launch(t); assert.equal(await mayEndSession(f.app), true, 'nothing runs: Windows may go on');
  const server = await f.server(); await f.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
  assert.equal(await mayEndSession(f.app), false, 'Windows is asked to wait');
  assert.ok(await until(() => f.closed, 30000), 'the app closes by itself, so the shutdown goes on');
  assert.equal(await readFile(path.join(server.serverDir, 'saved.txt'), 'utf8'), 'saved on stop');
  const state = JSON.parse(await readFile(path.join(f.root, 'profile', 'state.json'), 'utf8')); assert.notEqual(state.servers[0].snapshotId, server.snapshotId, 'with a final backup');
});
