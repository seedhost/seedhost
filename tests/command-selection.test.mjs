import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';

const url = 'file:///index.html';
const validate = (method, input) => validateCall(method, input, url, url, { senderId: 1, expectedSenderId: 1, isMainFrame: true });

test('IPC: validate the world and the actual 1024 byte limit, not the UTF-16 string length', () => {
  const id = 'a'.repeat(32), good = { id, command: 'say ' + '🍃'.repeat(255) };
  assert.equal(Buffer.byteLength(good.command), 1024);
  for (const method of ['sendCommand', 'groupConsoleCommand']) {
    assert.deepEqual(validate(method, good), good);
    assert.throws(() => validate(method, { ...good, id:'no world' }));
    assert.throws(() => validate(method, { ...good, command:good.command+'1' }), /command/i);
  }
});

test('a delayed submit from A cannot reach the console of the now active world B', async t => {
  const root = await mkdtemp(path.join(process.env.TMPDIR,'command-world-'));
  const app = new SeedHostApplication(path.join(root, 'app'), await createIdentity(), {groupHandbackCheckMs:0});
  t.after(async () => { app.process = undefined; await app.close(); await rm(root,{ recursive:true,force:true,maxRetries:4 }); });
  await app.open();
  const add = async name => {
    const dir = path.join(root,name);
    await mkdir(dir);
    await writeFile(path.join(dir,'server.properties'), 'motd='+name);
    await app.importExisting(dir,true);
    return app.activeServer().id;
  };
  const a = await add('Snow'), b = await add('Sand');
  const sent = [];
  app.process = {state:'running', sendCommand: input => sent.push(input)};
  const code = (await readFile('dist/apps/desktop/main.js','utf8')).split("case 'sendCommand':")[1].split('case ')[0];
  const run = new Function('backend','p',code);
  const send = (id, command) => run(app,validate('sendCommand', {id,command}));
  send(b,'say B');
  assert.throws(() => send(a,'say A'), /changed|selected/i);
  assert.deepEqual(sent, ['say B']);
});
