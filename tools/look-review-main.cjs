// REVIEW-ONLY window for comparing looks: `electron tools/look-review-main.cjs --profile-root=<dir> --title=<name> [--bounds=x,y,w,h] [--hidden]`
const { app, BrowserWindow, ipcMain, clipboard } = require('electron');
const path = require('node:path');
const arg = name => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
if (!arg('profile-root')) throw new Error('Isolated --profile-root required');
app.setPath('userData', arg('profile-root'));
app.whenReady().then(async () => {
  const [x, y, width, height] = (arg('bounds') || ',,1280,820').split(',').map(v => (v === '' ? undefined : Number(v))), hidden = process.argv.includes('--hidden');
  const w = new BrowserWindow({ x: hidden ? -6000 : x, y, width, height, minWidth: 960, minHeight: 660, frame: false, show: false, title: arg('title'), focusable: !hidden, skipTaskbar: hidden, icon: path.join(__dirname, '../apps/desktop/icon.png'), webPreferences: { backgroundThrottling: !hidden, preload: path.join(__dirname, 'look-review-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false } });
  w.on('page-title-updated', event => event.preventDefault());
  ipcMain.handle('fixture:window', (_e, method) => {
    if (method === 'windowMinimize') w.minimize();
    if (method === 'windowClose') w.close();
    if (method === 'windowToggleFullscreen') w.setFullScreen(!w.isFullScreen());
    if (method === 'windowToggleMaximize') { if (w.isFullScreen()) w.setFullScreen(false); else if (w.isMaximized()) w.unmaximize(); else w.maximize(); }
    return { fullScreen: w.isFullScreen(), maximized: w.isMaximized() };
  });
  ipcMain.handle('fixture:clipboard', (_e, op, text) => { if (op === 'write') clipboard.writeText(String(text)); return clipboard.readText(); });
  await w.loadFile(path.join(__dirname, '../apps/desktop/index.html'));
  if (hidden) { w.showInactive(); w.setPosition(-6000, 0); } else w.show();
});
app.on('window-all-closed', () => app.quit());
