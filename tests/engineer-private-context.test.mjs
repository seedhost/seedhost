import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AgenticHelper } from '../dist/src/core/agentic-helper.js';
import { readManagedText } from '../dist/src/core/server-files.js';

const inspect = (name, args = {}) => ({ type: 'function', function: { name, arguments: JSON.stringify(args) } });
const config = filename => inspect('read_config_file', { filename });
async function fixture(t, calls) {
  const root = await mkdtemp(path.join(tmpdir(), 'engineer-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = 'e'.repeat(32);
  const serverDir = path.join(root, 'managed', 'servers', id);
  await mkdir(serverDir, { recursive: true });
  const server = { id, name: 'River', serverDir, snapshotId: 'a'.repeat(64), game: 'minecraft', state: 'offline',
    profile: { executable: 'fixture', args: [] } };
  const requests = [], logs = [];
  const app = { getState: async () => ({ server, logs, system: { totalMemoryMiB: 8192 } }),
    readServerFile: async (world, file) => { assert.equal(world, id); return readManagedText(root, serverDir, file, false); } };
  const premium = { accountGeneration: 1, async chatAgent(request) {
    requests.push(structuredClone(request));
    const first = requests.length === 1;
    return { model: 'fixture', quota: null, content: first ? null : 'Checked.',
      toolCalls: first ? calls.map((c, i) => ({ ...c, id: `step-${i}` })) : [] };
  } };
  const helper = new AgenticHelper(app, premium);
  const ask = async (prompt = 'Inspect settings') => {
    const { reply } = await helper.sendUserMessage(prompt);
    return { reply, tools: requests.at(-1).messages.filter(m => m.role === 'tool').map(m => m.content) };
  };
  const put = async (file, text) => {
    const target = path.join(serverDir, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
  };
  return { root, server, serverDir, app, helper, requests, logs, premium, ask, put };
}

test('Engineer redacts sensitive fields before the first request and every tool follow-up, preserving actionable context', async t => {
  const f = await fixture(t, [config('server.properties'), config('config/paper-global.yml'), inspect('read_latest_logs')]);
  await f.put('server.properties', 'motd=River\nrcon.password=LOCAL-ONLY-1\nlevel-seed=LOCAL-ONLY-2\nview-distance=9\n');
  await f.put('config/paper-global.yml', 'proxies:\n  velocity:\n    secret: "LOCAL-ONLY-3"\n    enabled: true\n');
  await f.put('logs/latest.log', '[INFO] Authorization: Bearer LOCAL-ONLY-4\n[WARN] Could not save\n');
  f.logs.push('auth token=LOCAL-ONLY-5', 'Plugin failed to load');
  const { tools } = await f.ask('Can you check? password: LOCAL-ONLY-6');
  assert.doesNotMatch(JSON.stringify(f.requests), /LOCAL-ONLY/);
  assert.doesNotMatch(JSON.stringify(f.helper.getState()), /LOCAL-ONLY/);
  assert.match(tools[0], /view-distance=9/);
  assert.match(tools[1], /enabled: true/);
  assert.match(tools[2], /Could not save/);
  assert.match(tools[2], /Plugin failed to load/);
  assert.match(await readFile(path.join(f.serverDir, 'server.properties'), 'utf8'), /LOCAL-ONLY-1/, 'never edits local files');
});

test('Engineer refuses config and log folders linked outside the selected world', async t => {
  const f = await fixture(t, [config('config/paper-global.yml'), inspect('read_latest_logs')]);
  const outside = path.join(f.root, 'other-world');
  await mkdir(outside);
  await writeFile(path.join(outside, 'paper-global.yml'), 'do-not-send');
  await writeFile(path.join(outside, 'latest.log'), 'do-not-send');
  for (const dir of ['config', 'logs']) await symlink(outside, path.join(f.serverDir, dir), process.platform === 'win32' ? 'junction' : 'dir');
  const { tools } = await f.ask();
  assert.doesNotMatch(JSON.stringify(tools), /do-not-send/);
  assert.doesNotMatch(JSON.stringify(f.requests), /other-world|engineer-context-/);
});

test('Large configs and multiline keys never ride an excerpt; log inspection reads only the end', async t => {
  const f = await fixture(t, [config('bukkit.yml'), inspect('read_latest_logs'), config('config/paper-global.yml')]);
  await f.put('bukkit.yml', `not-for-model: ${'x'.repeat(270_000)}`);
  await f.put('logs/latest.log', 'Old event\n' + 'x'.repeat(300_000) + '\n[WARN] Last useful line');
  await f.put('config/paper-global.yml', 'key: |\n  -----BEGIN PRIVATE KEY-----\n  LOCAL-ONLY-7\n  -----END PRIVATE KEY-----\nperformance: true\n');
  const { tools } = await f.ask();
  assert.doesNotMatch(JSON.stringify(tools), /not-for-model|Old event|LOCAL-ONLY/);
  assert.match(tools[1], /Last useful line/);
});

test('Oxide config with a private setting is inspected without exposing or blindly overwriting that setting', async t => {
  const f = await fixture(t, [config('oxide/config/Lights.json')]);
  f.server.game = 'rust';
  await f.put('oxide/plugins/Lights.cs', '// fixture');
  await f.put('oxide/config/Lights.json', JSON.stringify({ nested: { 'API Key': 'LOCAL-ONLY-8', speed: 35 } }));
  const { tools } = await f.ask();
  assert.doesNotMatch(JSON.stringify(f.requests), /LOCAL-ONLY/);
  assert.equal(JSON.parse(tools[0]).nested.speed, 35);
  f.premium.chatAgent = async () => ({ model: 'fixture', quota: null, content: null,
    toolCalls: [{ id: 'update', ...inspect('edit_rust_plugin_config', { pluginName: 'Lights', jsonContent: '{"speed":40}' }) }] });
  const reply = (await f.helper.sendUserMessage('Increase speed')).reply;
  assert.equal(reply.proposals?.length ?? 0, 0, 'no destructive replacement of a hidden value');
  assert.match(reply.toolTrace[0].summary, /private|secret|sensitive/i);
});

test('An account change during a tool read cannot leak output or allow another model request', async t => {
  const f = await fixture(t, [config('config/paper-global.yml')]);
  await f.put('config/paper-global.yml', 'value: 17');
  const read = f.app.readServerFile;
  f.app.readServerFile = async (world, file) => {
    const result = await read(world, file);
    if (file === 'config/paper-global.yml') f.premium.accountGeneration++;
    return result;
  };
  await assert.rejects(f.ask(), /account|conversation/i);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.helper.getState().messages, []);
});

test('A change of world during a tool read discards the cancelled turn before the next request', async t => {
  const f = await fixture(t, [config('config/paper-global.yml')]);
  await f.put('config/paper-global.yml', 'previous-world-content: true');
  const read = f.app.readServerFile;
  f.app.readServerFile = async (world, file) => {
    const result = await read(world, file);
    if (file === 'config/paper-global.yml') f.server.snapshotId = 'b'.repeat(64);
    return result;
  };
  await assert.rejects(f.ask('Inspect previous world'), /changed/i);
  assert.equal(f.requests.length, 1, 'no second billed request for a stale target');
  await f.ask('New revision');
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).messages), /previous.world/i);
});

