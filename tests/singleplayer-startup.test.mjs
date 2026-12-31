import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile, link } from 'node:fs/promises';
import path from 'node:path';
const { durableWriteJson } = await import('../dist/src/core/atomic-fs.js');
const { forgetWorldHandoff } = await import('../dist/src/core/world-handoff.js');
const source = await readFile('dist/apps/desktop/main.js','utf8');
const start = source.indexOf('// Tells the SeedHost mod that this app understands'), end = source.indexOf('if (!safeStorage.isEncryptionAvailable()',start);
assert.ok(start>0 && end>start);
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
async function announce(handoffDir) {
  const tasks=[];
  const deps = { app:{isPackaged:false,getVersion:()=> 'fixture'}, profileArgument:'isolated', handoffDir, mkdirSync, writeFileSync, path, lstat, mkdir, durableWriteJson,
    forgetWorldHandoff: (...args)=>{tasks.push(forgetWorldHandoff(...args));} };
  await new AsyncFunction(...Object.keys(deps),source.slice(start,end))(...Object.values(deps));
  await Promise.all(tasks);
}
for(const shape of ['ordinary', 'redirected directory', 'shared marker file']) {
  test('startup: publish only inside the request inbox, '+shape,async t=>{
    const root=await mkdtemp(path.join(process.env.TMPDIR,'world-marker-'));
    t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
    const handoffDir=path.join(root,'world-handoff'), elsewhere=path.join(root,'other');
    await mkdir(elsewhere);
    const other=path.join(elsewhere,'app.json'), marker=path.join(handoffDir,'app.json');
    await writeFile(other,'unrelated metadata');
    if(shape==='redirected directory') await symlink(elsewhere,handoffDir,process.platform==='win32'?'junction':'dir');
    else if(shape==='shared marker file') { await mkdir(handoffDir); await link(other,marker); }
    await announce(handoffDir);
    if(shape==='ordinary') assert.deepEqual(JSON.parse(await readFile(marker,'utf8')),{format:1,version:'fixture'});
    assert.equal(await readFile(other,'utf8'),'unrelated metadata');
  });
}
