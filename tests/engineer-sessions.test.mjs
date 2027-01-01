import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EngineerSessions } from '../dist/src/core/engineer-sessions.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';

const a = 'a'.repeat(32), b = 'b'.repeat(32);
const choices = [a, b].map((id, i) => ({ id, name: i ? 'Oak' : 'Birch', game: 'minecraft', serverDir: `/fixture/${i}`,
  snapshotId: id.repeat(2), profile: { executable: 'fixture', args: ['-Xmx2048M', '-jar', 'server.jar'] }, state: 'offline' }));
const vault = { encrypt: s => Buffer.from(s).reverse(), decrypt: data => Buffer.from(data).reverse().toString() };
const call = (name, args = {}) => ({ id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } });
async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'engineer-sessions-'));
  t.after(async () => { await state.close?.(); await rm(root, { recursive: true, force: true, maxRetries: 6 }); });
  const state = { server: structuredClone(choices[0]), epoch: 0, owner: '4'.repeat(64), saves: 0, prompts: [], tools: [] };
  const app = {
    getEngineerSelection: () => ({ serverId: state.server?.id ?? null, game: state.server?.game ?? 'minecraft', epoch: state.epoch }),
    getState: async () => ({ server: structuredClone(state.server), system: { totalMemoryMiB: 8192 }, logs: [] }),
    readServerFile: async () => ({ text: 'motd=Fixture', hash: 'fixture' }),
    createSnapshot: async () => { state.saves++; state.server.snapshotId = 'f'.repeat(64); },
    configureSimpleProfile: async ({ javaExecutable, memoryMiB }, proof) => {
      await proof.checkTarget(); proof.checkSession();
      const profile = { executable: javaExecutable, args: [`-Xmx${memoryMiB}M`, '-jar', 'server.jar'] };
      proof.onProfile(profile);
      state.server.profile = profile;
    },
    saveProfile: async (profile, proof) => {
      await proof.checkTarget(); proof.checkSession();
      state.server.profile = structuredClone(profile);
    },
  };
  const premium = { accountGeneration: 1,
    getEngineerAccount: async () => {
      if (!state.owner) throw new Error('Sign in first.');
      return { key: state.owner, mode: 'account' };
    },
    async chatAgent(input) {
      state.prompts.push(structuredClone(input.messages));
      if (state.delay) await state.delay();
      return { content: `Advice for ${state.server?.name ?? 'this PC'}`, model: 'fixture', quota: null, toolCalls: state.tools.splice(0) };
    },
  };
  const select = i => { state.server = i < 0 ? null : structuredClone(choices[i]); ++state.epoch; };
  const login = owner => { state.owner = owner; ++premium.accountGeneration; };
  const open = (keys = vault) => new EngineerSessions(app, premium, root, keys);
  const files = async () => (await readdir(path.join(root, 'engineer-history')).catch(() => [])).map(file => path.join(root, 'engineer-history', file));
  return { state, root, app, premium, open, files, select, login };
}

test('Reopening restores scrubbed questions and context only for this server and login, never the auto-apply switch', async t => {
  const f = await fixture(t), marker = randomUUID();
  let chats = f.open();
  await chats.setAutoApproveSafeFixes(true);
  await chats.sendUserMessage(`First lag report. token=${marker}`);
  f.select(1);
  const other = await chats.getState();
  assert.equal(other.serverId, b);
  assert.deepEqual(other.messages, []);
  assert.equal(other.autoApproveSafeFixes, false);
  await chats.sendUserMessage('Only for Oak');
  assert.doesNotMatch(JSON.stringify(f.state.prompts.at(-1)), /Birch|First lag/);
  f.select(0); chats = f.open();
  const returned = await chats.getState();
  assert.equal(returned.history, 'account');
  assert.equal(returned.serverId, a);
  assert.equal(returned.autoApproveSafeFixes, false);
  assert.equal(returned.messages.length, 2);
  assert.equal(returned.messages[1].content, 'Advice for Birch');
  await chats.sendUserMessage('What did you find?');
  const context = JSON.stringify(f.state.prompts.at(-1));
  assert.match(context, /First lag report/); assert.match(context, /Advice for Birch/);
  assert.doesNotMatch(context, /Only for Oak/);
  assert.ok(!JSON.stringify(f.state.prompts).includes(marker));
  const owner = f.state.owner;
  f.login('5'.repeat(64));
  assert.deepEqual((await chats.getState()).messages, []);
  await chats.sendUserMessage('Question for a different account');
  f.login(null); await assert.rejects(chats.getState(), /sign|account/i);
  f.login(owner);
  assert.equal((await chats.getState()).messages.length, 4);
  assert.doesNotMatch(JSON.stringify(await chats.getState()), /different account/);
  await chats.resetConversation();
  assert.deepEqual((await f.open().getState()).messages, []);
  f.select(1);
  assert.equal((await f.open().getState()).messages[0].content, 'Only for Oak');
  assert.equal((await f.files()).length, 2);
});

