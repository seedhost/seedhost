import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
const core = name => import(`../dist/src/core/${name}.js`);
const { forgetWorldHandoff, readWorldHandoff, parseWorldHandoffLink } = await core('world-handoff');
const { extractProtocolUrlFromArgv, parsePremiumReturnDeepLink } = await core('deep-link');
const { validateCall } = await core('ipc-policy');
const main = await readFile('dist/apps/desktop/main.js', 'utf8');
function slice(start, end) {
  const at = main.indexOf(start), stop = main.indexOf(end, at);
  assert.ok(at > 0 && stop > at, `main.js anchors: ${start} / ${end}`);
  return main.slice(at,stop);
}
const protocol = slice('/** The singleplayer world', 'captureProtocolDeepLink(extractProtocolUrlFromArgv(process.argv));');
const cases = slice("case 'pendingWorldHandoff':", "case 'importServerFolder':");
const link = id => `seedhost://import-world?id=${id}`;
const fakeURL = 'file:///test';
const gate = (method, payload) => validateCall(method, payload, fakeURL, fakeURL, { senderId: 1, expectedSenderId: 1, isMainFrame: true });

async function fixture(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'compiled-handoff-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const handoffDir = path.join(root, 'world-handoff');
  await mkdir(handoffDir);
  const make = async name => {
    const worldDir = path.join(root, 'saves', name), token = randomUUID();
    await mkdir(worldDir, { recursive: true });
    await writeFile(path.join(worldDir, 'level.dat'), name);
    const request = path.join(handoffDir,token+'.json');
    const data = { format:1, worldName:name, worldDir, gameVersion:'26.4', loader:'fabric', createdAt:Date.now(), mods:[], gameMode:'creative', difficulty:'normal', hardcore:false };
    await writeFile(request+'.tmp',JSON.stringify(data));
    await rename(request+'.tmp', request);
    return { token, request, data };
  };
  const A = await make('Seaside-A'), B = await make('Mountain-B');
  const attempts = [], committed = [];
  const hooks = {};
  const backend = {
    // No game, license, downloads or live data. Stand in ONLY for the import operation's returned ID.
    async importSingleplayerWorld(world, choice) {
      assert.equal(choice.eulaAccepted, false);
      const actual = await readFile(path.join(world.worldDir, 'level.dat'),'utf8');
      attempts.push({ displayed:choice.name, actual });
      if (hooks.fail) throw new Error('interrupted synthetic copy');
      committed.push(actual);
      return { serverId:'stand-in-'+committed.length };
    },
    async getState() { return { servers:[] }; },
  };
  const boot = argv => {
    const deps = { backend, handoffDir, lstat, path, window:hooks.bridge ?? null, parsePremiumReturnDeepLink, parseWorldHandoffLink, extractProtocolUrlFromArgv,
      captureGroupDeepLink:()=>false,
      readWorldHandoff: (...args)=>readWorldHandoff(...args),
      forgetWorldHandoff: async (...args)=>{ await hooks.beforeForget?.(); await forgetWorldHandoff(...args); },
      argv,
    };
    const source = `
      ${protocol}
      captureProtocolDeepLink(extractProtocolUrlFromArgv(argv));
      return { arrive: captureProtocolDeepLink, async call(method,p) { switch(method){${cases}} } };
    `;
    const fn = new Function(...Object.keys(deps), source)(...Object.values(deps));
    const call = (method,payload) => fn.call(method,gate(method,payload));
    return { arrive:token=>fn.arrive(link(token)), pending:()=>call('pendingWorldHandoff'),
      cancel: token=>call('dismissWorldHandoff',{token}),
      submit: token=>call('importSingleplayerWorld',{token,name:A.data.worldName,eulaAccepted:false}) };
  };
  return {A,B,root,hooks,attempts,committed,boot};
}

test('cold start via --deep-link, interrupted submit, retry, later request and cancel', async t => {
  const {A,B,boot,committed,hooks} = await fixture(t);
  const client = boot(['seedhost','--deep-link='+link(A.token)]);
  assert.equal((await client.pending()).name, A.data.worldName);
  hooks.fail=true;
  await assert.rejects(client.submit(A.token),/interrupted/);
  assert.equal((await client.pending()).token,A.token);
  assert.equal(committed.length,0);
  hooks.fail=false;
  client.arrive(B.token);
  await client.submit(A.token);
  assert.deepEqual(committed, [A.data.worldName]);
  assert.equal((await client.pending()).token,B.token);
  await client.cancel(B.token);
  assert.equal(await client.pending(),null);
  assert.match((await boot([link(B.token)]).pending()).error,/no longer waiting/);
  assert.equal(await readFile(path.join(B.data.worldDir,'level.dat'),'utf8'),B.data.worldName);
});

