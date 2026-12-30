import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { readModIndex, sourceMatches } from '../dist/src/core/mod-index.js';
import { fakeModrinth, fabricServerDir, modJar } from './fabric-fixtures.mjs';

const target = { loader: 'fabric', gameVersion: '26.4' };
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'project-binding-'));
  const projects = [];
  for (const slug of ['light', 'trees']) {
    const versions = [];
    for (const v of [1, 2]) versions.push({ id: `${slug}V0${v}`, number: String(v),
      bytes: await modJar(root, { id: slug, name: slug, version: `${v}.0.0` }), date: `2026-0${v}-01T00:00:00Z` });
    projects.push({ id: `${slug}123`, title: slug, slug, versions });
  }
  const { client } = await fakeModrinth(t, projects);
  const json = client.json.bind(client);
  return { root, client, json, projects };
}

for (const mode of ['wrong hash entry', 'wrong installed project', 'normal']) {
  test(`an update must not remove an unindexed jar on contradictory Modrinth metadata: ${mode}`, async t => {
    const { root, client, json, projects } = await fixture(t);
    const source = await fabricServerDir(root, path.join(root, 'source'));
    const identity = await createIdentity();
    const open = () => new SeedHostApplication(path.join(root, 'app'), identity, { groupHandbackCheckMs: 0, modrinth: client });
    let app = open();
    t.after(async () => { await app.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
    await app.open(); await app.importExisting(source, true);
    const dir = app.activeServer().serverDir;
    const name = 'manual.jar';
    const file = path.join(dir, 'mods', name), before = projects[0].versions[0].bytes;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, before);
    client.projects = async ids => projects.filter(p => ids.includes(p.id));
    let altered = 0;
    const mock = t.mock.method(client, 'json', async (route, body) => {
      const data = await json(route, body);
      if (mode === 'wrong hash entry' && route === '/version_files') {
        // A response keyed by the requested hash but describing an entirely different file and project.
        const other = await json('/version/treesV01');
        assert.notEqual(other.files[0].hashes.sha512, body.hashes[0]);
        data[body.hashes[0]] = other; altered++;
      }
      if (mode === 'wrong installed project' && route.startsWith('/project/light123/version?')) {
        data.find(v => v.id === 'lightV01').project_id = 'trees123'; altered++;
      }
      return data;
    });
    const update = () => app.updateMod({ kind: 'server', name });
    const result = await update().catch(error => error);
    mock.mock.restore();
    await app.close(); app = open(); await app.open();
    t.diagnostic(`result=${result.message || result.title}, after reopen: ${(await fs.readdir(path.dirname(file))).join(',')}`);
    if (mode !== 'normal') {
      assert.ok(altered > 0);
      assert.ok(result instanceof Error);
      assert.ok((await fs.readFile(file)).equals(before));
      assert.ok(!(await readModIndex(dir)).mods.some(m => m.source.projectId === 'trees123'));
      assert.equal((await update()).updated, true);
    } else assert.equal(result.updated, true);
    const [installed] = (await readModIndex(dir)).mods;
    assert.equal(installed.source.projectId, 'light123');
    assert.equal(installed.source.versionId, 'lightV02');
    assert.ok(await sourceMatches(dir, installed));
    assert.ok((await fs.readFile(path.join(dir, 'mods', installed.name))).equals(projects[0].versions[1].bytes));
  });
}

test('server upgrade and optimizer lookups refuse a foreign project or a different pin but still take real aliases', async t => {
  const { root, client, json } = await fixture(t);
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  assert.equal((await client.compatibleVersion('light', target)).projectId, 'light123');
  assert.equal((await client.version('lightV01')).id, 'lightV01');
  t.mock.method(client, 'json', async (route, body) => {
    if (route.startsWith('/project/light123/version?')) return json(route.replace('light123', 'trees123'));
    if (route === '/version/lightV01') return json('/version/lightV02');
    return json(route, body);
  });
  const project = await client.compatibleVersion('light123', target).catch(error => error);
  const version = await client.version('lightV01').catch(error => error);
  t.diagnostic(`light123 -> ${project.projectId || project.message}, lightV01 -> ${version.id || version.message}`);
  assert.ok(project instanceof Error);
  assert.ok(version instanceof Error);
});

test('a matching secondary file in a hash lookup remains valid', async t => {
  const { root, client, json, projects } = await fixture(t);
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const hash = createHash('sha512').update(projects[0].versions[0].bytes).digest('hex');
  t.mock.method(client, 'json', async (route, body) => {
    const result = await json(route, body);
    if (route === '/version_files') result[hash].files.unshift({ hashes: { sha512: 'a'.repeat(128) } });
    return result;
  });
  assert.equal((await client.versionsFromHashes([hash]))[hash].id, 'lightV01');
});
