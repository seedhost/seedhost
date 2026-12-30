import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { readWorldHandoff, copyClosedWorld, copyServerSideMods } from '../dist/src/core/world-handoff.js';
import { modJar } from './fabric-fixtures.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'r6a2-handoff-'));
  t.after(() => fs.rm(root, {recursive:true,force:true,maxRetries:5}));
  const worldDir = path.join(root, 'Map A');
  const relative = path.join('dimensions', 'harbor', 'region', 'r.1.0.mca');
  await fs.mkdir(path.dirname(path.join(worldDir, relative)), {recursive:true});
  await fs.writeFile(path.join(worldDir, relative), 'before');
  await fs.writeFile(path.join(worldDir, 'level.dat'), 'level marker');
  await fs.writeFile(path.join(worldDir, 'session.lock'), 'closed');
  const mods = [path.join(root,'Tide.jar'), path.join(root,'Map.jar')];
  const original = await modJar(root,{id:'tide',name:'Tide'});
  await fs.writeFile(mods[0], original);
  await fs.writeFile(mods[1], await modJar(root,{id:'maptools',name:'Map Tools',environment:'client'}));
  const id = randomUUID();
  await fs.writeFile(path.join(root,id+'.json'), JSON.stringify({format:1,createdAt:Date.now(),gameVersion:'1.21.4',loader:'fabric',worldDir,mods}));
  return {root, relative, original, request:await readWorldHandoff(root,id)};
}

for (const fault of ['replace', 'add', 'user copy arriving first']) {
  test(`companion world staging does not adopt a competing nested file: ${fault}`, async t => {
    const { root,relative,request } = await fixture(t);
    const staging = path.join(root,'first'), file = path.join(staging,relative);
    const copy = fs.copyFile;
    let reached = false;
    if (fault === 'user copy arriving first') {
      fs.copyFile = async (source, target, ...options) => {
        if (target === file) { reached = true; await fs.writeFile(file, 'custom'); }
        return copy(source, target, ...options);
      };
      syncBuiltinESMExports();
    }
    let message;
    try {
      message = await copyClosedWorld(request.worldDir,staging,(done,total) => {
        if (done.files !== total.files || reached) return;
        reached = true;
        if (fault === 'replace') {
          renameSync(file,path.join(root,'aside'));
          writeFileSync(file, 'custom');
        } else writeFileSync(file+'.extra','custom');
      }).then(() => '',e => e.message);
    } finally { fs.copyFile = copy; syncBuiltinESMExports(); }
    assert.ok(reached);
    assert.match(message, /changed|copy|exists|again/i);
    assert.equal(await fs.readFile(fault === 'add' ? file+'.extra':file,'utf8'),'custom');
    assert.equal(await fs.readFile(path.join(request.worldDir,relative),'utf8'),'before');
    const fresh = path.join(root,'retry');
    assert.equal((await copyClosedWorld(request.worldDir,fresh)).files,2);
    assert.equal(await fs.readFile(path.join(fresh,relative),'utf8'),'before');
    await assert.rejects(fs.stat(path.join(fresh,'session.lock')),{code:'ENOENT'});
  });
}

for (const fault of ['replace', 'extra']) {
  test(`companion mod copy rechecks the staged pack, not just sources: ${fault}`, async t => {
    const { root, request, original } = await fixture(t);
    const staging = path.join(root,'mods');
    const changed = await modJar(root,{id:'tide',name:'Tide',version:'2.0.0'});
    const competing = path.join(staging,fault === 'replace' ? 'Tide.jar':'Later.jar');
    const copy = fs.copyFile;
    let reached = false;
    fs.copyFile = async (source, target, ...options) => {
      await copy(source, target, ...options);
      if (source === request.mods[1]) {
        reached = true;
        if (fault === 'replace') await fs.rename(competing,path.join(root,'first-copy.jar'));
        await fs.writeFile(competing, changed);
      }
    };
    syncBuiltinESMExports();
    try { await assert.rejects(copyServerSideMods(request.mods,staging,request), /changed|again/i); }
    finally { fs.copyFile = copy; syncBuiltinESMExports(); }
    assert.ok(reached);
    assert.ok((await fs.readFile(competing)).equals(changed));
    assert.ok((await fs.readFile(request.mods[0])).equals(original));
    const retry = path.join(root,'clean');
    const result = await copyServerSideMods(request.mods,retry,request);
    assert.deepEqual([result.copied,result.clientOnly.length],[1,1]);
    assert.deepEqual(await fs.readdir(retry),['Tide.jar']);
    assert.ok((await fs.readFile(path.join(retry,'Tide.jar'))).equals(original));
  });
}