test('a stale second link cannot erase the first pending import at startup', async t => {
  const {A,boot} = await fixture(t);
  const client=boot(['seedhost',link(A.token)]);
  client.arrive(randomUUID());
  const first = await client.pending();
  const next = first?.error ? await client.pending() : first;
  console.log({first:first?.error??first?.name,next:next?.name??null});
  assert.equal(next?.name,A.data.worldName);
});

test('late duplicate while cleanup waits must not submit the same token twice', async t => {
  const {A,boot,hooks,committed} = await fixture(t);
  const client=boot([link(A.token)]);
  assert.equal((await client.pending()).token,A.token);
  const cleanup = Promise.withResolvers(), release = Promise.withResolvers();
  hooks.beforeForget = async () => { delete hooks.beforeForget; cleanup.resolve(); await release.promise; };
  const first=client.submit(A.token);
  await cleanup.promise;
  let duplicate;
  try {
    client.arrive(A.token);
    duplicate=await client.pending();
    if (duplicate?.name) await client.submit(A.token).catch(()=>undefined);
  } finally { release.resolve(); await first; }
  console.log({duplicate:duplicate?.name??null,committed});
  assert.deepEqual(committed,[A.data.worldName]);
});

test('after preview, replacing the save at the same path must not import B under A’s name', async t => {
  const {A,B,boot,attempts,root}=await fixture(t);
  const client=boot([link(A.token)]);
  assert.equal((await client.pending()).name,A.data.worldName);
  await rename(A.data.worldDir,path.join(root,'A-parked'));
  await rename(B.data.worldDir,A.data.worldDir);
  const old = new Date(Date.now()-60_000);
  await utimes(path.join(A.data.worldDir,'level.dat'), old,old);
  const result=await client.submit(A.token).then(()=> 'accepted',err=>err.message);
  console.log({result,attempts});
  assert.deepEqual(attempts,[]);
});

test('a changed request file cannot redirect a previewed import to a different world', async t => {
  const {A,B,boot,attempts} = await fixture(t);
  const client=boot([link(A.token)]);
  assert.equal((await client.pending()).name,A.data.worldName);
  await writeFile(A.request,JSON.stringify(B.data));
  const result=await client.submit(A.token).then(()=> 'accepted',err=>err.message);
  console.log({result,attempts});
  assert.deepEqual(attempts,[]);
});
test('the original IPC token cannot be used after dismissal, even while cleanup is pending',async t=>{
  const {A,boot,hooks,attempts}=await fixture(t);
  const client=boot([link(A.token)]);
  assert.equal((await client.pending()).token,A.token);
  const cleanup = Promise.withResolvers(), release = Promise.withResolvers();
  hooks.beforeForget = async () => { delete hooks.beforeForget; cleanup.resolve(); await release.promise; };
  const dismissed=client.cancel(A.token);
  await cleanup.promise;
  try { await client.submit(A.token).catch(()=>undefined); }
  finally { release.resolve(); await dismissed; }
  console.log({attemptsAfterCancel:attempts.length});
  assert.deepEqual(attempts,[]);
});

test('a valid link after a stale first link reaches the pending request', async t => {
  const {B,boot} = await fixture(t);
  const client=boot([link(randomUUID())]);
  client.arrive(B.token);
  const next = await client.pending();
  assert.equal(next?.name,B.data.worldName);
});

test('submission without preview is refused, not interpreted as a request for another save',async t=>{
  const {A,B,boot,attempts}=await fixture(t);
  const client=boot([link(A.token)]);
  await client.pending();
  await client.submit(B.token).catch(()=>undefined);
  assert.deepEqual(attempts,[]);
});

test('a lost event channel cannot turn a committed import into a reported failure',async t=>{
  const {A,B,boot,hooks,committed}=await fixture(t);
  let gone=false;
  hooks.bridge={isDestroyed:()=>false,webContents:{isDestroyed:()=>false, send:()=>{ if(gone) throw new Error('synthetic bridge gone'); }}};
  const client=boot([link(A.token)]);
  assert.equal((await client.pending()).name,A.data.worldName);
  client.arrive(B.token);
  hooks.beforeForget=async()=>{ gone=true; };
  assert.ok((await client.submit(A.token)).serverId);
  assert.deepEqual(committed,[A.data.worldName]);
  assert.equal((await client.pending()).token,B.token);
});
