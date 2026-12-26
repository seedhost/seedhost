// The Scoop, AUR and winget manifests all name one release, with its real download names and checksums.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { updatePackaging } from '../tools/update-packaging.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
async function read(root) {
  const text = file => readFile(path.join(root, 'packaging', file), 'utf8'), base = 'winget/manifests/s/SeedHost/SeedHost', folders = await readdir(path.join(root, 'packaging', base));
  const winget = (await Promise.all((await readdir(path.join(root, 'packaging', base, folders[0]))).map(name => text(`${base}/${folders[0]}/${name}`)))).join('\n');
  return { scoop: JSON.parse(await text('scoop/seedhost.json')), pkgbuild: await text('aur/PKGBUILD'), srcinfo: await text('aur/.SRCINFO'), winget, folders, readme: await text('README.md') };
}
function consistent(m, version) {
  const windows = m.scoop.architecture['64bit'].hash, linux = /sha256sums=\('([a-f0-9]{64})'\)/.exec(m.pkgbuild)[1];
  assert.equal(m.scoop.version, version); assert.equal(m.scoop.architecture['64bit'].url, `https://github.com/seedhost/seedhost/releases/download/v${version}/SeedHost-${version}-win32-x64.zip`);
  assert.match(m.pkgbuild, new RegExp(`^pkgver=${version}$`, 'm')); assert.ok(m.srcinfo.includes(`pkgver = ${version}\n`)); assert.ok(m.srcinfo.includes(`/v${version}/SeedHost-${version}-linux-x64.tar.gz`)); assert.ok(m.srcinfo.includes(`sha256sums = ${linux}`));
  assert.deepEqual(m.folders, [version]); assert.equal(m.winget.match(new RegExp(`^PackageVersion: ${version}$`, 'gm')).length, 3); assert.ok(m.winget.includes(`InstallerSha256: ${windows.toUpperCase()}`)); assert.ok(m.winget.includes(`/v${version}/SeedHost-${version}-win32-x64.zip`));
  for (const text of [m.srcinfo, m.winget, m.readme]) for (const [, found] of text.matchAll(/(?:\bv|SeedHost-|seedhost-bin )(\d+\.\d+\.\d+)/g)) assert.equal(found, version);
  return { windows, linux };
}

test('the manifests in this repository agree with each other', async () => {
  const m = await read(repo); consistent(m, m.scoop.version);
});

test('one command moves every manifest to a release, and refuses one without the right files', async t => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'sh-packaging-')); t.after(() => rm(root, { recursive: true, force: true })); await cp(path.join(repo, 'packaging'), path.join(root, 'packaging'), { recursive: true });
  const sums = `${'a'.repeat(64)}  SeedHost-9.8.7-linux-x64.tar.gz\n${'b'.repeat(64)}  SeedHost-9.8.7-win32-x64.zip\n`;
  await assert.rejects(updatePackaging(root, '9.8.6', sums, '2026-12-25'), /not in that release/); consistent(await read(root), (await read(repo)).scoop.version);
  for (let i = 0; i < 2; i++) { await updatePackaging(root, '9.8.7', sums, '2026-12-25'); assert.deepEqual(consistent(await read(root), '9.8.7'), { windows: 'b'.repeat(64), linux: 'a'.repeat(64) }); }
  await assert.rejects(updatePackaging(root, '1.2.0-beta', sums, '2026-12-25'), /stable/);
});
