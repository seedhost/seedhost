import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import fs, { mkdir, mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
const local = name => import(`../dist/src/core/${name}.js`);
const { SeedHostApplication } = await local('application');
const { createIdentity } = await local('peer-transport');
const { validateCall } = await local('ipc-policy');
const { readRustConfig } = await local('rust-config');
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:http';
const { writeZip } = await local('zip');
for (const action of ['create','update','switch']) {
  test(`${action} only publishes done after all Rust steps have succeeded`,async t=>{
    const root=await mkdtemp(path.join(tmpdir(),'rust-publish-'));
    const steamCmdExecutable=path.join(root,'standin.mjs');
    await writeFile(steamCmdExecutable, `import fs from 'node:fs';import path from 'node:path';
      const dir=process.argv[process.argv.indexOf('+force_install_dir')+1];
      fs.writeFileSync(path.join(dir, 'RustDedicated.exe'),'stand-in only');`);
    const bundle=path.join(root,'synthetic.zip');
    await writeZip(bundle,[{name:'RustDedicated_Data/Managed/Oxide.Core.dll',data:Buffer.from('synthetic runtime')}]);
    const zip=await readFile(bundle);
    let rejectMetadata=action!=='switch';
    const host=createServer((req,res)=>{
      if (req.url==='/oxide/releases/latest') {
        if(rejectMetadata) return res.writeHead(503).end();
        return res.end(JSON.stringify({tag_name:'demo',assets:[{name:'Oxide.Rust.zip',browser_download_url:origin+'/fixture.zip'}]}));
      }
      if (req.url==='/fixture.zip') return res.end(zip);
      res.writeHead(404).end();
    });
    await new Promise((resolve,reject)=>host.once('error',reject).listen(0,'127.0.0.1',resolve));
    const origin=`http://127.0.0.1:${host.address().port}`;
    const app=new SeedHostApplication(path.join(root,'app'),await createIdentity(),{rustInstaller:{ origin, steamCmdExecutable,platform:'win32' },groupHandbackCheckMs:0});
    t.after(async()=>{try{await app.close();}finally{host.closeAllConnections();await new Promise(resolve=>host.close(resolve));await rm(root,{recursive:true,force:true,maxRetries:5});}});
    await app.open();
    const phases=[], onProgress=p=>phases.push(p.phase);
    const input={name:'Synthetic Rust',installNow:action==='create',modFramework:action==='switch'?'vanilla':'oxide',seed:46};
    const id = action==='create'?null:(await app.createRustServer(input)).serverId;
    const execute=()=>action==='create'? app.createRustServer({...input,onProgress}):action==='switch'? app.setRustModFramework(id,'oxide',onProgress):app.updateRustServer(id,onProgress);
    const {rename}=fs;
    let denied=false;
    if (action==='switch') {
      const file=path.join((await app.getState()).server.serverDir,'seedhost-rust.json');
      fs.rename=async(from,to,...args)=>{
        if(to===file&&!denied){denied=true;throw Object.assign(Error('synthetic final settings error'),{code:'EIO'});}
        return rename(from,to,...args);
      };
      syncBuiltinESMExports();
    }
    try { await assert.rejects(execute(), /503|synthetic final settings error/); }
    finally{fs.rename=rename;syncBuiltinESMExports();}
    const failed=await app.getState(), first=phases.slice();
    const afterFailure={ profiles:failed.servers.length, configured:failed.server?.rust.config.modFramework, marker:failed.server?.rust.oxide?.version??null };
    if (action==='switch') assert.ok(denied);
    rejectMetadata=false;phases.length=0;
    await execute();
    const retry=await app.getState();
    console.log(JSON.stringify({ action, first, afterFailure, second:phases, profilesAfterRetry:retry.servers.length, cfg:retry.server.rust.config.modFramework, marker:retry.server.rust.oxide?.version }));
    assert.equal(retry.servers.length,1);
    assert.equal(retry.server.rust.config.modFramework,'oxide');
    assert.equal(retry.server.rust.oxide.version,'demo');
    assert.equal(first.includes('done'),false);
    assert.equal(phases.filter(p=>p==='done').length,1);
    assert.equal(phases.at(-1),'done');
  });
}
