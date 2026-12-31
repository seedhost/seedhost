// R8 review of the R7 "relocation hold" in CloudHome.open(): the hold must refuse a data folder that was
// restored somewhere else, but must NOT refuse a legitimate layout (folder on another disk reached through a
// junction/symlink, a missing folder under a linked groups directory, relative or differently-cased roots).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CloudHome } from '../dist/src/cloud/cloud-home.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';

const vault = { encrypt: v => Buffer.from(v), decrypt: v => Buffer.from(v).toString() };
const group = 'a'.repeat(64);
const mk = dir => fs.mkdir(dir, { recursive: true });

async function open(t, layout) {
  const base = await fs.mkdtemp(path.join(process.env.TMPDIR, 'r8a2-home-'));
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 5 }));
  const { cloudRoot, recordRoot } = await layout(base);
  await mk(cloudRoot);
  await fs.writeFile(path.join(cloudRoot, 'cloud-groups.json'),
    JSON.stringify({ version: 1, groups: [{ group, label: 'moss-island', owner: 'angel', root: recordRoot, since: 1 }] }));
  const cloud = new CloudHome(cloudRoot, { identity: await createIdentity(), vault, suffix: 'play.seedhost.org', log() {} });
  t.after(() => cloud.close().catch(() => undefined));
  return cloud.open().then(() => 'open', error => error.message);
}

test('control: records under this data folder start', async t => {
  assert.equal(await open(t, async base => {
    const root = path.join(base, 'cloud'); await mk(path.join(root, 'groups', 'u1'));
    return { cloudRoot: root, recordRoot: path.join(root, 'groups', 'u1') };
  }), 'open');
});

test('control: a relative data folder, a differently-cased path and a missing group folder start', async t => {
  assert.equal(await open(t, async base => {
    const root = path.join(base, 'cloud'); await mk(path.join(root, 'groups', 'u1'));
    const rel = path.relative(process.cwd(), root);
    return { cloudRoot: rel, recordRoot: path.join(rel, 'groups', 'u1') };
  }), 'open', 'relative');
  if (process.platform === 'win32') {
    assert.equal(await open(t, async base => {
      const root = path.join(base, 'cloud'); await mk(path.join(root, 'groups', 'u1'));
      return { cloudRoot: root, recordRoot: path.join(root, 'groups', 'u1').toUpperCase() };
    }), 'open', 'case-insensitive volume');
  }
  assert.equal(await open(t, async base => {
    const root = path.join(base, 'cloud'); await mk(path.join(root, 'groups'));
    return { cloudRoot: root, recordRoot: path.join(root, 'groups', 'gone') };
  }), 'open', 'folder already removed');
});

test('negative control: data restored to a different folder is still held', async t => {
  const said = await open(t, async base => {
    const root = path.join(base, 'new'); await mk(path.join(root, 'groups', 'u1'));
    return { cloudRoot: root, recordRoot: path.join(base, 'old', 'groups', 'u1') };
  });
  assert.match(said, /restored to a different folder/);
  assert.match(await open(t, async base => {
    const root = path.join(base, 'cloud'); await mk(path.join(root, 'groups'));
    return { cloudRoot: root, recordRoot: path.join(root, 'groups', '..', '..', 'elsewhere') };
  }), /restored to a different folder/, 'a ..-escape is not inside');
});

test('a group folder moved to another disk and linked back into groups/ still starts', async t => {
  assert.equal(await open(t, async base => {
    const root = path.join(base, 'cloud'), bigDisk = path.join(base, 'bigdisk', 'u1');
    await mk(bigDisk); await mk(path.join(root, 'groups'));
    await fs.symlink(bigDisk, path.join(root, 'groups', 'u1'), 'junction');
    return { cloudRoot: root, recordRoot: path.join(root, 'groups', 'u1') };
  }), 'open');
});

test('a linked groups/ directory with one group folder already removed still starts', async t => {
  assert.equal(await open(t, async base => {
    const root = path.join(base, 'cloud'), disk = path.join(base, 'disk', 'groups');
    await mk(disk); await mk(root);
    await fs.symlink(disk, path.join(root, 'groups'), 'junction');
    return { cloudRoot: root, recordRoot: path.join(root, 'groups', 'gone') };
  }), 'open');
});

test('the data folder reached through an alias still starts (both directions)', async t => {
  assert.equal(await open(t, async base => {
    const real = path.join(base, 'real'), alias = path.join(base, 'alias');
    await mk(path.join(real, 'groups', 'u1')); await fs.symlink(real, alias, 'junction');
    return { cloudRoot: alias, recordRoot: path.join(real, 'groups', 'u1') };
  }), 'open', 'opened by alias, recorded by real path');
  assert.equal(await open(t, async base => {
    const real = path.join(base, 'real'), alias = path.join(base, 'alias');
    await mk(path.join(real, 'groups', 'u1')); await fs.symlink(real, alias, 'junction');
    return { cloudRoot: real, recordRoot: path.join(alias, 'groups', 'u1') };
  }), 'open', 'opened by real path, recorded by alias');
});