for (const choice of ['pending', 'rejected', 'applied', 'undone', 'automatic']) {
  test(`Decision ${choice} survives as a non-actionable decision, not a command or approval`, async t => {
    const f = await fixture(t), chats = f.open();
    f.state.tools.push(call('set_minecraft_memory', { memoryMiB: 4096, reason: 'Allow another 2 GB' }));
    if (choice === 'automatic') await chats.setAutoApproveSafeFixes(true);
    const { reply } = await chats.sendUserMessage('Review my RAM');
    const id = reply.proposals[0].id;
    if (choice === 'rejected') await chats.rejectProposal(id);
    if (choice === 'applied' || choice === 'undone') {
      const result = await chats.approveProposal(id);
      assert.equal(result.status, 'applied', result.resultMessage);
    }
    if (choice === 'undone') assert.equal((await chats.undoProposal(id)).status, 'undone');
    const fresh = f.open(), saved = await fresh.getState();
    const proposal = saved.messages[1].proposals[0];
    const status = choice === 'pending' ? 'expired' : choice === 'automatic' ? 'applied' : choice;
    assert.equal(proposal.status, status, proposal.resultMessage);
    assert.equal(f.state.server.profile.args[0], status === 'applied' ? '-Xmx4096M' : '-Xmx2048M');
    assert.equal(proposal.archived, true);
    assert.deepEqual(proposal.args, {});
    assert.equal(proposal.undoLabel, undefined);
    assert.deepEqual(saved.pendingProposals, []);
    await assert.rejects(fresh.approveProposal(id), /not found|expired/i);
    await assert.rejects(fresh.undoProposal(id), /no longer|expired/i);
    await fresh.sendUserMessage('What happened to memory?');
    const prior = f.state.prompts.at(-1);
    assert.ok(prior.every(m => m.role !== 'tool' && !m.tool_calls));
    assert.match(JSON.stringify(prior), new RegExp(status, 'i'));
    assert.equal(saved.autoApproveSafeFixes, false);
  });
}

for (const race of ['world', 'there and back', 'account', 'sign-out and back']) {
  test(`A late model answer never becomes a stored or actionable reply after a change of ${race}`, async t => {
    const f = await fixture(t), chats = f.open();
    const gate = Promise.withResolvers(), called = Promise.withResolvers();
    f.state.delay = async () => { called.resolve(); await gate.promise; };
    f.state.tools.push(call('create_backup_snapshot'));
    await chats.setAutoApproveSafeFixes(true);
    const incoming = chats.sendUserMessage('Never save this interrupted turn');
    await called.promise;
    if (race === 'world') f.select(1);
    if (race === 'there and back') { f.select(1); f.select(0); }
    if (race === 'account') f.login('5'.repeat(64));
    if (race === 'sign-out and back') { const old = f.state.owner; f.login(null); f.login(old); }
    gate.resolve();
    await assert.rejects(incoming, /changed|account|world|server|conversation/i);
    assert.equal(f.state.saves, 0);
    assert.deepEqual((await chats.getState()).messages, []);
    assert.deepEqual(await f.files(), []);
  });
}

test('A corrupt history never replaces a verified record or stops a live fix, and the warning stays visible', async t => {
  const f = await fixture(t), first = f.open();
  await first.sendUserMessage('Original advice');
  const [file] = await f.files(), damaged = Buffer.from('not a history'); await writeFile(file, damaged);
  const next = f.open();
  const state = await next.getState();
  assert.equal(state.history, 'unavailable');
  assert.deepEqual(state.messages, []);
  await next.sendUserMessage('Unpersisted turn');
  assert.equal((await next.getState()).messages.length, 2);
  assert.deepEqual(await readFile(file), damaged);
  await next.resetConversation();
  assert.deepEqual(await readFile(file), damaged);
  assert.equal((await next.getState()).history, 'unavailable');
});

test('Vault failure after a successful action never turns it into an invitation to retry', async t => {
  const f = await fixture(t);
  const chats = f.open({ ...vault, encrypt: () => { throw new Error('private fixture detail'); } });
  f.state.tools.push(call('create_backup_snapshot'));
  await chats.setAutoApproveSafeFixes(true);
  const result = await chats.sendUserMessage('Save my world');
  assert.equal(result.reply.proposals[0].status, 'applied');
  assert.equal(f.state.saves, 1);
  const state = await chats.getState();
  assert.equal(state.history, 'unavailable');
  assert.doesNotMatch(JSON.stringify(state), /private fixture detail/);
  assert.deepEqual(await f.files(), []);
});

