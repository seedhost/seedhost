import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';

for (const scope of ['app', 'world']) {
  test(`A recovered library cannot call another world's Java unused (${scope} cleanup)`, async t => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'runtime-reopen-'));
    const root = path.join(dir, 'profile'), file = path.join(root, 'state.json');
    const id = await createIdentity();
    const make = () => new SeedHostApplication(root, id, {groupHandbackCheckMs: 0, groupDisbandCheckMs: 0});
    let app = make();
    t.after(async () => { await app.close(); await fs.rm(dir, {recursive: true, force: true, maxRetries: 5}); });
    const add = async name => {
      const folder = path.join(dir, name);
      await fs.mkdir(path.join(folder, 'world'), {recursive: true});
      await fs.writeFile(path.join(folder, 'world', 'level.dat'), name);
      await fs.writeFile(path.join(folder, 'server.properties'), 'server-port=0\n');
      await app.importExisting(folder, true);
    };
    await app.open();
    await add('First');
    const earlier = await fs.readFile(file);
    await add('Second');
    const runtime = path.join(root, 'runtimes', 'needed', 'bin', 'java.exe');
    const surplus = path.join(root, 'runtimes', 'obsolete', 'bin', 'java.exe');
    for (const executable of [runtime, surplus]) {
      await fs.mkdir(path.dirname(executable), {recursive: true});
      await fs.writeFile(executable, 'fixture, not executable');
    }
    await app.saveProfile({executable: runtime, args: ['-jar', 'server.jar', 'nogui']});
    const current = await fs.readFile(file);
    await app.close();
    await fs.writeFile(path.join(root, 'state.last-good.json'), earlier);
    await fs.rename(file, path.join(dir, 'aside'));
    app = make(); await app.open();
    assert.equal(app.openedFromCopy, true);
    assert.equal(app.saved.servers.length, 1);
    const clean = async () => {
      const scan = await app.scanStorage({scope});
      const row = scan.categories.find(item => item.id === 'java-runtimes');
      const result = await app.freeUpSpace({scope, categories: [row.id], review: scan.review});
      t.diagnostic(`worlds=${app.saved.servers.length}, candidate runtimes=${row.items}, removed=${result.freedBytes}`);
      return row.items;
    };
    const items = await clean();
    assert.equal(await fs.readFile(runtime, 'utf8').catch(error => error.code), 'fixture, not executable');
    assert.equal(items, 0);
    await app.close();
    await fs.writeFile(file, current);
    app = make(); await app.open();
    assert.equal(app.saved.servers.length, 2);
    assert.equal(app.activeServer().profile.executable, runtime);
    assert.equal(await clean(), 1, 'complete library can still clean the spare runtime');
    assert.equal(await fs.readFile(runtime, 'utf8'), 'fixture, not executable');
    await assert.rejects(fs.stat(surplus), {code: 'ENOENT'});
  });
}
