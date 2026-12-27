// Builds the Windows installer from an already packaged app folder and proves it works.
//   node tools/package-installer.mjs <SeedHost-win32-x64 folder> <version> <output folder>
// Needs Inno Setup 6 (on GitHub's Windows runners; elsewhere set ISCC to the path of ISCC.exe).
//
// The proof uses a second build named "SeedHost Installer Check" in a temporary folder, so it never touches a real
// SeedHost on this PC: install, compare every file, imitate an in-app update, install over it, uninstall.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [source, version, output] = process.argv.slice(2);
if (process.platform !== 'win32') throw new Error('The Windows installer can only be built on Windows');
if (!source || !output || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version ?? '')) throw new Error('Usage: node tools/package-installer.mjs <packaged folder> <version> <output folder>');
const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../packaging/windows/installer.iss');
const iscc = [process.env.ISCC, path.join(process.env['ProgramFiles(x86)'] ?? '', 'Inno Setup 6', 'ISCC.exe'), path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Inno Setup 6', 'ISCC.exe')].find((file) => file && existsSync(file));
if (!iscc) throw new Error('Inno Setup 6 was not found. Install it, or set ISCC to the path of ISCC.exe');
const app = path.resolve(source);
assert.ok(existsSync(path.join(app, 'SeedHost.exe')), `${app} has no SeedHost.exe`);

function run(file, args, name) {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: 15 * 60_000, windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`${name} failed (${result.error?.message ?? 'exit ' + result.status})\n${(result.stdout ?? '').slice(-3000)}${(result.stderr ?? '').slice(-3000)}`);
}
// Windows version fields are numbers only; a pre-release uses the numbers of its version.
const build = (folder, name, fileName) => run(iscc, ['/Qp', `/DAppVersion=${version.split('-')[0]}`, `/DSourceDir=${app}`, `/DOutputDir=${folder}`, `/DOutputName=${fileName}`, `/DAppName=${name}`, script], 'Inno Setup');
async function inventory(folder, prefix = '') {
  const files = new Map();
  for (const entry of await readdir(path.join(folder, prefix), { withFileTypes: true })) {
    const relative = path.join(prefix, entry.name);
    if (entry.isDirectory()) for (const [key, value] of await inventory(folder, relative)) files.set(key, value);
    else files.set(relative, createHash('sha256').update(await readFile(path.join(folder, relative))).digest('hex'));
  }
  return files;
}
// The uninstaller finishes in a copy of itself, after the process that was started has ended.
async function gone(file) {
  for (let i = 0; i < 120 && existsSync(file); i++) await new Promise((resolve) => setTimeout(resolve, 500));
  return !existsSync(file);
}

const out = path.resolve(output), fileName = `SeedHost-${version}-win32-x64-setup`;
await mkdir(out, { recursive: true });
build(out, 'SeedHost', fileName);

const NAME = 'SeedHost Installer Check';
const temp = await mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'seedhost-installer-'));
try {
  build(temp, NAME, 'check');
  const target = path.join(temp, 'app'), uninstall = path.join(temp, 'app Uninstall'), startMenu = path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', NAME + '.lnk');
  const install = () => run(path.join(temp, 'check.exe'), ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', `/DIR=${target}`, `/LOG=${path.join(temp, 'install.log')}`], 'The installer');
  const wanted = await inventory(app);

  install();
  assert.deepEqual(await inventory(target), wanted, 'the installed files must be exactly the packaged app, or the in-app updater refuses the folder');
  assert.ok(existsSync(startMenu), 'no Start menu shortcut');

  // An in-app update replaces the folder and can bring files this installer has never seen.
  await writeFile(path.join(target, 'resources', 'from-an-update.txt'), 'x');
  install();
  assert.deepEqual(await inventory(target), wanted, 'installing again must clear what an older build left');

  await writeFile(path.join(target, 'new-in-an-update.dll'), 'x');
  await writeFile(path.join(target, 'resources', 'from-an-update.txt'), 'x');
  const uninstaller = (await readdir(uninstall)).find((name) => /^unins\d+\.exe$/.test(name));
  assert.ok(uninstaller, 'no uninstaller');
  run(path.join(uninstall, uninstaller), ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], 'The uninstaller');
  assert.ok(await gone(target), `the uninstaller left ${existsSync(target) ? (await readdir(target)).join(', ') : ''}`);
  assert.ok(await gone(uninstall) && await gone(startMenu), 'the uninstaller left its own folder or the shortcut');
  console.log(`INSTALLER_FILES_VERIFIED=${wanted.size}`);
} finally { await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); }

const file = path.join(out, fileName + '.exe');
console.log('INSTALLER=' + file);
console.log('INSTALLER_BYTES=' + (await stat(file)).size);
