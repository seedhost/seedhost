import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSocket } from 'node:dgram';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { VOICE_TUNNEL, chooseVoicePort, ownVoiceHost, parseVoiceSettings, pingVoiceChat, readVoiceSettings, saveVoiceSettings, voiceConfigFile, withVoiceSettings } from '../dist/src/core/voice-chat.js';
import { ensureUdpTunnel, removeUdpTunnels } from '../dist/src/core/udp-tunnel.js';

const AGENT = '9f1b0f18-1f2e-4a5c-9a1f-3f0c8f0d77aa', KEY = 'c'.repeat(64);
const KIND = VOICE_TUNNEL;
async function folder(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'seedhost-voice-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('only port and voice_host change; comments, other values and line endings stay', () => {
  const text = '# The port\r\nport=24454\r\nbind_address=\r\n# Host\r\nvoice_host=\r\ncodec=VOIP\r\n';
  assert.equal(withVoiceSettings(text, { port: 24460, host: 'a.ply.gg:1234' }), '# The port\r\nport=24460\r\nbind_address=\r\n# Host\r\nvoice_host=a.ply.gg:1234\r\ncodec=VOIP\r\n');
  assert.equal(withVoiceSettings(text, { host: '' }), text);
  assert.equal(withVoiceSettings(null, { port: 24454 }), 'port=24454\n');
  assert.deepEqual(parseVoiceSettings('port = 25000\nvoice_host = play.example.com\\:24454\n'), { port: 25000, host: 'play.example.com:24454' });
  assert.deepEqual(parseVoiceSettings('port=nonsense'), { port: 24454, host: '' });
});

test('a voice address Seed Hosting wrote is replaced and cleared; one the person typed never is', async (t) => {
  const dir = await folder(t), host = async () => (await readVoiceSettings(dir, 'fabric')).host;
  await saveVoiceSettings(dir, 'fabric', 24454, { address: 'one.ply.gg', port: 1000 });
  assert.equal(await host(), 'one.ply.gg:1000', 'also before the mod ever wrote its file');
  assert.equal(await ownVoiceHost(dir, 'fabric'), null);
  await saveVoiceSettings(dir, 'fabric', 24455, { address: 'two.ply.gg', port: 2000 });
  assert.deepEqual(await readVoiceSettings(dir, 'fabric'), { port: 24455, host: 'two.ply.gg:2000' });
  await saveVoiceSettings(dir, 'fabric', 24455, undefined);
  assert.equal(await host(), 'two.ply.gg:2000', 'a failed lookup keeps the last address');
  await saveVoiceSettings(dir, 'fabric', 24455, null);
  assert.equal(await host(), '');
  await writeFile(voiceConfigFile(dir, 'fabric'), 'port=24455\nvoice_host=my.example.com:7777\n');
  assert.equal(await ownVoiceHost(dir, 'fabric'), 'my.example.com:7777');
  await saveVoiceSettings(dir, 'fabric', 24456, { address: 'three.ply.gg', port: 3000 });
  assert.deepEqual(await readVoiceSettings(dir, 'fabric'), { port: 24456, host: 'my.example.com:7777' });
  await saveVoiceSettings(dir, 'paper', 24454, null);
  assert.ok(existsSync(path.join(dir, 'plugins', 'voicechat', 'voicechat-server.properties')), 'Paper keeps it with the plugins');
});

test('the world keeps its voice port unless another program has it', async () => {
  assert.equal(await chooseVoicePort(25000, async () => true), 25000);
  assert.equal(await chooseVoicePort(24454, async (port) => port > 24455), 24456);
  assert.equal(await chooseVoicePort(-1, async () => true), 24454);
  await assert.rejects(chooseVoicePort(24454, async () => false), /No free UDP port near 24454/);
});

