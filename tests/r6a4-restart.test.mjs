import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { Updater } from '../dist/src/core/updater.js';

// All release, transport, extraction and dispatch calls are in-memory doubles. No scripts are launched.
const tag = 'v2.3.4', name = 'SeedHost-2.3.4-win32-x64.zip';
async function setup(t) {
  const home = await mkdtemp(path.join(tmpdir(),'r6a4-updates-'));
  t.after(() => rm(home,{recursive:true,force:true,maxRetries:5}));
  const root = path.join(home,'updates');
  const release = { available:true, bytes:Buffer.from('fixture archive') };
  const create = async () => {
    const updater = new Updater({root,currentVersion:'2.3.3',platform:'win32',arch:'x64',packaged:true,
      executablePath:path.join(home,'app','SeedHost.exe')});
    t.mock.method(updater,'readBounded',async () => Buffer.from(JSON.stringify(release.available ? [
      {tag_name:tag,assets:[{name,size:release.bytes.length,browser_download_url:'http://127.0.0.1:0/'+name}]}
    ] : [])));
    t.mock.method(updater,'streamToFile',async (_url,file) => writeFile(file,release.bytes,{flag:'wx'}));
    t.mock.method(updater,'expectedDigest',async () => createHash('sha256').update(release.bytes).digest('hex'));
    t.mock.method(updater,'extract',async (archive,destination) => {
      await mkdir(destination);
      await writeFile(path.join(destination,'marker'),await readFile(archive));
      await release.afterExtract?.(archive,destination);
      return destination;
    });
    const dispatch = t.mock.method(updater,'startInstaller',async () => {
      await release.dispatch?.();
      return {fake:true};
    });
    assert.equal((await updater.check()).latest.tag,tag);
    return {updater,dispatch};
  };
  return {root,release,create,...await create()};
}

for (const change of ['keep staged', 'check unavailable','download again','click again','fail once']) {
  test(`Restart after slow dispatch: ${change}`, async t => {
    const {updater,release,dispatch} = await setup(t);
    const {staged} = await updater.download();
    let now = Date.now();
    t.mock.method(Date,'now',()=>now);
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    release.dispatch = async () => {
      entered.resolve(); await resume.promise;
      if (change === 'fail once') throw Error('dispatch interrupted');
    };
    const first = updater.install();
    await entered.promise;
    // Antivirus scan, network drive or PC sleep before the fake helper starts waiting for app exit.
    now += 200_000;
    let second, blocked = false;
    try {
      if (change === 'check unavailable') { release.available=false; await updater.check(); }
      if (change === 'download again') await updater.download().catch(()=>{blocked=true;});
      if (change === 'click again') second = updater.install();
    } finally { resume.resolve(); }
    if (change === 'fail once') {
      await assert.rejects(first,/interrupted/);
      release.dispatch = undefined;
      assert.equal((await updater.install()).fake,true);
      assert.equal(dispatch.mock.callCount(),2);
      return;
    }
    await Promise.all([first,second]);
    if (change === 'keep staged') await updater.install();
    const intact = await readFile(path.join(staged.payloadRoot,'marker'),'utf8').catch(e => e.code);
    t.diagnostic(`calls=${dispatch.mock.callCount()} staged=${updater.status().staged?.directory===staged.directory} marker=${intact}`);
    assert.equal(intact,'fixture archive');
    assert.equal(updater.status().staged?.directory,staged.directory);
    if (change === 'download again') assert.equal(blocked,true);
    assert.equal(dispatch.mock.callCount(),1);
    now += 186_000;
    await updater.install();
    assert.equal(dispatch.mock.callCount(),2,'an expired helper still permits retry');
  });
}

for (const change of ['replaced archive','edited archive','ordinary']) {
  test(`Archive retained during extraction: ${change}`,async t=>{
    const {updater,release,create} = await setup(t);
    let file;
    release.afterExtract = async archive => {
      file = archive;
      if (change === 'replaced archive') await rename(file,path.join(path.dirname(path.dirname(file)),'original.zip'));
      if (change !== 'ordinary') await writeFile(file,'private archive');
    };
    const error = await updater.download().then(()=>null,e=>e.message);
    const staged = !!updater.status().staged;
    release.available=false;
    await updater.check();
    const bytes = await readFile(file,'utf8').catch(e=>e.code);
    t.diagnostic(`staged=${staged} after clear=${bytes} error=${error}`);
    if (change === 'ordinary') {
      assert.equal(error,null); assert.equal(staged,true); assert.equal(bytes,'ENOENT'); return;
    }
    assert.equal(bytes,'private archive');
    assert.equal(staged,false); assert.match(error,/changed/i);
    release.available=true; release.afterExtract=undefined;
    const next = (await create()).updater;
    assert.ok((await next.download()).staged);
    assert.equal(await readFile(file,'utf8'),'private archive');
  });
}
