import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { OwnershipLedger } from '../dist/src/core/ownership.js';
import { startHostVoiceGateway } from '../dist/src/core/voice-gateway.js';

test('a delayed voice registration cannot replace the next holder or receive their datagrams', { timeout: 20000 }, async t => {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'voice-transfer-'));
  const a = await createIdentity(), b = await createIdentity();
  const relay = new RelayNode(root, await createIdentity(), { log() {} });
  const blocked = Promise.withResolvers(), release = Promise.withResolvers();
  const doneA = Promise.withResolvers(), doneB = Promise.withResolvers();
  const gateways = [], sockets = [], heard = [];
  t.after(async () => {
    release.resolve();
    await Promise.all(gateways.map(gateway => gateway.close()));
    await relay.close();
    await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await relay.open(); await relay.trust('A', a.fingerprint); await relay.trust('B', b.fingerprint);
  await relay.listen(); await relay.setOwner(a.fingerprint); await relay.setAlwaysOn(a.fingerprint, 'address');
  const peer = { ...relay.endpoint, fingerprint: relay.identity.fingerprint }, port = await relay.listenVoice();
  relay.onVoiceAddress = async () => ({ state: 'ready', endpoint: { address: 'voice.tun.ply.gg', port }, detail: 'ok' });
  const ledger = new OwnershipLedger(path.join(root, 'ownership.sqlite'), peer.fingerprint);
  const snapshotId = 'a'.repeat(64);
  await ledger.initialize(snapshotId);
  async function udp() {
    const socket = createSocket('udp4');
    socket.bind(0, '127.0.0.1'); await once(socket, 'listening');
    sockets.push(socket);
    return socket;
  }
  async function checkout(identity, label) {
    const mod = await udp();
    mod.on('message', (message, from) => {
      heard.push(label);
      mod.send(`${label}:${message}`, from.port, from.address);
    });
    const offer = await ledger.prepareTransfer(identity.fingerprint, snapshotId);
    await ledger.confirmTransfer(offer.id, identity.fingerprint);
    gateways.push(startHostVoiceGateway(identity, peer, mod.address().port, { expectedRoute: offer }));
    return offer;
  }

  // Real authenticated TLS, real ledger. Delay only completion of A's relay-voice-ready write.
  const register = relay.voice.register.bind(relay.voice);
  let delayed = false;
  t.mock.method(relay.voice, 'register', async (socket, source, ...args) => {
    const hold = source === a.fingerprint && !delayed;
    if (hold) {
      delayed = true;
      const write = socket.write.bind(socket);
      socket.write = (packet, cb) => {
        socket.write = write;
        return write(packet, error => {
          blocked.resolve();
          void release.promise.then(() => cb(error));
        });
      };
    }
    await register(socket, source, ...args);
    if (hold) doneA.resolve();
    if (source === b.fingerprint) doneB.resolve();
  });
  const player = await udp();
  const first = await checkout(a, 'A');
  await blocked.promise;
  await ledger.acceptTransfer({ id: 'park-back', lineage: first.lineage, source: a.fingerprint,
    target: peer.fingerprint, generation: first.generation + 1, snapshotId }, a.fingerprint, snapshotId);
  const second = await checkout(b, 'B');
  await doneB.promise;
  assert.equal(relay.voice.host.route.generation, second.generation);
  release.resolve(); await doneA.promise;
  const registered = relay.voice.host?.route.generation;
  const reply = once(player, 'message', { signal: AbortSignal.timeout(3000) });
  player.send('after-handoff', port, '127.0.0.1');
  const [message] = await reply;
  t.diagnostic(`expected generation=${second.generation}, registered=${registered}, reply=${message}`);
  assert.deepEqual(heard, ['B']);
  assert.equal(String(message), 'B:after-handoff');
  assert.equal(registered, second.generation);
});
