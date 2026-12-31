// Disposable Node worker, not a test-runner exit. A deterministic restart at the real library rename.
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const load = name=>import(pathToFileURL(path.resolve(`dist/src/core/${name}.js`)));
const {loadIdentity}=await load('identity-store');
const {SeedHostApplication}=await load('application');
const [root,step,fault]=process.argv.slice(2);
assert.equal(path.dirname(root),path.resolve(process.env.TMPDIR));
assert.ok(path.basename(root).startsWith('r5-library-'));
const profile=path.join(root,'app');
const identity=await loadIdentity(profile,{encrypt:s=>Buffer.from(s),decrypt:b=>b.toString()});
const app=new SeedHostApplication(profile,identity,{groupHandbackCheckMs:0});
await app.open();app.planImport=async()=>{throw Error('fixture no launcher');};
let changed=false;
const rename=fs.rename;
fs.rename=async (from,to)=>{
  if(to!==path.join(profile,step))return rename(from,to);
  const next=JSON.parse(await fs.readFile(from,'utf8'));
  if(next.servers.length!==3)return rename(from,to);
  const added=next.servers.at(-1);
  const level=path.join(added.serverDir,'world','level.dat');
  assert.equal(await fs.readFile(level,'utf8'),'A saved');
  if(fault==='interrupted account')changed=true;
  if(fault==='interrupted damage')await fs.writeFile(level,'X wrong');
  await rename(from,to);
  // Intentional synthetic crash after this one durable-write rename, before the application can verify or roll back.
  process.exit(73);
};
syncBuiltinESMExports();
try {await app.restoreCloudBackup(path.join(root,'staging'),'A',()=>{if(changed)throw Error('fixture switched');});}
finally {fs.rename=rename;syncBuiltinESMExports();await app.close();}
