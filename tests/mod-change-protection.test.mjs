import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { writeModIndex } from '../dist/src/core/mod-index.js';
import { modsDirectory } from '../dist/src/core/mods.js';
import { fabricServerDir, fakeModrinth, modJar } from './fabric-fixtures.mjs';

for (const how of ['unchanged', 'single', 'bulk', 'other side', 'during lookup', 'during preflight']) {
  test(`Update cannot replace the player's jar using stale provenance: ${how}`, async t => {
    const root = await mkdtemp(path.join(process.env.TMPDIR, 'mod-update-id-'));
    const source = await fabricServerDir(root, path.join(root, 'original'));
    const projects = [];
    for (const title of ['Lights', 'Trees']) {
      const slug = title.toLowerCase();
      const versions = [];
      for (const v of [1, 2]) {
        const number = `${v}.0.0`;
        const bytes = await modJar(root, { id: slug, name: title, version: number });
        versions.push({ id: `${slug}v0${v}`, number, bytes, date: `2026-0${v}-01T00:00:00Z` });
      }
      projects.push({ id: `${title}01`, title, slug, versions });
    }
    const { client } = await fakeModrinth(t, projects);
    // Existing fixture provides hash and version lookups, not GET /projects (display details).
    client.projects = async ids => projects.filter(p => ids.includes(p.id));
    const app = new SeedHostApplication(path.join(root, 'profile'), await createIdentity(), { modrinth: client, groupHandbackCheckMs: 0 });
    await app.open();
    t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
    await app.importExisting(source, true);
    const { serverDir } = (await app.getState()).server;
    await app.installMod({ projectId: 'Lights01', versionId: 'lightsv01', targets: how === 'other side' ? ['server', 'client'] : ['server'] });
    const name = 'lights-1.0.0.jar';
    const folder = path.join(serverDir, how === 'other side' ? 'seedhost-client-mods' : 'mods');
    const changed = path.join(folder, name);
    if (!['unchanged', 'during lookup', 'during preflight'].includes(how)) await writeFile(changed, projects[1].versions[0].bytes);
    const before = await app.describeInstalledMods();
    const banner = before.mods.find(mod => mod.kind === 'server');
    assert.equal(banner.title, ['single', 'bulk'].includes(how) ? 'Trees' : 'Lights');
    assert.equal(banner.update.versionNumber, '2.0.0');
    if (how === 'during lookup') {
      const real = client.updateFor.bind(client);
      client.updateFor = async (...args) => {
        client.updateFor = real;
        const selected = await real(...args);
        await writeFile(changed, projects[1].versions[0].bytes);
        return selected;
      };
    }
    if (how === 'during preflight') {
      const guard = app.guardModChange.bind(app);
      app.guardModChange = async (...args) => {
        await writeFile(changed, projects[1].versions[0].bytes);
        return guard(...args);
      };
    }
    const result = await (how === 'bulk' ? app.updateAllMods() : app.updateMod({ kind: 'server', name })).catch(e => e.message);
    const after = await app.describeInstalledMods();
    console.log({ how, banner: banner.title, result, files: await readdir(folder), after: after.mods.map(mod => mod.title) });
    if (how === 'unchanged') assert.equal(result.updated, true);
    else {
      const intact = await readFile(changed).then(buf => buf.equals(projects[1].versions[0].bytes), () => false);
      const correct = await readFile(path.join(folder, 'trees-2.0.0.jar')).then(buf => buf.equals(projects[1].versions[1].bytes), () => false);
      assert.ok(intact || (correct && how !== 'other side'), 'must keep Trees or apply its advertised update, never silently substitute Lights');
    }
  });
}

for (const [loader, kind] of [['fabric', 'server'], ['fabric', 'client'], ['paper', 'server']]) {
  test(`switching version must not replace a previously parked ${loader} ${kind} jar`, async t => {
    const serverDir = await mkdtemp(path.join(process.env.TMPDIR, 'park-probe-'));
    t.after(() => rm(serverDir, { recursive: true, force: true, maxRetries: 5 }));
    const active = modsDirectory(serverDir, kind, loader);
    const parked = path.join(serverDir, 'mods-turned-off', kind === 'client' ? 'client' : '');
    await mkdir(active);
    await mkdir(parked, { recursive: true });
    const name = 'lighting.jar';
    await writeFile(path.join(active, name), 'newly disabled');
    await writeFile(path.join(parked, name), 'previously disabled');
    await writeModIndex(serverDir, { version: 1, target: { loader, gameVersion: '1.21.1' }, mods: [] });
    await SeedHostApplication.prototype.turnOffMods({ serverDir }, 'lights', [{ kind, name }], [loader, 'vanilla']);
    assert.equal(await readFile(path.join(parked, name), 'utf8'), 'previously disabled');
    assert.deepEqual(await readdir(active), []);
    const bytes = await Promise.all((await readdir(parked)).map(file => readFile(path.join(parked, file), 'utf8')));
    assert.deepEqual(bytes.sort(), ['newly disabled', 'previously disabled']);
  });
}
