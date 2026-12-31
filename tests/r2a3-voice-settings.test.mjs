import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { ownVoiceHost, readVoiceSettings, saveVoiceSettings, voiceConfigFile, voiceHostOf } from '../dist/src/core/voice-chat.js';

async function endpoint(t, name) {
  const socket = createSocket('udp4');
  socket.bind(0, '127.0.0.1'); await once(socket, 'listening');
  t.after(() => socket.close());
  return { address: `${name}.tun.ply.gg`, port: socket.address().port };
}

async function interruptedWrite(t, file, work, afterRename = false) {
  const rename = fs.rename;
  const fault = t.mock.method(fs, 'rename', async (from, to) => {
    if (to !== file) return rename(from, to);
    if (afterRename) await rename(from, to);
    throw Object.assign(Error('fixture interrupted voice settings'), { code: 'EIO' });
  });
  syncBuiltinESMExports();
  try { await assert.rejects(work(), /fixture interrupted voice settings/); }
  finally { fault.mock.restore(); syncBuiltinESMExports(); }
}

test('a failed voice settings replacement after a handoff does not turn the previous PC’s endpoint into a manual override', async t => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'voice-switch-'));
  const first = await endpoint(t, 'owner'), next = await endpoint(t, 'friend');
  const relay = new RelayNode(path.join(root, 'relay'), await createIdentity(), { log() {} });
  const owner = new SeedHostApplication(path.join(root, 'a'), await createIdentity(), { groupHandbackCheckMs: 0 });
  const device = await createIdentity();
  let lookups = 0;
  const openFriend = () => new SeedHostApplication(path.join(root, 'b'), device, {
    groupHandbackCheckMs: 0, voicePortFree: async () => true, voiceAddress: async () => { lookups++; return next; },
  });
  let friend = openFriend();
  t.after(async () => {
    await friend.close(); await owner.close(); await relay.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await relay.open(); await relay.listen({ host: '127.0.0.1', port: 0 });
  await owner.open(); await friend.open();
  const pin = relay.identity.fingerprint;
  await relay.trust('Owner', owner.identity.fingerprint); await relay.setOwner(owner.identity.fingerprint);
  await owner.addPeer({ name: 'Group', fingerprint: pin, ...relay.endpoint });
  const source = path.join(root, 'source');
  await fs.mkdir(path.join(source, 'mods'), { recursive: true });
  await fs.writeFile(path.join(source, 'server.properties'), 'server-port=0\n');
  await fs.writeFile(path.join(source, 'world.bin'), 'saved');
  await fs.writeFile(path.join(source, 'mods', 'voicechat-fabric-test.jar'), 'fixture only');
  await saveVoiceSettings(source, 'fabric', first.port, first);
  await owner.importExisting(source, true);
  await owner.saveRelay({ fingerprint: pin, parkOnStop: false });
  await friend.joinHostingGroup({ code: (await owner.createInvite()).code, name: 'Friend' });
  await owner.parkAtRelay(); await relay.settled();
  await friend.claimPendingGroup(pin); await relay.settled();
  const dir = friend.activeServer().serverDir;
  assert.equal(await ownVoiceHost(dir, 'fabric'), null);
  await interruptedWrite(t, voiceConfigFile(dir, 'fabric'), () => friend.prepareVoice(friend.activeServer()));
  assert.equal((await readVoiceSettings(dir, 'fabric')).host, voiceHostOf(first));
  await friend.close(); friend = openFriend(); await friend.open();
  const retry = await friend.prepareVoice(friend.activeServer());
  t.diagnostic(`lookups=${lookups}, after retry=${retry?.state}, uses friend=${retry?.address === voiceHostOf(next)}`);
  assert.equal(retry.address, voiceHostOf(next));
  assert.equal(lookups, 2);
  assert.equal((await readVoiceSettings(dir, 'fabric')).host, voiceHostOf(next));
  assert.equal((await readVoiceSettings(source, 'fabric')).host, voiceHostOf(first));
  assert.equal((await relay.custody()).owner, device.fingerprint);
  assert.equal(await fs.readFile(path.join(dir, 'world.bin'), 'utf8'), 'saved');
});

test('a failure after publishing the new voice file keeps its matching record, and a manual override still wins', async t => {
  const dir = await fs.mkdtemp(path.join(process.env.TMPDIR, 'voice-replace-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const first = await endpoint(t, 'one'), next = await endpoint(t, 'two');
  const file = voiceConfigFile(dir, 'fabric');
  await saveVoiceSettings(dir, 'fabric', first.port, first);
  await interruptedWrite(t, file, () => saveVoiceSettings(dir, 'fabric', next.port, next), true);
  assert.equal((await readVoiceSettings(dir, 'fabric')).host, voiceHostOf(next));
  assert.equal(await ownVoiceHost(dir, 'fabric'), null);
  const mine = `manual.invalid:${next.port}`;
  await fs.writeFile(file, `voice_host=${mine}\n`);
  await saveVoiceSettings(dir, 'fabric', next.port, first);
  assert.equal(await ownVoiceHost(dir, 'fabric'), mine);
});

test('an interrupted note save after its rename does not strand the old managed voice address', async t => {
  const dir = await fs.mkdtemp(path.join(process.env.TMPDIR, 'voice-note-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const first = await endpoint(t, 'one'), next = await endpoint(t, 'two');
  await saveVoiceSettings(dir, 'fabric', first.port, first);
  await interruptedWrite(t, path.join(dir, 'seedhost-voice.json'), () => saveVoiceSettings(dir, 'fabric', next.port, next), true);
  assert.equal((await readVoiceSettings(dir, 'fabric')).host, voiceHostOf(first));
  assert.equal(await ownVoiceHost(dir, 'fabric'), null);
  await saveVoiceSettings(dir, 'fabric', next.port, next);
  assert.equal((await readVoiceSettings(dir, 'fabric')).host, voiceHostOf(next));
});

test('a failed first write must not claim a matching endpoint the user enters later', async t => {
  const dir = await fs.mkdtemp(path.join(process.env.TMPDIR, 'voice-first-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const first = await endpoint(t, 'one'), next = await endpoint(t, 'two');
  const file = voiceConfigFile(dir, 'fabric');
  await interruptedWrite(t, file, () => saveVoiceSettings(dir, 'fabric', first.port, first));
  await fs.writeFile(file, `voice_host=${voiceHostOf(first)}\n`);
  await saveVoiceSettings(dir, 'fabric', next.port, next);
  assert.equal((await readVoiceSettings(dir, 'fabric')).host, voiceHostOf(first));
  assert.equal(await ownVoiceHost(dir, 'fabric'), voiceHostOf(first));
});