test('the check uses the mod’s own ping: an echo proves the route, silence and other replies do not', async (t) => {
  const answer = async (reply) => {
    const server = createSocket('udp4');
    await new Promise((resolve) => server.bind(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    server.on('message', (message, from) => { const out = reply(message); if (out) server.send(out, from.port, from.address); });
    return { address: '127.0.0.1', port: server.address().port };
  };
  // Simple Voice Chat 2.6.28 PingHandler: 0xff, PING_V1, a length byte and 24 bytes, answered with those 24 bytes.
  const mod = await answer((message) => message[0] === 0xff && message.subarray(1, 17).toString('hex') === '58bc9ae9c7a845e4a11cefbb67199425' && message[17] === 24 ? message.subarray(18) : null);
  assert.ok(await pingVoiceChat(mod) >= 1);
  assert.equal(await pingVoiceChat(await answer(() => null), { timeoutMs: 300 }), null);
  assert.equal(await pingVoiceChat(await answer(() => Buffer.alloc(24)), { timeoutMs: 300 }), null);
});

test('one voice tunnel per name: created once, re-pointed in place, and removed without touching others', async () => {
  const tunnels = [{ id: '11111111-1111-4111-8111-111111111111', name: 'Seed Hosting Voice w1', tunnel_type: 'minecraft-java', port_type: 'tcp', origin: { details: { agent_id: AGENT } } }], routes = [];
  const api = async (_key, route, payload) => {
    routes.push(route);
    if (route === '/v1/tunnels/list') return { tunnels };
    if (route === '/v1/tunnels/create') {
      // Exactly what playit.gg's own "new tunnel" page sends for Simple Voice Chat.
      assert.deepEqual(payload, { name: 'Seed Hosting Voice w1', enabled: true, protocol: { type: 'tunnel-type', details: 'mc-simple-voice-chat' },
        origin: { type: 'agent', data: { agent_id: AGENT, config: { fields: [{ name: 'local_ip', value: '127.0.0.1' }, { name: 'local_port', value: '24454' }] } } },
        endpoint: { type: 'region', details: { region: 'global', port: null } } });
      tunnels.push({ id: '22222222-2222-4222-8222-222222222222', name: payload.name, tunnel_type: payload.protocol.details, port_type: 'udp', connect_addresses: [{ value: { address: 'voice.at.ply.gg:41234' } }],
        origin: { details: { agent_id: AGENT, config_data: { fields: structuredClone(payload.origin.data.config.fields) } } } });
      return { id: '22222222-2222-4222-8222-222222222222' };
    }
    if (route === '/tunnels/update') { tunnels.find((t) => t.id === payload.tunnel_id).origin.details.config_data.fields[1].value = String(payload.local_port); return {}; }
    if (route === '/tunnels/delete') { tunnels.splice(tunnels.findIndex((t) => t.id === payload.tunnel_id), 1); return null; }
    throw new Error(route);
  };
  const options = { agentId: AGENT, name: 'Seed Hosting Voice w1', localPort: 24454, pollMs: 1 };
  const first = await ensureUdpTunnel(api, KEY, KIND, options);
  assert.deepEqual(first.endpoint, { address: 'voice.at.ply.gg', port: 41234 });
  assert.deepEqual(await ensureUdpTunnel(api, KEY, KIND, { ...options, localPort: 24455 }), first, 'the public address stays');
  assert.equal(routes.filter((r) => r === '/v1/tunnels/create').length, 1);
  await assert.rejects(ensureUdpTunnel(api, KEY, KIND, { ...options, name: 'Something else' }), /Invalid voice chat tunnel request/);
  assert.equal(await removeUdpTunnels(api, KEY, KIND, { agentId: AGENT, name: options.name, pollMs: 1 }), 1);
  assert.equal(tunnels.length, 1, 'the Minecraft tunnel is still there');
});

test('a settings line full of spaces is read at once', () => {
  const started = performance.now();
  assert.equal(parseVoiceSettings('voice_host=x' + ' '.repeat(200_000) + 'x\r\nport=24460 \r\n').port, 24460);
  assert.ok(performance.now() - started < 1000);
});

test('a PC that stopped hosting never re-points the group’s voice tunnel', async () => {
  const agentId = '239a25b9-9377-4d34-be26-94f11ec1813e', routes = [];
  const api = async (_key, route) => { routes.push(route); return { tunnels: [] }; };
  await assert.rejects(ensureUdpTunnel(api, 'c'.repeat(64), VOICE_TUNNEL, { agentId, name: VOICE_TUNNEL.prefix + 'world', localPort: 24454, cancelled: () => true }), /no longer needed/);
  assert.deepEqual(routes, ['/v1/tunnels/list']);
});
