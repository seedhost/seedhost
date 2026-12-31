import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { chromium } from 'playwright';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';
import { ServerProcess } from '../dist/src/core/launcher.js';
const url=pathToFileURL(path.resolve('apps/desktop/index.html')).href;
// Same registration boundary as tests/server-dashboard-ipc.test.mjs; do not start Electron.
async function handler(backend){
 const source=await readFile('dist/apps/desktop/main.js','utf8');
 const start=source.indexOf("ipcMain.handle('seedhost:call',"),end=source.indexOf('tray = new Tray(',start);
 assert.ok(start>=0 && end>start);
 const mainFrame={url}, window={webContents:{id:1,mainFrame}};let handle;
 new Function('ipcMain','validateCall','backend','confirm','window','rendererUrl',source.slice(start,end))(
  {handle(_name,fn){handle=fn}},validateCall,backend,()=>{throw Error('no confirmations')},window,url);
 return (method,payload)=>handle({sender:{id:1},senderFrame:mainFrame},method,payload);
}
const readProps=dir=>readFile(path.join(dir,'server.properties'),'utf8');
async function launchProbe(dir){
 const script=`const fs=require('node:fs');console.log('observed '+JSON.stringify(fs.readFileSync('server.properties','utf8')));console.log('Done (fixture)');process.stdin.on('data',x=>{if(x.toString().trim()==='stop')process.exit(0)});setTimeout(()=>process.exit(1),4000).unref()`;
 const s=new ServerProcess({cwd:dir,executable:process.execPath,args:['-e',script],stopTimeoutMs:2000,startTimeoutMs:3000});
 let bytes;s.on('line',line=>{if(line.startsWith('observed '))bytes=JSON.parse(line.slice(9))});
 await s.start();await s.stop();await s.whenClosed();return bytes;
}
for(const route of ['stay','switch','restore','switch-return-restore', 'before-ipc-restore', 'outside edit', 'whitelist-panel-restore'])test(`settings to file: ${route}`, {timeout:30000},async t=>{
 const root=await mkdtemp(path.join(process.env.TMPDIR,'a2-aba-')),profile=path.join(root,'profile');
 const id=await createIdentity();
 const create=async()=>{const x=new SeedHostApplication(profile,id,{groupHandbackCheckMs:0,groupDisbandCheckMs:0});await x.open();return x};
 let app=await create();
 const release=Promise.withResolvers(),started=Promise.withResolvers(),done=Promise.withResolvers();
 t.after(async()=>{release.resolve();await app.close();await rm(root,{recursive:true,force:true,maxRetries:4})});
 async function add(name,num){const dir=path.join(root,name);await mkdir(dir);await writeFile(path.join(dir,'server.properties'),`max-players=${num}\nwhite-list=true\nmotd=${name}\n`);await app.importExisting(dir,true);return {...app.activeServer()};}
 const b=await add('Boreal',50),a0=await add('Aurora',11);
 await app.saveServerSettings(a0.id,{'max-players':22});await app.createSnapshot();
 const a1={...app.activeServer()};assert.notEqual(a1.snapshotId,a0.snapshotId);
 const beforeB=await readProps(b.serverDir);
 const backend=Object.create(app);backend.getState=async()=>{const old=await app.getState();started.resolve();await release.promise;return old};
 backend.saveServerSettings=(...args)=>app.saveServerSettings(...args);
 const ipc=await handler(backend);
 const browser=await chromium.launch({headless:true,args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
 try{
  const p=await browser.newPage({viewport:{width:960,height:660},offline:true,reducedMotion:'reduce'});p.setDefaultTimeout(6000);await p.route(/^https?:/,r=>r.abort());
  await p.exposeFunction('runSave',async payload=>{if(route==='before-ipc-restore'){started.resolve();await release.promise;}try{const v=await ipc('saveServerSettings',payload);done.resolve('resolved');return v}catch(e){done.resolve('rejected: '+e.message);throw e}});
  const state=await app.getState();state.onboarding={...state.onboarding,completed:true,dismissed:true};
  await p.exposeFunction('latestSettings', () => app.getServerDashboard(a1.id));
  await p.addInitScript(({state})=>{window.seedhost={call:async(m,p)=>{if(m==='getState')return structuredClone(state);if(m==='getServerDashboard')return latestSettings();if(m==='listSnapshots')return [];if(m==='saveServerSettings')return runSave(p)}}},{state});
  await p.goto(url);await p.locator('#server-list .server-row').filter({hasText:'Aurora'}).first().click();await p.click(route.startsWith('whitelist-panel')?'#players-tab':'#world-settings-tab');
  await p.waitForFunction(()=>document.querySelector('#property-max-players').value==='22');
  if(route.startsWith('whitelist-panel'))await p.click('#whitelist-toggle');
  else await p.uncheck('#property-white-list');
  await started.promise;
  const checkFlush = route === 'before-ipc-restore';
  if (checkFlush) await p.evaluate(() => { window.waitForSave = window.seedDashboard.flushProperties(); });
  if(route.includes('switch'))await app.selectServer(b.id);
  if(route.includes('return'))await app.selectServer(a1.id);
  if(route.includes('restore'))await app.restoreSnapshot(a0.snapshotId);
  if(route==='outside edit')await writeFile(path.join(a1.serverDir,'server.properties'),'white-list=true\nmotd=local newer edit\nmax-players=11\n');
  const before=app.saved.servers.find(x=>x.id===a1.id);
  console.log('same id:',a1.id===before.id,'new directory:',before.serverDir!==a1.serverDir,'new revision:',before.snapshotId!==a1.snapshotId,'before reply:',await readProps(before.serverDir));
  release.resolve();const receipt = await done.promise;
  t.diagnostic('save: '+receipt);
  if (route.includes('restore') && !route.startsWith('whitelist-panel') && receipt.startsWith('rejected')) {
    await p.waitForFunction(() => /changed|review/i.test(document.querySelector('#properties-feedback').textContent));
    await p.waitForFunction(() => document.querySelector('#property-max-players').value === '11');
    if (checkFlush) assert.equal(await p.evaluate(() => window.waitForSave), false, 'Start waiting for that save must stop on conflict');
    const alert = p.locator('.toast').filter({hasText:/world changed|not saved|settings changed/i});
    assert.ok(await alert.first().isVisible(), 'the alert reaches someone editing below the fold');
    await p.evaluate(() => window.seedDashboard.flushProperties());
  }
 }finally{release.resolve();await browser.close()}
 await app.close();app=await create();
 const reopened=app.saved.servers.find(x=>x.id===a1.id);
 const bytes=await launchProbe(reopened.serverDir);
 console.log('read by Node stand-in from reopened A:',bytes,'B unchanged:',beforeB===await readProps(b.serverDir));
 assert.equal(await readProps(b.serverDir),beforeB);assert.equal(bytes,await readProps(reopened.serverDir));
 assert.match(bytes,route==='stay'?/white-list=false/:/white-list=true/);
 if (route==='outside edit') assert.match(bytes, /motd=local newer edit/);
});
