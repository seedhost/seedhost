import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EngineerHistory } from '../dist/src/core/engineer-history.js';

const owner = 'a'.repeat(64), serverId = 'b'.repeat(32);
const scope = { owner, serverId, game: 'minecraft' };
const vault = {
  encrypt: text => Buffer.from(text).reverse(),
  decrypt: data => Buffer.from(data).reverse().toString(),
};
const message = (role, content, patch = {}) => ({ role, content, id: randomUUID(), timestamp: Date.now(), ...patch });
const pair = text => [message('user', text), message('assistant', 'Check memory first.')];
const action = (status, patch = {}) => ({ id: randomUUID(), serverId, serverName: 'Pines', tool: 'edit_server_property',
  title: 'Change difficulty', summary: 'difficulty=easy', reason: 'Easier for beginners', risk: 'safe', requiresStoppedServer: true,
  diffPreview: '- difficulty=normal\n+ difficulty=easy', status, createdAt: Date.now(), args: { key: 'difficulty', value: 'easy' },
  resultMessage: 'Saved.', ...patch });
async function profile(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'engineer-history-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const dir = path.join(root, 'engineer-history');
  const files = async () => (await fs.readdir(dir)).map(file => path.join(dir, file));
  const open = (patch = {}, keys = vault) => new EngineerHistory(root, keys, { ...scope, ...patch });
  return { root, dir, files, open };
}

test('A reopened transcript is protected, scrubbed and display-only; pending proposals expire, completed audits survive', async t => {
  const f = await profile(t), history = f.open();
  const marker = randomUUID();
  assert.deepEqual(await history.read(), []);
  const proposal = action('applied', { args: { raw: marker }, backupId: 'c'.repeat(64), undoLabel: 'Restore',
    resultMessage: `Saved in C:\\Users\\${marker}\\seedhost`, reason: `password: ${marker}` });
  await history.replace([message('user', `Help my world. token=${marker}`),
    message('assistant', `Check rcon.password ${marker}`, { model: marker,
      toolTrace: [{ tool: 'read_latest_logs', ok: true, summary: 'Read logs', raw: marker }],
      proposals: [proposal, action('pending'), action('undone'), action('rejected'), action('failed'),
        action('applied', { tool: 'edit_rust_plugin_config', diffPreview: `{"privateField":"${marker}"}` })] })]);
  const [file] = await f.files();
  assert.match(path.basename(file), /^[a-f0-9]{64}\.enc$/);
  const body = await fs.readFile(file);
  for (const word of [serverId, marker, 'Help my world', 'difficulty', 'Pines']) assert.equal(body.includes(word), false);
  if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const saved = await f.open().read();
  assert.equal(saved.length, 2);
  assert.ok(saved[0].content.includes('Help my world'));
  assert.ok(!JSON.stringify(saved).includes(marker));
  assert.ok(!JSON.stringify(saved).includes('undoLabel'));
  const actions = saved[1].proposals;
  assert.deepEqual(actions.map(p => p.status), ['applied', 'expired', 'undone', 'rejected', 'failed', 'applied']);
  assert.equal(actions[0].id, proposal.id);
  assert.equal(actions[0].backupId, proposal.backupId);
  assert.match(actions[0].diffPreview, /difficulty=easy/);
  for (const a of actions) { assert.equal(a.archived, true); assert.deepEqual(a.args, {}); }
  assert.deepEqual(await f.open({ owner: 'd'.repeat(64) }).read(), []);
  assert.deepEqual(await f.open({ serverId: 'c'.repeat(32) }).read(), []);
  assert.deepEqual(await f.open({ game: 'rust' }).read(), []);
});

test('History evicts only whole oldest turns to stay inside the on-disk and message bounds', async t => {
  const f = await profile(t), h = f.open();
  await h.read();
  const turns = Array.from({ length: 150 }, (_, i) => pair('#' + i + ' ' + '🌲'.repeat(2200)));
  await h.replace(turns.flat());
  const saved = await f.open().read();
  assert.ok(saved.length > 2 && saved.length <= 48 && saved.length % 2 === 0);
  for (let i = 0; i < saved.length; i += 2) {
    assert.equal(saved[i].role, 'user');
    assert.equal(saved[i + 1].role, 'assistant');
    assert.equal(saved[i].content.startsWith(`#${150 - saved.length / 2 + i / 2} `), true);
    assert.doesNotMatch(saved[i].content, /[\ud800-\udfff]$/u);
  }
  const [file] = await f.files();
  assert.ok((await fs.stat(file)).size <= 256 * 1024);
  await h.replace([...saved, ...pair('last turn')]);
  assert.equal((await f.open().read()).at(-2).content, 'last turn');
  assert.equal((await f.files()).length, 1);
});

