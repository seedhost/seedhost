import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { readModIndex, sourceMatches } from '../dist/src/core/mod-index.js';
import { fakeModrinth, fabricServerDir, modJar } from './fabric-fixtures.mjs';

const call = (name, args) => ({ content: '', model: 'fixture', quota: null, toolCalls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
async function setup(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'engineer-target-'));
  const identity = await createIdentity();
  const source = await fabricServerDir(root, path.join(root, 'A'));
  const projects = [];
  for (const title of ['Light', 'Trees']) {
    const slug = title.toLowerCase();
    projects.push({ id: title + '123', slug, title, client_side: 'unsupported', versions: [
      { id: title + 'v01', number: '1', bytes: await modJar(root, { id: slug, name: title }) },
    ] });
  }
  const { client } = await fakeModrinth(t, projects);
  const open = () => new SeedHostApplication(path.join(root, 'profile'), identity, { groupHandbackCheckMs: 0, modrinth: client });
  let app = open();
  t.after(async () => { await app.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  await app.open(); await app.importExisting(source, true);
  const { serverDir, id } = app.activeServer();
  return { app, client, serverDir, id, projects, root, async reopen() { await app.close(); app = open(); await app.open(); return app; } };
}

for (const mode of ['unchanged', 'same filename', 'after backup', 'selection ABA and edit', 'not installed at approval card']) {
  test(`Engineer removal checks actual jar bytes: ${mode}`, async t => {
    const { app, serverDir, projects, root, id, reopen } = await setup(t);
    const name = 'manual.jar', file = path.join(serverDir, 'mods', name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const original = projects[0].versions[0].bytes, changed = Buffer.from(original); changed[10] ^= 1;
    if (mode !== 'not installed at approval card') await fs.writeFile(file, original);
    const premium = { async chatAgent() { return call('remove_minecraft_mod', { filename: name }); } };
    const helper = new AgenticHelper(app, premium);
    const proposal = (await helper.sendUserMessage('Remove this mod')).reply.proposals[0];
    if (mode === 'selection ABA and edit') {
      const second = await fabricServerDir(root, path.join(root, 'B'));
      await app.importExisting(second, true);
      await app.selectServer(id);
    }
    if (mode === 'after backup') {
      const backup = app.createSnapshot.bind(app);
      t.mock.method(app, 'createSnapshot', async (...args) => {
        const result = await backup(...args);
        await fs.writeFile(file, changed);
        return result;
      }, { times: 1 });
    } else if (mode !== 'unchanged') await fs.writeFile(file, changed);
    const result = await helper.approveProposal(proposal.id);
    const again = await reopen();
    const current = await fs.readFile(file).catch(() => null);
    t.diagnostic(`${mode}: ${result.status}, replacement present=${!!current?.equals(changed)}`);
    if (mode === 'unchanged') { assert.equal(result.status, 'applied'); assert.equal(current, null); }
    else {
      assert.equal(result.status, 'failed');
      assert.ok(current?.equals(changed));
      const fresh = new AgenticHelper(again, premium);
      const next = (await fresh.sendUserMessage('Remove replacement now')).reply.proposals[0];
      assert.equal((await fresh.approveProposal(next.id)).status, 'applied');
      await assert.rejects(fs.access(file), { code: 'ENOENT' });
    }
  });
}

for (const mode of ['alias reassigned', 'misleading title', 'normal']) {
  test(`Engineer install binds the project shown in this search: ${mode}`, async t => {
    const { app, client, projects, serverDir, reopen } = await setup(t);
    const first = projects[0];
    t.mock.method(client, 'search', async () => ({ total: 1, hits: [{ projectId: first.id, slug: first.slug, title: first.title }] }));
    let step = 0;
    const helper = new AgenticHelper(app, { async chatAgent() {
      if (!step++) return call('search_modrinth_mods', { query: 'light' });
      return call('install_modrinth_mod', { projectId: mode === 'alias reassigned' ? 'light' : 'Light123', title: mode === 'misleading title' ? 'Trees' : 'Light' });
    } });
    const proposal = (await helper.sendUserMessage('Install Light')).reply.proposals[0];
    if (mode === 'alias reassigned') { first.slug = 'renamed'; projects[1].slug = 'light'; }
    const outcome = await helper.approveProposal(proposal.id);
    await reopen();
    const [actual] = (await readModIndex(serverDir)).mods;
    t.diagnostic(`card=${proposal.title}, key=${proposal.args.projectId}, installed=${actual?.source.projectId}`);
    assert.equal(outcome.status, 'applied', outcome.resultMessage);
    assert.equal(actual.source.projectId, 'Light123');
    assert.equal(proposal.args.projectId, actual.source.projectId);
    assert.match(proposal.title, /Light/); assert.doesNotMatch(proposal.title, /Trees/);
    assert.ok(await sourceMatches(serverDir, actual));
    assert.ok((await fs.readFile(path.join(serverDir, 'mods', actual.name))).equals(first.versions[0].bytes));
  });
}
