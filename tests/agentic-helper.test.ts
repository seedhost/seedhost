import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SeedHostApplication } from '../src/core/application.js';
import { createIdentity } from '../src/core/peer-transport.js';
import { PremiumService } from '../src/premium/server.js';
import { PremiumClient } from '../src/core/premium-client.js';
import { AgenticHelper } from '../src/core/agentic-helper.js';

async function makeTempDir(prefix: string): Promise<string> {
  const base = process.env.TMPDIR || path.join(os.tmpdir(), 'seedhost-test-scratch');
  await mkdir(base, { recursive: true });
  return mkdtemp(path.join(base, prefix));
}

test('AgenticHelper runs read-only diagnostics on DeepSeek V4.1 Flash, proposes approval-first fixes, creates backup, and enforces destructive guardrails', async () => {
  const dir = await makeTempDir('agent-helper-');
  const appRoot = path.join(dir, 'app');
  const premRoot = path.join(dir, 'prem');
  const clientRoot = path.join(dir, 'client');
  const fakeSteamCmd = path.join(dir, 'fake-steamcmd.mjs');

  await writeFile(fakeSteamCmd, `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const idx = process.argv.indexOf('+force_install_dir');
    const target = process.argv[idx + 1];
    mkdirSync(target, { recursive: true });
    writeFileSync(path.join(target, 'RustDedicated.exe'), 'RUST-EXE');
  `);

  // Loopback DeepSeek mock that issues read_server_summary first, then proposes both a safe edit AND a destructive wipe
  let deepSeekStep = 0;
  const deepSeekServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(body.model, 'deepseek-flash');
      deepSeekStep++;
      const hasTool = body.messages.some((m: any) => m.role === 'tool');
      res.writeHead(200, { 'content-type': 'application/json' });
      if (!hasTool) {
        res.end(JSON.stringify({
          model: 'deepseek-flash',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'read_server_summary', arguments: '{}' } }],
            },
          }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }));
        return;
      }
      const lastUser = [...body.messages].reverse().find((m: any) => m.role === 'user')?.content ?? '';
      if (lastUser.includes('wipe')) {
        res.end(JSON.stringify({
          model: 'deepseek-flash',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: 'I can perform a map wipe keeping your blueprints.',
              tool_calls: [{
                id: 'tc_wipe',
                type: 'function',
                function: { name: 'wipe_rust_map', arguments: JSON.stringify({ mode: 'map', seed: 55555, reason: 'Fresh map wipe requested' }) },
              }],
            },
          }],
          usage: { prompt_tokens: 150, completion_tokens: 40, total_tokens: 190 },
        }));
        return;
      }
      res.end(JSON.stringify({
        model: 'deepseek-flash',
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: 'I recommend raising maxPlayers to 75 and saveInterval to 240.',
            tool_calls: [{
              id: 'tc_cfg',
              type: 'function',
              function: {
                name: 'edit_rust_config',
                arguments: JSON.stringify({ patch: { maxPlayers: 75, saveInterval: 240 }, reason: 'Optimize save cadence and slots' }),
              },
            }],
          },
        }],
        usage: { prompt_tokens: 140, completion_tokens: 35, total_tokens: 175 },
      }));
    });
  });
  await new Promise<void>((r) => deepSeekServer.listen(0, '127.0.0.1', r));
  const deepSeekBase = `http://127.0.0.1:${(deepSeekServer.address() as { port: number }).port}/v1`;

  const premiumService = new PremiumService({
    root: premRoot,
    devMock: true,
    deepseek: { apiKey: 'sk-test-deepseek', baseUrl: deepSeekBase, model: 'deepseek-flash' },
  });
  const identity = await createIdentity();
  const app = new SeedHostApplication(appRoot, identity, {
    rustInstaller: { steamCmdExecutable: fakeSteamCmd, platform: 'win32' },
  });

  try {
    const { baseUrl } = await premiumService.start();
    const premiumClient = new PremiumClient(clientRoot, { baseUrl });
    await premiumClient.signIn('helperuser', 'pass1234');
    await premiumClient.checkout({ agent: 'agent_starter', cloudSync: 'none' });

    await app.open();
    const created = await app.createRustServer({ name: 'Helper Rust', maxPlayers: 50, seed: 11111 });

    const helper = new AgenticHelper(app, premiumClient);

    // 1. Approval-first mode: read_server_summary runs automatically, edit_rust_config waits for user approval!
    const turn1 = await helper.sendUserMessage('Please increase my Rust server max players and tune saves');
    assert.equal(turn1.reply.toolTrace?.[0]?.tool, 'read_server_summary');
    assert.equal(turn1.reply.proposals?.length, 1);
    const prop = turn1.reply.proposals![0]!;
    assert.equal(prop.status, 'pending');
    assert.equal(prop.risk, 'safe');

    // Before approval, config is UNCHANGED
    const before = await app.getRustInfo(created.serverId);
    assert.equal(before.config.maxPlayers, 50);

    // Approve proposal -> applies cleanly & snapshots
    const applied = await helper.approveProposal(prop.id);
    assert.equal(applied.status, 'applied');
    const after = await app.getRustInfo(created.serverId);
    assert.equal(after.config.maxPlayers, 75);
    assert.equal(after.config.saveInterval, 240);

    // 2. Enable safe auto-approve toggle, then ask for a DESTRUCTIVE map wipe -> MUST STILL STAY PENDING!
    helper.setAutoApproveSafeFixes(true);
    const turn2 = await helper.sendUserMessage('Now wipe my Rust map with seed 55555');
    const wipeProp = turn2.reply.proposals?.[0]!;
    assert.equal(wipeProp.tool, 'wipe_rust_map');
    assert.equal(wipeProp.risk, 'destructive');
    assert.equal(wipeProp.status, 'pending'); // NEVER auto-approved!

    // User rejects wipe -> seed stays 11111
    const rejected = helper.rejectProposal(wipeProp.id);
    assert.equal(rejected.status, 'rejected');
    const stillOldSeed = await app.getRustInfo(created.serverId);
    assert.equal(stillOldSeed.config.seed, 11111);

    // Quota incremented cleanly (2 user turns + tracked micro-dollar spend under $1.50 Standard ceiling!)
    assert.equal(turn2.quota?.messagesUsed, 2);
    assert.equal(turn2.quota?.budgetMicroUsd, 1_500_000);
    assert.ok((turn2.quota?.spendMicroUsd ?? 0) > 0);
    assert.ok(deepSeekStep >= 3);
  } finally {
    await app.close().catch(() => undefined);
    await premiumService.close();
    deepSeekServer.closeAllConnections();
    deepSeekServer.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

test('AgenticHelper injects live server context and supports batch server.properties tuning and instant backup snapshots', async () => {
  const dir = await makeTempDir('agent-batch-');
  const appRoot = path.join(dir, 'app');
  const premRoot = path.join(dir, 'prem');
  const clientRoot = path.join(dir, 'client');
  const mcSource = path.join(dir, 'mc-src');

  await mkdir(mcSource, { recursive: true });
  await writeFile(path.join(mcSource, 'server.jar'), 'FAKE-MC-JAR');
  await writeFile(path.join(mcSource, 'eula.txt'), 'eula=true\n');
  await writeFile(path.join(mcSource, 'server.properties'), 'motd=Batch Test\nview-distance=12\nsimulation-distance=10\n');

  let capturedPrompt = '';
  const deepSeekServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const lastUser = [...body.messages].reverse().find((m: any) => m.role === 'user')?.content ?? '';
      capturedPrompt = lastUser;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (lastUser.includes('backup')) {
        res.end(JSON.stringify({
          model: 'deepseek-flash',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: 'Saving a verified snapshot now.',
              tool_calls: [{ id: 'tc_snap', type: 'function', function: { name: 'create_backup_snapshot', arguments: JSON.stringify({ reason: 'User requested manual backup' }) } }],
            },
          }],
          usage: { prompt_tokens: 90, completion_tokens: 25, total_tokens: 115 },
        }));
        return;
      }
      res.end(JSON.stringify({
        model: 'deepseek-flash',
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: 'Lowering **view-distance** and **simulation-distance** together.',
            tool_calls: [{
              id: 'tc_batch',
              type: 'function',
              function: {
                name: 'edit_server_properties_batch',
                arguments: JSON.stringify({ changes: { 'view-distance': '8', 'simulation-distance': '6' }, reason: 'Stabilize 20 TPS' }),
              },
            }],
          },
        }],
        usage: { prompt_tokens: 110, completion_tokens: 35, total_tokens: 145 },
      }));
    });
  });
  await new Promise<void>((r) => deepSeekServer.listen(0, '127.0.0.1', r));
  const deepSeekBase = `http://127.0.0.1:${(deepSeekServer.address() as { port: number }).port}/v1`;

  const premiumService = new PremiumService({
    root: premRoot,
    devMock: true,
    deepseek: { apiKey: 'sk-test-deepseek', baseUrl: deepSeekBase, model: 'deepseek-flash' },
  });
  const identity = await createIdentity();
  const app = new SeedHostApplication(appRoot, identity);

  try {
    const { baseUrl } = await premiumService.start();
    const premiumClient = new PremiumClient(clientRoot, { baseUrl });
    await premiumClient.signIn('mcuser', 'pass1234');
    await premiumClient.checkout({ agent: 'agent_starter', cloudSync: 'none' });

    await app.open();
    await app.importExisting(mcSource, true);

    const helper = new AgenticHelper(app, premiumClient);
    const turn1 = await helper.sendUserMessage('Fix my lag');
    assert.match(capturedPrompt, /\[Live Server Context: name="/);
    const prop = turn1.reply.proposals?.[0]!;
    assert.equal(prop.tool, 'edit_server_properties_batch');
    assert.match(prop.diffPreview, /- view-distance=12/);
    assert.match(prop.diffPreview, /\+ view-distance=8/);
    assert.match(prop.diffPreview, /\+ simulation-distance=6/);

    const applied = await helper.approveProposal(prop.id);
    assert.equal(applied.status, 'applied');
    const state = await app.getState();
    const updatedProps = await readFile(path.join(state.server!.serverDir, 'server.properties'), 'utf8');
    assert.match(updatedProps, /view-distance=8/);
    assert.match(updatedProps, /simulation-distance=6/);

    const turn2 = await helper.sendUserMessage('Take a backup now');
    const snapProp = turn2.reply.proposals?.[0]!;
    assert.equal(snapProp.tool, 'create_backup_snapshot');
    const snapApplied = await helper.approveProposal(snapProp.id);
    assert.equal(snapApplied.status, 'applied');
  } finally {
    await app.close().catch(() => undefined);
    await premiumService.close();
    deepSeekServer.closeAllConnections();
    deepSeekServer.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});