for (const fault of ['truncated', 'altered', 'copied from another world', 'oversize', 'vault unavailable', 'hard link']) {
  test(`Untrusted history is never shown or silently replaced: ${fault}`, async t => {
    const f = await profile(t), h = f.open();
    await h.read(); await h.replace(pair('protected question'));
    const [file] = await f.files();
    const bytes = await fs.readFile(file);
    let target = f.open();
    if (fault === 'truncated') await fs.truncate(file, 12);
    if (fault === 'altered') { bytes[bytes.length - 1] ^= 1; await fs.writeFile(file, bytes); }
    if (fault === 'oversize') await fs.truncate(file, 1024 * 1024);
    if (fault === 'hard link') await fs.link(file, path.join(f.root, 'other'));
    if (fault === 'copied from another world') {
      const b = f.open({ serverId: 'f'.repeat(32) }); await b.read(); await b.replace(pair('other question'));
      await fs.copyFile((await f.files()).find(name => name !== file), file);
    }
    if (fault === 'vault unavailable') target = f.open({}, { ...vault, decrypt() { throw new Error('fixture vault offline'); } });
    const current = await fs.readFile(file);
    await assert.rejects(target.read(), /history|conversation/i);
    await assert.rejects(target.replace(pair('new request')), /history|conversation/i);
    await assert.rejects(target.clear(), /history|conversation/i);
    assert.deepEqual(await fs.readFile(file), current);
  });
}

test('A stale writer, a failed vault or a last-instant owner change cannot replace or clear another revision', async t => {
  const f = await profile(t), first = f.open(), second = f.open();
  await first.read(); await second.read();
  await first.replace(pair('saved question'));
  await assert.rejects(second.replace(pair('stale')), /changed|history/i);
  await assert.rejects(second.clear(), /changed|history/i);
  const broken = f.open({}, { ...vault, encrypt() { throw new Error('fixture unavailable'); } });
  await broken.read(); await assert.rejects(broken.replace(pair('never save in plain text')));
  let checked = false;
  await assert.rejects(first.replace(pair('wrong world'), async () => {
    if ((await f.files()).some(file => file.endsWith('.tmp'))) { checked = true; throw new Error('World changed'); }
  }));
  assert.equal(checked, true);
  assert.equal((await f.files()).length, 1);
  assert.equal((await f.open().read())[0].content, 'saved question');
  await first.clear();
  assert.deepEqual(await f.open().read(), []);
  assert.equal((await f.files()).length, 0);
});

test('A history linked outside the profile is never read, created, pruned or cleared', async t => {
  const f = await profile(t);
  const external = path.join(f.root, 'outside'); await fs.mkdir(external);
  await fs.symlink(external, f.dir, process.platform === 'win32' ? 'junction' : 'dir');
  const history = f.open();
  await assert.rejects(history.read());
  await assert.rejects(history.replace(pair('private question')));
  await assert.rejects(history.clear());
  assert.deepEqual(await fs.readdir(external), []);
});

test('Reaching the profile limit refuses new files, never evicts another user’s history and allows existing updates', async t => {
  const f = await profile(t), existing = f.open();
  await existing.read(); await existing.replace(pair('original'));
  for (let n = 0; n < 127; ++n) await fs.writeFile(path.join(f.dir, n.toString(16).padStart(64, '0') + '.enc'), 'fixture');
  const other = f.open({ owner: 'e'.repeat(64) });
  await other.read();
  await assert.rejects(other.replace(pair('not written')), /limit|full|space/i);
  await existing.replace(pair('updated'));
  assert.equal((await f.open().read())[0].content, 'updated');
  assert.equal((await f.files()).length, 128);
});

test('Never write an unreadable vault envelope or retire a good copy to make room for an incomplete turn', async t => {
  const f = await profile(t), h = f.open();
  await h.read(); await h.replace(pair('previous'));
  const faulty = f.open({}, { ...vault, encrypt: () => Buffer.alloc(6) });
  await faulty.read();
  await assert.rejects(faulty.replace(pair('not recoverable')));
  await assert.rejects(h.replace([message('user', 'a question without a reply')]));
  assert.equal((await f.open().read())[0].content, 'previous');
});
