// Sinytra Connector runs Fabric mods on Forge and NeoForge; real modpacks (Zombie Invade 100 Days) rely on it, and the
// start check refused them. Fixture jars only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { checkMods, readServerMods } from '../dist/src/core/mod-preflight.js';
import { writeZip } from '../dist/src/core/zip.js';

const toml = (id, version, deps = '') => `modLoader="javafml"\nloaderVersion="[47,)"\n[[mods]]\nmodId="${id}"\nversion="${version}"\ndisplayName="${id}"\n${deps}`;
const fabric = over => JSON.stringify({ schemaVersion: 1, id: 'fabmod', version: '1.0', name: 'Fab', depends: { fabricloader: '>=0.14', 'fabric-api': '*', minecraft: '~1.20.1' }, ...over });
async function folder(t, connector) {
  const dir = await mkdtemp(path.join(process.env.TMPDIR, 'connector-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const jar = (name, entries) => writeZip(path.join(dir, name), Object.entries(entries).map(([entry, data]) => ({ name: entry, data: Buffer.from(data) })));
  await jar('fab.jar', { 'fabric.mod.json': fabric() });
  await jar('extras.jar', { 'META-INF/mods.toml': toml('connectorextras', '1.11.2', '[[dependencies.connectorextras]]\nmodId="connectormod"\nmandatory=true\nversionRange="[1.0.0-beta.18,)"\nside="BOTH"\n') });
  if (connector) {
    await jar('inner.tmp', { 'META-INF/mods.toml': toml('connectormod', '1.0.0-beta.47+1.20.1') });
    const inner = await readFile(path.join(dir, 'inner.tmp')); await rm(path.join(dir, 'inner.tmp'));
    // The published jar has no mod metadata of its own: the manifest (wrapped at 72 bytes) names the real mod inside.
    await jar('Connector.jar', { 'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\nEmbedded-Dependencies-Mod: META-INF/jarjar/Connector-1.0.0-beta.47+1.20.\r\n 1-mod.jar\r\n\r\n', 'META-INF/jarjar/Connector-1.0.0-beta.47+1.20.1-mod.jar': inner });
  }
  return dir;
}
const check = async (dir, platform, gameVersion) => checkMods({ platform, gameVersion, loaderVersion: '47.4.10', javaMajor: 17 }, await readServerMods(dir));

test('with Connector installed, Fabric mods are fine on Forge and NeoForge', async t => {
  const dir = await folder(t, true);
  assert.deepEqual(await check(dir, 'forge', '1.20.1'), []);
  assert.deepEqual(await check(dir, 'neoforge', '1.21.1'), (await check(dir, 'neoforge', '1.21.1')).filter(issue => issue.file !== 'fab.jar'));
});

test('without Connector they are still refused, and so is what needs Connector', async t => {
  assert.deepEqual((await check(await folder(t, false), 'forge', '1.20.1')).map(issue => `${issue.kind} ${issue.file}`), ['wrong-loader fab.jar', 'missing extras.jar']);
});
