import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { treeInfo, entriesOf } from '../dist/src/core/storage-cleanup.js';
async function put(file, bytes) {
  await fs.mkdir(path.dirname(file), {recursive:true});
  await fs.writeFile(file, bytes);
  return file;
}
const exists = file => fs.lstat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
const redirect = (target, link) => fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');

async function cleanup(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(),'r6a4-clean-'));
  const profile = path.join(root,'profile'), outside = path.join(root,'player files');
  await fs.mkdir(outside);
  const app = new SeedHostApplication(profile, await createIdentity(), {appVersion:'2.3.4', groupHandbackCheckMs:0, groupDisbandCheckMs:0});
  await app.open(); clearInterval(app.scheduleTimer);
  t.after(async () => { await app.close(); await fs.rm(root,{recursive:true,force:true,maxRetries:5}); });
  return { app, root, profile, outside };
}

for (const route of ['startup-cache','java-runtimes']) {
  for (const mode of ['redirected category','hard link','ordinary']) {
    test(`Free up space: ${route}, ${mode}`, async t => {
      const { app,profile,outside } = await cleanup(t);
      const base = path.join(profile,route === 'startup-cache' ? 'aot-cache' : 'runtimes');
      const tail = route === 'startup-cache' ? 'mc-deadbeef.aot' : 'local-java/bin/keep.txt';
      const file = path.join(base, tail), source = path.join(outside,tail);
      if (mode === 'redirected category') {
        await put(source,'player bytes');
        await redirect(outside,base);
      } else if (mode === 'hard link') {
        await put(source,'player bytes'); await fs.mkdir(path.dirname(file),{recursive:true});
        await fs.link(source,file);
      } else await put(file,'disposable');
      const candidate = route === 'startup-cache' ? file : path.dirname(path.dirname(file));
      const inspect = await treeInfo(candidate);
      const entries = await entriesOf(base);
      const scan = (await app.scanStorage({scope:'app'})).categories.find(entry => entry.id === route);
      const result = await app.freeUpSpace({scope:'app',categories:[route]});
      t.diagnostic(`preview=${scan.bytes}, claimed=${result.freedBytes}, target present=${await exists(file)}, player file=${await exists(source)}`);
      if (mode === 'ordinary') {
        assert.equal(result.freedBytes, Buffer.byteLength('disposable'));
        assert.equal(await exists(file),false);
      } else {
        assert.equal(await fs.readFile(source,'utf8'),'player bytes');
        assert.equal(scan.bytes,0); assert.equal(result.freedBytes,0);
        assert.equal(inspect,null);
        assert.ok(await exists(file));
        if (mode === 'redirected category') assert.deepEqual(entries,[]);
      }
    });
  }
}

test('A mixed redirected tree is not silently removed as an ordinary runtime', async t => {
  const { app, profile, outside } = await cleanup(t);
  const dir = path.join(profile,'runtimes','moving');
  const marker = await put(path.join(dir,'keep.txt'),'not disposable');
  const source = await put(path.join(outside,'personal'),'mine');
  await redirect(outside,path.join(dir,'extra'));
  const result = await app.freeUpSpace({scope:'app',categories:['java-runtimes']});
  t.diagnostic(`freed=${result.freedBytes}, runtime retained=${await exists(marker)}`);
  assert.equal(result.freedBytes,0);
  assert.equal(await fs.readFile(source,'utf8'),'mine');
  assert.equal(await fs.readFile(marker,'utf8'),'not disposable');
});
