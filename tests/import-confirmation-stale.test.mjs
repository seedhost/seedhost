import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
const fromRepo = name => import('../' + name);
const { resolveImportTarget } = await fromRepo('dist/src/core/server-zip.js');
const { validateCall } = await fromRepo('dist/src/core/ipc-policy.js');
const { readWorldHandoff, copyServerSideMods } = await fromRepo('dist/src/core/world-handoff.js');
const { buildZip } = await fromRepo('tests/zip-fixture.mjs');
const { modJar } = await fromRepo('tests/fabric-fixtures.mjs');
const compiled = name => fs.readFile('dist/' + name.replace(/\.ts$/, '.js'), 'utf8');
const main = await compiled('apps/desktop/main.ts'), app = await compiled('src/core/application.ts');
function slice(source, a, b) {
  const start = source.indexOf(a), end = source.indexOf(b, start);
  assert.ok(start >= 0 && end > start, a);
  return source.slice(start, end);
}
const maps = slice(main, 'const pickedServerZips =', 'const pickedLocations =');
const cases = slice(main, "case 'chooseServerImport':", "case 'importServer':");
const modImport = slice(app, 'const mods = await copyServerSideMods(', 'const serverId =');
async function profile(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'selection-'));
  t.after(() => fs.rm(root, { recursive:true, force:true, maxRetries:5 }));
  return root;
}
for (const kind of ['zip','folder']) for (const picker of ['chooseServerImport',kind === 'zip' ? 'chooseServerZip' : 'chooseServerFolder']) {
  for (const mode of ['switch','control']) test(`${picker}: ${mode} the ${kind} after the player named it`,async t=>{
    const root = await profile(t), choices = [], file = path.join(root,kind === 'zip' ? 'Harbor.zip' : 'Harbor');
    const create = async marker => {
      if (kind === 'zip') return fs.writeFile(file, buildZip([{name:'world/level.dat',data:marker}]));
      await fs.mkdir(file);
      await fs.writeFile(path.join(file,'server.properties'),'level-name=world');
      await fs.writeFile(path.join(file,'level.dat'),marker);
    };
    const method = kind === 'zip' ? 'importServerZip':'importServerFolder';
    const deps = { path, randomUUID, lstat:fs.lstat, resolveImportTarget, backend:{
      async [method](selected, input){
        assert.equal(input.eulaAccepted,false);
        const content = await fs.readFile(kind === 'zip' ? selected:path.join(selected,'level.dat'));
        choices.push([input.name,content.includes('A-original')?'A':'B']);
        return {serverId:'fake'};
      }, async getState(){return {servers:[]};}
    }};
    const dispatch = new Function(...Object.keys(deps), maps+';return async (method,p)=>{switch(method){'+cases+'}}')(...Object.values(deps));
    const call = (name,p)=>dispatch(name, validateCall(name,p,'file:///test','file:///test',{senderId:1,expectedSenderId:1,isMainFrame:true}));
    await create('A-original');
    const {token}=await call(picker,{path:file});
    if(mode==='switch') { await fs.rename(file,file+'.old'); await create('B-replaced'); }
    const submit = (token,name)=>call(method,{token,name,eulaAccepted:false});
    if(mode==='switch') {
      const err = await submit(token,'Name A').then(()=>null,e=>e);
      assert.deepEqual(choices,[], 'must not submit B under the name given to A');
      assert.match(err.message,/choose the server .* again/i);
      const fresh=await call(picker,{path:file});
      await submit(fresh.token,'Name B');
      assert.deepEqual(choices,[['Name B','B']]);
    } else {
      await submit(token,'Name A');
      assert.deepEqual(choices,[['Name A','A']]);
      await assert.rejects(submit(token,'Name A'),/again/);
    }
  });
}
for(const mode of ['switched JAR','changed release','control']) test(`application handoff while setup waits: ${mode}`,async t=>{
  const root=await profile(t), token=randomUUID(), file=path.join(root,'tools.jar');
  const make = async(version, minecraft) => fs.writeFile(file,await modJar(root,{id:'tools',version,depends:{minecraft}}));
  await make('1.0',mode==='changed release'?'1.20.1':'26.4');
  await fs.writeFile(path.join(root,'level.dat'),'world A');
  await fs.writeFile(path.join(root,token+'.json'), JSON.stringify({format:1,createdAt:Date.now(),loader:'fabric',worldDir:root,worldName:'A',gameVersion:'26.4',mods:[file]}));
  const world=await readWorldHandoff(root,token);
  if (mode==='switched JAR') await make('2.0','26.4');
  const invoke = new Function('path','world','dir','copyServerSideMods','return (async()=>{'+modImport+'return mods})()');
  const importing=invoke(path,world,path.join(root,'server'),copyServerSideMods);
  if (mode==='control') assert.equal((await importing).copied,1);
  else await assert.rejects(importing,/changed|support Minecraft/);
});
