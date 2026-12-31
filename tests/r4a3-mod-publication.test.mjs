import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { readModIndex, sourceMatches, writeModIndex } from '../dist/src/core/mod-index.js';
import { assertModInstallComplete } from '../dist/src/core/mod-transaction.js';
import { fakeModrinth, fabricServerDir, modJar } from './fabric-fixtures.mjs';

for (const point of ['download', 'index flush']) test(`a pinned dependency replaced during ${point} must survive and block the install`, async t => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'mod-dependency-'));
  const dir = await fabricServerDir(root, path.join(root, 'world'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const { installMod } = await import('../dist/src/core/mod-install.js');
  const old = await modJar(root, { id: 'base', name: 'Base' });
  const replacement = await modJar(root, { id: 'other', name: 'Other' });
  const addon = await modJar(root, { id: 'addon', name: 'Addon', depends: { base: '*' } });
  const { client } = await fakeModrinth(t, [
    { id: 'Base1234', slug: 'base', title: 'Base', versions: [{ id: 'BaseV001', number: '1', bytes: old }] },
    { id: 'Addon123', slug: 'addon', title: 'Addon', versions: [{ id: 'AddonV01', number: '1', bytes: addon,
      dependencies: [{ project_id: 'Base1234', version_id: 'BaseV001' }] }] },
  ]);
  const add = projectId => installMod(dir, path.join(root, 'stage'), client, { projectId, targets: ['server'] });
  await add('Base1234');
  const file = path.join(dir, 'mods', 'base-1.jar');
  const download = client.download.bind(client);
  const open = fs.open;
  if (point === 'download') t.mock.method(client, 'download', async (...args) => {
    const result = await download(...args);
    await fs.writeFile(file, replacement);
    return result;
  }, { times: 1 });
  else fs.open = async (name, ...args) => {
    const handle = await open(name, ...args);
    if (path.basename(name).startsWith('seedhost-mods.json.') && name.endsWith('.tmp')) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { await sync(); await fs.writeFile(file, replacement); };
    }
    return handle;
  };
  syncBuiltinESMExports();
  let result;
  try { result = await add('Addon123').catch(error => error); }
  finally { fs.open = open; syncBuiltinESMExports(); }
  assert.ok((await fs.readFile(file)).equals(replacement));
  t.diagnostic(`pinned dependency changed: ${result.message || 'reported success'}`);
  assert.ok(result instanceof Error);
  assert.deepEqual(await fs.readdir(path.join(dir, 'mods')), ['base-1.jar']);
  await assertModInstallComplete(dir);
  await fs.writeFile(file, old);
  await add('Addon123');
  assert.ok((await fs.readFile(path.join(dir, 'mods', 'addon-1.jar'))).equals(addon));
});

for (const mode of ['ordinary', 'server bytes', 'client bytes', 'account ABA', 'index sync ABA', 'change target']) {
  test(`the last copy of a Modrinth batch must still match the approved install: ${mode}`, async t => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'mod-publish-'));
    const source = await fabricServerDir(root, path.join(root, 'Original'));
    const identity = await createIdentity();
    const bytes = await modJar(root, { id: 'light', name: 'Light' });
    const { client } = await fakeModrinth(t, [{ id: 'Light123', slug: 'light', title: 'Light', versions: [{ id: 'LightV01', number: '1.0.0', bytes }] }]);
    const open = () => new SeedHostApplication(path.join(root, 'app'), identity, { modrinth: client, groupHandbackCheckMs: 0 });
    let app = open();
    t.after(async () => { await app.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
    await app.open(); await app.importExisting(source, true);
    const { serverDir, id } = app.activeServer();
    const index = await readModIndex(serverDir);
    const premium = { accountGeneration: 1, async chatAgent() {
      return { content: '', model: 'fixture', quota: null, toolCalls: [{ id: 'tool', type: 'function', function: {
        name: 'install_modrinth_mod', arguments: JSON.stringify({ projectId: 'Light123', title: 'Light' }),
      } }] };
    } };
    const helper = new AgenticHelper(app, premium);
    const proposal = (await helper.sendUserMessage('Install Light')).reply.proposals[0];
    const { copyFile, link, open: openFile } = fs;
    let fired = false;
    if (mode === 'index sync ABA') fs.open = async (name, ...args) => {
      const handle = await openFile(name, ...args);
      if (path.dirname(name) === serverDir && path.basename(name).startsWith('seedhost-mods.json.') && name.endsWith('.tmp')) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { await sync(); fired = true; premium.accountGeneration += 2; };
      }
      return handle;
    };
    fs.copyFile = async (from, to, ...args) => {
      await copyFile(from, to, ...args);
      if (!path.basename(to).startsWith('.seedhost-adding-')) return;
      const side = path.basename(path.dirname(to)) === 'mods' ? 'server' : 'client';
      if (mode === side + ' bytes') {
        fired = true;
        const damaged = await fs.readFile(to);
        damaged[10] ^= 1; // Same length and structure; not the bytes the user selected.
        await fs.writeFile(to, damaged);
      }
    };
    fs.link = async (from, to) => {
      await link(from, to);
      if (!fired && path.basename(from).startsWith('.seedhost-adding-') && mode === 'account ABA') {
        fired = true; premium.accountGeneration += 2;
      }
    };
    if (mode === 'change target') {
      const download = client.download.bind(client);
      t.mock.method(client, 'download', async (...args) => {
        const file = await download(...args);
        fired = true;
        await writeModIndex(serverDir, { ...index, target: { loader: 'fabric', gameVersion: '26.3' } });
        return file;
      }, { times: 1 });
    }
    syncBuiltinESMExports();
    let result;
    try { result = await helper.approveProposal(proposal.id); }
    finally { fs.copyFile = copyFile; fs.link = link; fs.open = openFile; syncBuiltinESMExports(); }
    await app.close(); app = open(); await app.open();
    const disk = await readModIndex(serverDir);
    const verified = await Promise.all(disk.mods.map(entry => sourceMatches(serverDir, entry)));
    t.diagnostic(`status=${result.status} ${result.resultMessage} target=${disk.target.gameVersion} verified=[${verified}]`);
    assert.equal(app.activeServer().id, id);
    assert.deepEqual(await fs.readdir(path.join(source, 'mods')), []);
    if (mode === 'ordinary') assert.equal(result.status, 'applied');
    else {
      assert.ok(fired);
      assert.equal(result.status, 'failed');
      assert.equal(disk.mods.length, 0);
      assert.deepEqual(await fs.readdir(path.join(serverDir, 'mods')), []);
      await assert.rejects(fs.access(path.join(serverDir, 'seedhost-client-mods', 'light-1.0.0.jar')), { code: 'ENOENT' });
      assert.equal(disk.target.gameVersion, mode === 'change target' ? '26.3' : '26.4');
      await assertModInstallComplete(serverDir);
      if (mode === 'change target') await writeModIndex(serverDir, index);
      await app.installMod({ serverId: id, projectId: 'Light123' });
    }
    const installed = (await readModIndex(serverDir)).mods;
    assert.deepEqual(installed.map(mod => mod.kind).sort(), ['client', 'server']);
    for (const mod of installed) {
      assert.equal(mod.source.projectId, 'Light123');
      assert.equal(mod.source.versionId, 'LightV01');
      assert.ok(await sourceMatches(serverDir, mod));
      const file = path.join(serverDir, mod.kind === 'server' ? 'mods' : 'seedhost-client-mods', mod.name);
      assert.ok((await fs.readFile(file)).equals(bytes));
    }
  });
}
