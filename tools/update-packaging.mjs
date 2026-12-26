// Bring the Scoop, AUR and winget manifests to a published release, using that release's own SHA256SUMS.txt.
// node tools/update-packaging.mjs <version> [folder]   (folder: another repository root; default this one)
import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WINGET = 'packaging/winget/manifests/s/SeedHost/SeedHost';

/** `sums` is the release's SHA256SUMS.txt; `date` its publication day (YYYY-MM-DD). */
export async function updatePackaging(root, version, sums, date) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Package managers get stable releases only: use X.Y.Z');
  const hash = name => {
    const found = sums.split(/\r?\n/).map(line => /^([a-f0-9]{64})\s+\*?(\S+)$/.exec(line)).find(row => row?.[2] === name)?.[1];
    if (!found) throw new Error(`${name} is not in that release's SHA256SUMS.txt`);
    return found;
  };
  const windows = hash(`SeedHost-${version}-win32-x64.zip`), linux = hash(`SeedHost-${version}-linux-x64.tar.gz`);
  const edit = async (file, change) => { const at = path.join(root, file), before = await readFile(at, 'utf8'); await writeFile(at, change(before)); };
  const links = text => text.replace(/releases\/(download|tag)\/v\d+\.\d+\.\d+/g, `releases/$1/v${version}`).replace(/SeedHost-\d+\.\d+\.\d+-/g, `SeedHost-${version}-`);
  await edit('packaging/scoop/seedhost.json', text => {
    const manifest = JSON.parse(text); manifest.version = version;
    Object.assign(manifest.architecture['64bit'], { url: links(manifest.architecture['64bit'].url), hash: windows });
    return JSON.stringify(manifest, null, 4) + '\n';
  });
  await edit('packaging/aur/PKGBUILD', text => text.replace(/^pkgver=.*$/m, `pkgver=${version}`).replace(/^pkgrel=.*$/m, 'pkgrel=1').replace(/^sha256sums=.*$/m, `sha256sums=('${linux}')`));
  await edit('packaging/aur/.SRCINFO', text => links(text).replace(/pkgver = .*/, `pkgver = ${version}`).replace(/pkgrel = .*/, 'pkgrel = 1').replace(/sha256sums = .*/, `sha256sums = ${linux}`));
  const [old] = (await readdir(path.join(root, WINGET))).filter(name => /^\d+\.\d+\.\d+$/.test(name));
  if (old !== version) { await rm(path.join(root, WINGET, version), { recursive: true, force: true }); await rename(path.join(root, WINGET, old), path.join(root, WINGET, version)); }
  for (const name of await readdir(path.join(root, WINGET, version))) {
    await edit(`${WINGET}/${version}/${name}`, text => links(text).replace(/^PackageVersion: .*$/m, `PackageVersion: ${version}`)
      .replace(/^ReleaseDate: .*$/m, `ReleaseDate: ${date}`).replace(/^( *InstallerSha256: ).*$/m, `$1${windows.toUpperCase()}`));
  }
  await edit('packaging/README.md', text => text.replace(/(targeting \*\*`v|official \[`v|releases\/tag\/v|SeedHost[\\/]SeedHost[\\/]|version |seedhost-bin )\d+\.\d+\.\d+/g, `$1${version}`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const version = process.argv[2] ?? '', root = path.resolve(process.argv[3] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const get = async url => { const reply = await fetch(url, { headers: { 'user-agent': 'seedhost-packaging' } }); if (!reply.ok) throw new Error(`${url}: HTTP ${reply.status}`); return reply; };
  const release = await (await get(`https://api.github.com/repos/seedhost/seedhost/releases/tags/v${version}`)).json();
  if (release.draft || release.prerelease) throw new Error(`v${version} is not a published stable release`);
  await updatePackaging(root, version, await (await get(`https://github.com/seedhost/seedhost/releases/download/v${version}/SHA256SUMS.txt`)).text(), release.published_at.slice(0, 10));
  console.log(`Scoop, AUR and winget manifests now point at v${version}. (seedhost/scoop-bucket updates itself.)`);
}
