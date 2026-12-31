import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { ServerSetupClient } from '../dist/src/core/server-setup.js';
import { tmpdir } from 'node:os';
import { renameSync, writeFileSync } from 'node:fs';
import { detectServer } from '../dist/src/core/server-zip.js';
import { versionJar } from './zip-fixture.mjs';

const sha = bytes => createHash('sha1').update(bytes).digest('hex');
const game = '1.21.4', body = versionJar(game);

for (const phase of ['version check','download','before installer','before adoption','managed before adoption','settings only']) {
  test(`fresh setup maintains the selected Java through ${phase}`, async t => {
    const root = await fs.mkdtemp(path.join(tmpdir(),'r6a2-probe-'));
    const stage = path.join(root,'stage'), executable = path.join(root,'java');
    await fs.mkdir(stage);
    await fs.writeFile(executable,'major21');
    const input = { name:'Harbor',loader:'vanilla',gameVersion:game,javaExecutable:executable,memoryMiB:2048,eulaAccepted:false };
    const original = child.execFile;
    let replaced = false;
    function replace(at) {
      if (at !== phase || replaced) return;
      replaced = true;
      renameSync(executable,executable+'-original');
      writeFileSync(executable,'major17');
    }
    child.execFile = (file,args,opts,callback) => {
      assert.equal(file,executable);
      assert.deepEqual(args,['-version']);
      fs.readFile(file,'utf8').then(bytes => {
        replace('version check');
        callback(null,'',`openjdk version "${bytes.slice(5)}.0.1"`);
      },callback);
    };
    syncBuiltinESMExports();
    const server = createServer((req,res) => {
      const metadata=JSON.stringify({id:game,javaVersion:{majorVersion:21},downloads:{server:{size:body.length,sha1:sha(body),url:origin+'/server.jar'}}});
      if (req.url === '/mc/game/version_manifest_v2.json') return res.end(JSON.stringify({latest:{release:game},versions:[{id:game,type:'release',sha1:sha(metadata),url:origin+'/version'}]}));
      if (req.url === '/version') return res.end(metadata);
      if (req.url === '/server.jar') { replace('download'); return res.end(body); }
      res.writeHead(404).end();
    });
    t.after(async () => {
      child.execFile = original;
      syncBuiltinESMExports();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await fs.rm(root,{recursive:true,force:true,maxRetries:5});
    });
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const client = new ServerSetupClient({testOnly:{ origin,operationTimeoutMs:10000 }});
    if (phase === 'before installer') {
      input.loader = 'neoforge';
      const get = client.bytes.bind(client);
      client.bytes = async (url,...args) => {
        if (url.endsWith('/neoforge')) return Buffer.from(JSON.stringify({ versions:['21.4.10'] }));
        if (url.endsWith('.sha256')) return Buffer.from(createHash('sha256').update(body).digest('hex'));
        return get(url,...args);
      };
      client.downloadToFile = async (_url,_hosts,file) => {
        await fs.writeFile(file,body);
        replace('before installer');
        return body.length;
      };
      client.runInstaller = async () => { throw Error('unexpected installer handoff'); };
    }
    if (phase === 'managed before adoption') {
      input.javaExecutable = '';
      client.ensureJava = async () => ({executable,major:21,version:'21.0.1'});
    }
    const prepare = () => client.prepare(stage,input,{ runtimeRoot:path.join(root,'runtime') });
    if (!['settings only','before adoption','managed before adoption'].includes(phase)) {
      await assert.rejects(prepare(),/Java.*changed|Java.*again/i);
      assert.deepEqual(await fs.readdir(stage),[]);
    } else {
      const ready = await prepare();
      await fs.writeFile(path.join(ready.sourceDir,'server.properties'),'level-name=Season');
      await ready.assertSource();
      if (phase.endsWith('before adoption')) replace(phase);
      if (phase.endsWith('before adoption')) await assert.rejects(ready.assertSource(),/Java.*changed|Java.*again/i);
      else assert.equal((await detectServer(ready.sourceDir,'folder')).gameVersion,game);
    }
    assert.equal(replaced, phase !== 'settings only');
    if (replaced) {
      input.loader='vanilla';
      input.javaExecutable = executable;
      assert.equal(await fs.readFile(executable,'utf8'),'major17');
      await assert.rejects(prepare(),/Java 21/);
      await fs.rename(executable,executable+'-moved');
      await fs.rename(executable+'-original',executable);
      const ready = await prepare();
      await ready.assertSource();
      assert.deepEqual(await fs.readFile(path.join(ready.sourceDir,'server.jar')),body);
      assert.equal(ready.profile.executable,executable);
      await assert.rejects(fs.stat(path.join(ready.sourceDir,'eula.txt')),{code:'ENOENT'});
    }
  });
}
