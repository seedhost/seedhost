// All provider results are local stand-ins; no process is started.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
const core = name => import(`../dist/src/core/${name}.js`);
const { SeedHostApplication } = await core('application');
const { RelayNode } = await core('relay');
const { createIdentity } = await core('peer-transport');
const { saveVoiceSettings, readVoiceSettings, VOICE_TUNNEL, voiceHostOf } = await core('voice-chat');
const { ensureUdpTunnel } = await core('udp-tunnel');

for (const mode of ['disabled', 'enabled', 'transient']) {
  test(`voice preflight after handoff with the new PC's tunnel ${mode}`, async t => {
    const root = await mkdtemp(path.join(process.env.TMPDIR, 'voice-lookup-'));
    const udp = async address => {
      const socket = createSocket('udp4');
      socket.bind(0, '127.0.0.1'); await once(socket, 'listening');
      t.after(() => socket.close());
      return { address, port: socket.address().port };
    };
    const previous = await udp('previous.tun.ply.gg'), next = await udp('current.tun.ply.gg');
    const relay = new RelayNode(path.join(root, 'relay'), await createIdentity(), { log() {} });
    const a = new SeedHostApplication(path.join(root, 'a'), await createIdentity(), { groupHandbackCheckMs: 0 });
    const b = new SeedHostApplication(path.join(root, 'b'), await createIdentity(), {
      groupHandbackCheckMs: 0, voicePortFree: async () => true,
      voiceAddress: async (serverId, localPort) => {
        const agentId = randomUUID(), name = VOICE_TUNNEL.prefix + serverId;
        const api = async (_key, route) => {
          if (mode === 'transient') throw Error('temporary fixture outage');
          assert.equal(route, '/v1/tunnels/list');
          return { tunnels: [{ id: randomUUID(), name, user_enabled: mode !== 'disabled', port_type: 'udp',
            tunnel_type: VOICE_TUNNEL.type, origin: { type: 'agent', details: { agent_id: agentId, config_data: { fields: [
              { name: 'local_ip', value: '127.0.0.1' }, { name: 'local_port', value: String(localPort) },
            ] } } }, connect_addresses: [{ type: 'auto', value: { address: next.address, default_port: next.port } }] }] };
        };
        return (await ensureUdpTunnel(api, 'a'.repeat(64), VOICE_TUNNEL, { agentId, name, localPort })).endpoint;
      },
    });
    t.after(async () => {
      await b.close(); await a.close(); await relay.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    await relay.open(); await relay.listen({ host: '127.0.0.1', port: 0 });
    await a.open(); await b.open();
    const pin = relay.identity.fingerprint;
    await relay.trust('Owner', a.identity.fingerprint); await relay.setOwner(a.identity.fingerprint);
    await a.addPeer({ name: 'Group', fingerprint: pin, ...relay.endpoint });
    const source = path.join(root, 'source');
    await mkdir(path.join(source, 'mods'), { recursive: true });
    await writeFile(path.join(source, 'server.properties'), 'server-port=0\n');
    await writeFile(path.join(source, 'mods', 'voicechat-fabric-test.jar'), 'marker');
    await saveVoiceSettings(source, 'fabric', previous.port, previous);
    await a.importExisting(source, true); await a.saveRelay({ fingerprint: pin, parkOnStop: false });
    await b.joinHostingGroup({ code: (await a.createInvite()).code, name: 'Friend' });
    await a.parkAtRelay(); await relay.settled(); await b.claimPendingGroup(pin); await relay.settled();
    const state = await b.prepareVoice(b.activeServer());
    const saved = (await readVoiceSettings(b.activeServer().serverDir, 'fabric')).host;
    assert.equal((await relay.custody()).owner, b.identity.fingerprint);
    t.diagnostic(`${mode}: current PC owns world; state=${state.state}, detail=${state.detail}, config=${saved}`);
    if (mode === 'disabled') {
      assert.match(state.detail, /disabled/);
      assert.equal(saved, '', 'confirmed unavailable is not a transient lookup failure: never advertise the old PC’s managed voice endpoint');
      assert.equal(state.address, null);
      assert.equal(state.state, 'problem');
    } else {
      assert.equal(saved, voiceHostOf(mode === 'enabled' ? next : previous));
    }
  });
}
