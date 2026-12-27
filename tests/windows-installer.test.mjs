import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { selectUpdate } from '../dist/src/core/updater.js';

const asset = (name) => ({ name, size: 5, browser_download_url: `https://github.com/seedhost/seedhost/releases/download/v9.0.0/${name}` });

test('the in-app updater keeps using the zip when a release also has the installer', () => {
  const release = { tag_name: 'v9.0.0', draft: false, prerelease: false, assets: ['SeedHost-9.0.0-win32-x64-setup.exe', 'SeedHost-9.0.0-win32-x64.zip', 'SHA256SUMS.txt'].map(asset) };
  assert.equal(selectUpdate([release], '8.0.0', 'win32', 'x64')?.asset?.name, 'SeedHost-9.0.0-win32-x64.zip');
  assert.equal(selectUpdate([{ ...release, assets: release.assets.filter((a) => !a.name.endsWith('.zip')) }], '8.0.0', 'win32', 'x64'), null, 'an installer alone is not an update');
});

test('the installer never closes a running SeedHost and keeps its uninstaller out of the app folder', async () => {
  const script = await readFile(new URL('../packaging/windows/installer.iss', import.meta.url), 'utf8');
  assert.match(script, /^CloseApplications=no$/m); assert.match(script, /^PrivilegesRequired=lowest$/m);
  assert.match(script, /^UninstallFilesDir=\{app\} Uninstall$/m, 'the updater refuses, or deletes, anything extra in {app}');
  assert.doesNotMatch(script.slice(script.indexOf('[UninstallDelete]'), script.indexOf('[Code]')), /filesandordirs; Name: "\{app\}"|userappdata/, 'worlds and foreign files must survive');
});

test('releases ship the installer next to the zip', async () => {
  const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.match(workflow, /node tools\/package-installer\.mjs/); assert.match(workflow, /win32-x64\.zip/);
});