test('No sensitive Minecraft fields reach the provider, even with unusual property syntax', async t => {
  const f = await fixture(t, [config('server.properties')]);
  await f.put('server.properties', 'rcon.password LOCAL-ONLY-11\nmanagement-server-secret=LOCAL-ONLY-12\ncustom.proxy.value=LOCAL-ONLY-13\nview-distance=10\nonline-mode=true\n');
  const { tools } = await f.ask();
  assert.doesNotMatch(JSON.stringify(tools), /LOCAL-ONLY/);
  assert.match(tools[0], /view-distance=10/);
  assert.match(tools[0], /online-mode=true/);
});

test('Diagnostics keep private command values, cloud links and home paths off the wire', async t => {
  const f = await fixture(t, [inspect('read_latest_logs')]);
  f.logs.push('Connected from /home/LOCAL-ONLY-1/server/dir', 'Loaded C:\\Users\\LOCAL-ONLY-2\\server\\mods',
    'Unexpected exception /login LOCAL-ONLY-3', 'Download: https://example.invalid/archive?access=LOCAL-ONLY-4', 'Problems loading module X');
  const { tools } = await f.ask();
  assert.doesNotMatch(JSON.stringify(tools), /LOCAL-ONLY/);
  assert.match(tools[0], /Problems loading module X/);
});
