import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import test from 'node:test';
import { GroupSharedAddress, GROUP_VOICE_TUNNEL } from '../dist/src/core/group-address.js';
import { PlayitApiRefusal } from '../dist/src/core/playit-network.js';
import { ensureUdpTunnel } from '../dist/src/core/udp-tunnel.js';
import { VOICE_TUNNEL } from '../dist/src/core/voice-chat.js';

async function port(t) {
  const socket = createSocket('udp4');
  socket.bind(0, '127.0.0.1'); await once(socket, 'listening');
  t.after(() => socket.close());
  return socket.address().port;
}

const key = 'c'.repeat(64);
const voice = VOICE_TUNNEL;
const generic = { prefix: 'Seed Hosting UDP ', label: 'UDP', description: 'test server' };
function entry(options, kind = voice) {
  return { id: randomUUID(), name: options.name, user_enabled: true, tunnel_type: kind.type ?? null, port_type: 'udp',
    origin: { type: 'agent', details: { agent_id: options.agentId, config_data: { fields: [
      { name: 'local_ip', value: '127.0.0.1' }, { name: 'local_port', value: String(options.localPort) },
    ] } } }, connect_addresses: [{ type: 'auto', value: { address: 'voice.tun.ply.gg', default_port: options.localPort } }] };
}

for (const kind of [voice, generic]) {
  for (const change of ['same port', 'new port', 'disabled after update', 'other agent after update', 'renamed after update', 'normal']) {
    test(`${kind.label} tunnel across a port move: ${change}`, async t => {
      const options = { agentId: randomUUID(), name: kind.prefix + 'group', localPort: await port(t) };
      const tunnel = entry(options, kind), requested = change === 'same port' ? options.localPort : await port(t);
      const initiallyActive = change.includes('after') || change === 'normal';
      tunnel.user_enabled = initiallyActive;
      const updates = [];
      const api = async (_key, route, body) => {
        if (route === '/v1/tunnels/list') return { tunnels: [structuredClone(tunnel)] };
        if (route === '/tunnels/update') {
          updates.push(body); tunnel.user_enabled = body.enabled;
          tunnel.origin.details.config_data.fields[1].value = String(body.local_port);
          if (change === 'disabled after update') tunnel.disabled_by_admin = true;
          if (change === 'other agent after update') tunnel.origin.details.agent_id = randomUUID();
          if (change === 'renamed after update') tunnel.name = kind.prefix + 'other';
          return {};
        }
        throw Error('Unexpected route ' + route);
      };
      const run = () => ensureUdpTunnel(api, key, kind, { ...options, localPort: requested });
      if (change === 'normal') {
        const result = await run();
        assert.deepEqual(result, { tunnelId: tunnel.id, endpoint: { address: 'voice.tun.ply.gg', port: options.localPort } });
        assert.equal(updates[0].local_port, requested);
      } else {
        await assert.rejects(run(), { code: 'UDP_TUNNEL_UNAVAILABLE', message: /disabled|did not point|changed/i });
      }
      assert.equal(updates.length, initiallyActive ? 1 : 0);
      if (!initiallyActive) {
        assert.equal(tunnel.user_enabled, false);
        tunnel.user_enabled = true; // The owner has since turned it back on.
        assert.equal((await run()).tunnelId, tunnel.id);
      }
    });
  }
}

for (const when of ['agent wait', 'create relist', 'update relist', 'not cancelled']) {
  test(`shared voice respects a stop during ${when}`, async t => {
    const localPort = await port(t), previous = await port(t);
    const record = { version: 1, agentId: randomUUID(), tunnelId: randomUUID(), tunnelName: 'Test group', address: 'test.tun.ply.gg', port: previous };
    const tunnel = entry({ agentId: record.agentId, name: GROUP_VOICE_TUNNEL, localPort: when === 'update relist' ? previous : localPort });
    let cancelled = false, creates = 0, updates = 0, visible = when === 'update relist';
    const api = async (_key, route, body) => {
      if (route === '/v1/tunnels/list') {
        if ((when === 'create relist' && visible) || (when === 'update relist' && updates)) cancelled = true;
        return { tunnels: visible ? [structuredClone(tunnel)] : [] };
      }
      if (route === '/v1/tunnels/create') {
        creates++;
        if (creates === 1 && (when === 'agent wait' || when === 'not cancelled')) {
          cancelled = when === 'agent wait';
          throw new PlayitApiRefusal('Wait for check-in', 'AgentVersionTooOld');
        }
        visible = true;
        return { id: tunnel.id };
      }
      if (route === '/tunnels/update') {
        updates++; tunnel.origin.details.config_data.fields[1].value = String(body.local_port);
        return {};
      }
      throw Error('Unexpected route ' + route);
    };
    const address = new GroupSharedAddress(process.env.TMPDIR, 'a'.repeat(64), { api, pollMs: 1, createVisibleMs: 200 });
    const lookup = address.voiceEndpoint(record, key, localPort, () => cancelled);
    if (when === 'not cancelled') {
      assert.equal((await lookup).address, 'voice.tun.ply.gg');
      assert.equal(creates, 2, 'a valid host can retry after check-in');
    } else {
      const result = await lookup.catch(error => error);
      t.diagnostic(`${when}: create calls=${creates}, update calls=${updates}, result=${result?.message ?? result?.address}`);
      assert.equal(creates, when === 'update relist' ? 0 : 1, 'a stopped host must not retry creation');
      assert.match(result?.message ?? '', /no longer needed/, 'late results cannot publish an address after Stop');
    }
  });
}
