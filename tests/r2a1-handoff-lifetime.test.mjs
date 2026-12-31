import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { forgetWorldHandoff, parseWorldHandoffLink, readWorldHandoff } from '../dist/src/core/world-handoff.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR, 'handoff-lifetime-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const dir = path.join(root, 'world-handoff'), worldDir = path.join(root, 'saves', 'active');
  await mkdir(worldDir, { recursive: true });
  await mkdir(dir);
  await writeFile(path.join(worldDir, 'level.dat'), 'current map');
  const make = async (name, folder = dir) => {
    const token = randomUUID();
    await writeFile(path.join(folder, token + '.json'), JSON.stringify({ format: 1, createdAt: Date.now(), worldDir, worldName: name, gameVersion: '26.4', loader: 'fabric', mods: [] }));
    return token;
  };
  return { root, dir, worldDir, make };
}

test('cleanup ignores files with lookalike IDs and leaves the current world alone', async t => {
  const { dir, worldDir, make } = await fixture(t);
  const waiting = await make('Keep'), dismiss = await make('Cancel');
  const notRequest = 'a'.repeat(36) + '.json', expired = randomUUID() + '.json.tmp';
  for (const name of [notRequest, expired]) {
    await writeFile(path.join(dir, name), 'old');
    await utimes(path.join(dir, name), new Date(0), new Date(0));
  }
  await forgetWorldHandoff(dir, dismiss);
  assert.deepEqual((await readdir(dir)).sort(), [notRequest, waiting + '.json'].sort());
  assert.equal((await readWorldHandoff(dir, waiting)).worldName, 'Keep');
  await assert.rejects(readWorldHandoff(dir, dismiss), /no longer waiting/i);
  assert.equal(await readFile(path.join(worldDir, 'level.dat'), 'utf8'), 'current map');
});

test('startup cleanup and dismissal must not follow a redirected request folder into a save', async t => {
  const { root, make, worldDir } = await fixture(t);
  const linked = path.join(root, 'redirected');
  const token = await make('Not an app request', worldDir), old = await make('Do not sweep', worldDir);
  await utimes(path.join(worldDir, old + '.json'), new Date(0), new Date(0));
  await symlink(worldDir, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const before = (await readdir(worldDir)).sort();
  await forgetWorldHandoff(linked, null);
  await forgetWorldHandoff(linked, token);
  assert.deepEqual((await readdir(worldDir)).sort(), before);
  await assert.rejects(readWorldHandoff(linked, token), /no longer waiting|folder/i);
});

for (const operation of ['readFile', 'rm']) {
  for (const replace of [false, true]) {
    test(`a transient ${operation} lock ${replace ? 'cannot redirect a retry to a replaced request' : 'does not lose or replay a request'}`, async t => {
      const { dir, make } = await fixture(t);
      const token = await make('Original'), file = path.join(dir, token + '.json');
      const other = await make('Different'), otherFile = path.join(dir, other + '.json');
      let denied = 0;
      const perform = fs[operation];
      fs[operation] = async (target, ...args) => {
        if (target === file && !denied) {
          denied++;
          if (replace) await fs.rename(otherFile, file);
          throw Object.assign(new Error('scanner busy'), { code: 'EBUSY' });
        }
        return perform(target, ...args);
      };
      syncBuiltinESMExports();
      try {
        if (operation === 'rm') await forgetWorldHandoff(dir, token);
        else if (replace) await assert.rejects(readWorldHandoff(dir, token), /no longer waiting|changed/i);
        else assert.equal((await readWorldHandoff(dir, token)).worldName, 'Original');
      } finally { fs[operation] = perform; syncBuiltinESMExports(); }
      assert.equal(denied, 1);
      if (replace) assert.equal((await readWorldHandoff(dir, token)).worldName, 'Different');
      else {
        assert.equal((await readWorldHandoff(dir, other)).worldName, 'Different');
        if (operation === 'rm') await assert.rejects(readWorldHandoff(dir, token), /no longer waiting/i);
      }
    });
  }
}

test('an ambiguous link cannot silently pick the first of two different worlds', () => {
  const a = randomUUID(), b = randomUUID();
  const link = `seedhost://import-world/?id=${a}`;
  assert.equal(parseWorldHandoffLink(link), a);
  assert.equal(parseWorldHandoffLink(`${link}&path=ignored`), a);
  assert.equal(parseWorldHandoffLink(`${link}&id=${b}`), null);
  assert.equal(parseWorldHandoffLink(`${link}&%69d=${b}`), null);
});