test('No selection or no secure OS key store never writes chats to the world or falls back to plaintext', async t => {
  const f = await fixture(t);
  for (const which of [0, -1]) {
    f.select(which);
    const chats = f.open(which === 0 ? null : vault);
    await chats.sendUserMessage('Discuss current settings');
    assert.equal((await chats.getState()).history, 'memory');
    assert.deepEqual(await f.files(), []);
  }
});

test('Expected world mismatch before opening a question, changing automatic edits or clearing cannot act on the latest selection', async t => {
  const f = await fixture(t), chats = f.open();
  await chats.sendUserMessage('On Birch');
  await assert.rejects(chats.resetConversation(b), /world|changed/i);
  await assert.rejects(chats.setAutoApproveSafeFixes(true, b), /world|changed/i);
  await assert.rejects(chats.sendUserMessage('Wrong world', undefined, b), /world|changed/i);
  const current = await chats.getState();
  assert.equal(current.messages.length, 2);
  assert.equal(current.autoApproveSafeFixes, false);
  assert.equal(f.state.prompts.length, 1);
});

test('Real library selection changes invalidate a turn even after a fast A to B to A round trip', async t => {
  const f = await fixture(t);
  const app = new SeedHostApplication(path.join(f.root, 'app'), await createIdentity(), { groupHandbackCheckMs: 0 });
  f.state.close = () => app.close();
  await app.open();
  const add = name => app.createRustServer({ name, installNow: false, modFramework: 'vanilla', seed: 123 });
  const { serverId: first } = await add('Spruce');
  const { serverId: second } = await add('Cedar');
  await app.selectServer(first);
  const chosen = app.getEngineerSelection();
  assert.equal(chosen.serverId, first); assert.equal(chosen.game, 'rust');
  await app.selectServer(first); assert.deepEqual(app.getEngineerSelection(), chosen);
  await app.selectServer(second); await app.selectServer(first);
  assert.notEqual(app.getEngineerSelection().epoch, chosen.epoch);
});

test('Only complete recent turns are retained in memory; hidden older proposals can no longer be approved', async t => {
  const f = await fixture(t), chats = f.open();
  f.state.tools.push(call('create_backup_snapshot'));
  const { reply } = await chats.sendUserMessage('Old request');
  const proposal = reply.proposals[0];
  for (let i = 0; i < 26; i++) await chats.sendUserMessage('Turn ' + i);
  const state = await chats.getState();
  assert.ok(state.messages.length <= 48);
  assert.equal(state.messages[0].role, 'user');
  assert.equal(state.messages.at(-2).content, 'Turn 25');
  assert.deepEqual(state.pendingProposals, []);
  await assert.rejects(chats.approveProposal(proposal.id), /expired|not found/i);
  assert.equal(f.state.saves, 0);
});

test('A delayed account proof and a cancelled turn cannot restore a departed view', async t => {
  const f = await fixture(t), chats = f.open();
  const prior = await chats.sendUserMessage('My original chat');
  assert.ok(prior.reply);
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  const identity = f.premium.getEngineerAccount;
  f.premium.getEngineerAccount = async () => {
    const old = await identity(); entered.resolve(); await gate.promise; return old;
  };
  const incoming = chats.getState();
  await entered.promise;
  f.login('6'.repeat(64));
  f.premium.getEngineerAccount = identity;
  const current = await chats.getState();
  gate.resolve();
  await assert.rejects(incoming, /changed|account|world/i);
  assert.deepEqual(current.messages, []);
  assert.deepEqual((await chats.getState()).messages, []);
});

test('Changes and resets cannot race an in-flight turn, and renderer views never receive raw approval arguments', async t => {
  const f = await fixture(t), chats = f.open();
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  f.state.tools.push(call('set_minecraft_memory', { memoryMiB: 4096, reason: 'Memory' }));
  f.state.delay = async () => { entered.resolve(); await gate.promise; };
  const pending = chats.sendUserMessage('Change memory');
  await entered.promise;
  try {
    await assert.rejects(chats.setAutoApproveSafeFixes(true), /wait|finish/i);
    await assert.rejects(chats.resetConversation(), /wait|finish/i);
    await assert.rejects(chats.sendUserMessage('Other'), /wait|finish/i);
  } finally { gate.resolve(); }
  const reply = await pending;
  assert.deepEqual(reply.reply.proposals[0].args, {});
  assert.deepEqual((await chats.getState()).pendingProposals[0].args, {});
  assert.equal(f.state.saves, 0);
});
