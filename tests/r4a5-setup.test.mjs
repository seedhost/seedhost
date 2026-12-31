import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { ServerSetupClient } from '../dist/src/core/server-setup.js';

const hash = (data, algorithm = 'sha1') => createHash(algorithm).update(data).digest('hex');
const game = '1.21.1', loader = '0.19.5', body = 'verified fixture bytes';

// No game, installer, Java process or consent. Serve only the fixture bytes over ephemeral loopback.
async function setup(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'setup-handoff-'));
  const stage = path.join(root, 'stage'), other = path.join(root, 'other');
  await fs.mkdir(stage);
  await fs.mkdir(other);
  const input = { name: 'Test', loader: 'fabric', gameVersion: game, javaExecutable: path.join(root, 'fake-java'), memoryMiB: 4096, eulaAccepted: false };
  const hooks = { version: '21.0.1', bits: '64-Bit' }, requests = [];
  const original = child.execFile;
  child.execFile = (file, args, opts, callback) => {
    assert.equal(file, input.javaExecutable);
    assert.deepEqual(args, ['-version']);
    callback(null, '', `openjdk version "${hooks.version}"\nOpenJDK ${hooks.bits} Server VM (build test)`);
  };
  syncBuiltinESMExports();
  const server = createServer(async (req, res) => {
    const url = req.url;
    requests.push(url);
    try {
      await hooks.before?.(url);
      const metadata = JSON.stringify({ id: game, javaVersion: { majorVersion: 21 }, downloads: { server: { size: body.length, sha1: hash(body), url: origin + '/server.jar' } } });
      if (url === '/mc/game/version_manifest_v2.json') return res.end(JSON.stringify({ latest: { release: game }, versions: [{ id: game, type: 'release', sha1: hash(metadata), url: origin + '/version' }] }));
      if (url === '/version') return res.end(metadata);
      if (url === `/v2/versions/loader/${game}`) return res.end(JSON.stringify([{ loader: { version: loader, stable: true }, launcherMeta: { version: 2, min_java_version: 8 } }]));
      if (url === `/v3/versions/loader/${game}`) return res.end(JSON.stringify([{ loader: { version: '0.28.0' } }]));
      if (url.startsWith('/v3/') && url.endsWith('/server/json')) return res.end(JSON.stringify({ id: `quilt-loader-0.28.0-${game}`, inheritsFrom: game,
        mainClass: 'org.quiltmc.loader.impl.launch.knot.KnotServer', launcherMainClass: 'org.quiltmc.loader.impl.launch.server.QuiltServerLauncher',
        libraries: ['org.quiltmc:quilt-loader:0.28.0', 'org.example:helper:1'].map(name => ({ name, url: origin + '/' })) }));
      if (url.endsWith('.jar.sha256')) return res.end(hash(body, 'sha256'));
      if (url.endsWith('/server/json')) return res.end(JSON.stringify({ id: `fabric-loader-${loader}-${game}`, inheritsFrom: game, mainClass: 'net.fabricmc.loader.impl.launch.knot.KnotServer',
        libraries: [`net.fabricmc:intermediary:${game}`, `net.fabricmc:fabric-loader:${loader}`].map(name => ({ name, url: origin + '/', size: body.length, sha256: hash(body, 'sha256') })) }));
      if (url.endsWith('.jar')) return res.end(hooks.bad ? 'broken' : body);
      res.writeHead(404).end();
    } catch (error) { hooks.error = error; res.writeHead(400).end(); }
  });
  t.after(async () => {
    child.execFile = original;
    syncBuiltinESMExports();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    assert.ifError(hooks.error);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const client = new ServerSetupClient({ testOnly: { origin } });
  const source = async () => path.join(stage, (await fs.readdir(stage))[0]);
  return { stage, other, source, input, requests, hooks, client, create: () => client.prepare(stage, input),
    update: () => client.prepareFabricLoader(stage, { gameVersion: game, javaMajor: 21, choose: () => loader }) };
}

test('Fabric update keeps a replacement even if Windows rounds its file number to the same Number', async t => {
  const f = await setup(t);
  const before = 2n ** 55n, after = before + 1n;
  assert.equal(Number(before),Number(after));
  let replaced=false,victim;
  const stat = fs.lstat;
  fs.lstat = async (file, options) => {
    const info = await stat(file, options);
    if (path.dirname(file)===f.stage && path.basename(file).startsWith('fabric-loader-')) {
      const id = replaced ? after : before;
      info.ino = options?.bigint ? id : Number(id);
    }
    return info;
  };
  syncBuiltinESMExports();
  t.after(()=>{ fs.lstat=stat; syncBuiltinESMExports(); });
  f.hooks.before = async url => {
    if (!url.endsWith('.jar') || victim) return;
    const dir=await f.source();
    await fs.rename(dir,path.join(f.other,'old'));
    victim=path.join(dir,'libraries','lib-0.jar');
    await fs.mkdir(path.dirname(victim),{recursive:true});
    await fs.writeFile(victim,'a different world');
    replaced=true;
  };
  await assert.rejects(f.update(),/changed|staging/);
  assert.ok(replaced);
  assert.equal(await fs.readFile(victim,'utf8'),'a different world');
});

for (const mode of ['create', 'update']) {
  test(`Fabric ${mode}: failed cleanup never removes a replacement source or its matching files`, async t => {
    const f = await setup(t);
    let victim;
    f.hooks.before = async url => {
      if (!url.endsWith('.jar') || victim) return;
      const source = await f.source();
      await fs.rename(source, path.join(f.other, 'moved'));
      victim = path.join(source, mode === 'create' ? 'server.jar' : 'libraries/lib-0.jar');
      await fs.mkdir(path.dirname(victim), { recursive: true });
      await fs.writeFile(victim, 'other world');
    };
    await assert.rejects(f[mode](), /changed|staging/);
    assert.equal(await fs.readFile(victim, 'utf8'), 'other world');
  });

  test(`Fabric ${mode}: swapping just libraries during a download cannot reach a sibling world`, async t => {
    const f = await setup(t);
    await fs.writeFile(path.join(f.other, 'lib-0.jar'), 'other world');
    let redirected = false;
    f.hooks.before = async url => {
      if (!url.includes('/intermediary/') || redirected) return;
      const libraries = path.join(await f.source(), 'libraries');
      await fs.rename(libraries, libraries + '.old');
      await fs.symlink(f.other, libraries, 'junction');
      redirected = true;
    };
    const error = await f[mode]().then(() => null, e => e);
    assert.ok(redirected);
    assert.equal(await fs.readFile(path.join(f.other, 'lib-0.jar'), 'utf8'), 'other world');
    assert.deepEqual(await fs.readdir(f.other), ['lib-0.jar']);
    assert.match(error.message, /changed|junction|link|libraries/i);
  });
}

test('a 32-bit selected VM cannot create a server with a 4 GiB heap', async t => {
  const f = await setup(t);
  f.hooks.bits = '32-Bit';
  await assert.rejects(f.create(), /64.bit/i);
  assert.ok(!f.requests.includes('/server.jar'));
  assert.deepEqual(await fs.readdir(f.stage), []);
});

test('old Java and corrupt downloads fail before publication; a fresh 64-bit retry succeeds', async t => {
  const f = await setup(t);
  f.hooks.version = '17.0.11';
  await assert.rejects(f.create(), /requires Java 21/);
  f.hooks.version = '21.0.1';
  f.hooks.bad = true;
  await assert.rejects(f.create(), /integrity|size/);
  assert.deepEqual(await fs.readdir(f.stage), []);
  f.hooks.bad = false;
  const result = await f.create();
  await result.assertSource();
  assert.equal(await fs.readFile(path.join(result.sourceDir, 'libraries/lib-1.jar'), 'utf8'), body);
  assert.equal(result.profile.args.at(-2), 'fabric-server-launch.jar');
  assert.ok(!(await fs.readdir(result.sourceDir)).includes('eula.txt'));
});

for (const file of ['server.jar', 'libraries/lib-0.jar', 'fabric-server-launch.jar']) {
  test(`a replacement ${file} between preparation and adoption invalidates the selected source`, async t => {
    const f = await setup(t);
    const prepared = await f.create();
    await fs.writeFile(path.join(prepared.sourceDir, 'server.properties'), 'level-name=original');
    await prepared.assertSource();
    const selected = path.join(prepared.sourceDir, file);
    await fs.rename(selected, selected + '.old');
    await fs.writeFile(selected, 'not the selected server');
    await assert.rejects(prepared.assertSource(), /changed|missing/i);
    assert.equal(await fs.readFile(selected, 'utf8'), 'not the selected server');
  });
}

for (const mode of ['create', 'update']) {
  test(`Fabric ${mode}: removing an earlier library before the last download prevents a false success`, async t => {
    const f = await setup(t);
    f.hooks.before = async url => {
      if (url.includes('/fabric-loader/')) await fs.rm(path.join(await f.source(), 'libraries/lib-0.jar'));
    };
    await assert.rejects(f[mode](), /missing|changed|incomplete/i);
    assert.deepEqual(await fs.readdir(f.stage), []);
    f.hooks.before = null;
    const retry = await f[mode]();
    assert.equal(await fs.readFile(path.join(retry.sourceDir, 'libraries/lib-0.jar'), 'utf8'), body);
  });
}

for (const type of ['forge', 'neoforge']) {
  for (const mode of ['empty', 'replaced', 'changed choice']) {
    test(`${type} setup refuses ${mode === 'empty' ? 'empty launch arguments' : mode === 'replaced' ? 'cleanup inside a replacement source' : 'a changed choice during setup'}`, async t => {
      const f = await setup(t);
      f.input.loader = type;
      const options = { loaderVersion: type === 'forge' ? '52.1.3' : '21.1.80-beta' };
      const requested = (type === 'forge' ? game + '-' : '') + options.loaderVersion;
      let actual, victim;
      f.client.bytes = async url => {
        if (url.endsWith('promotions_slim.json')) return Buffer.from(JSON.stringify({ promos: { [game + '-recommended']: '52.0.10' } }));
        if (url.endsWith('/neoforge')) return Buffer.from(JSON.stringify({ versions: ['21.1.70', '21.1.80-beta'] }));
        if (url.endsWith('.sha1')) return Buffer.from(hash(body));
        if (url.endsWith('.sha256')) return Buffer.from(hash(body, 'sha256'));
        if (url.endsWith('.jar')) return Buffer.from(body);
        throw Error('Unexpected fixture request');
      };
      const metadata = JSON.stringify({ id: game, javaVersion: { majorVersion: 21 } });
      const installerBytes = f.client.bytes;
      f.client.releases = async () => ({ versions: [{ id: game, url: 'version', sha1: hash(metadata) }] });
      f.client.bytes = async url => url === 'version' ? Buffer.from(metadata) : installerBytes(url);
      f.client.runInstaller = async (_java, jar, cwd) => {
        actual = path.basename(jar).slice(type.length + 1, -'-installer.jar'.length);
        if (mode === 'replaced') {
          await fs.rename(cwd, path.join(f.other, 'old'));
          await fs.mkdir(cwd);
          victim = jar;
          await fs.writeFile(jar, 'unrelated');
          await fs.writeFile(jar + '.log', 'keep');
          throw Error('interrupted');
        }
        const args = path.join(cwd, 'libraries/net', type === 'forge' ? 'minecraftforge/forge' : 'neoforged/neoforge', actual, process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt');
        await fs.mkdir(path.dirname(args), { recursive: true });
        await fs.writeFile(args, mode === 'empty' ? '' : 'synthetic args');
      };
      const pending = f.client.prepare(f.stage, f.input, options);
      if (mode === 'changed choice') {
        options.loaderVersion = null;
        const ready = await pending;
        assert.equal(actual, requested);
        assert.ok(ready.profile.args.some(arg => arg.includes(requested)));
      } else if (mode === 'empty') {
        await assert.rejects(pending, /arguments|launcher|incomplete|missing/i);
        assert.deepEqual(await fs.readdir(f.stage), []);
      } else {
        await assert.rejects(pending, /interrupted|changed/);
        assert.equal(await fs.readFile(victim, 'utf8'), 'unrelated');
        assert.equal(await fs.readFile(victim + '.log', 'utf8'), 'keep');
      }
    });
  }
}

for (const change of ['missing library', 'redirected library folder', 'changed after preparation', 'control']) {
  test(`Quilt modpack ${change}: keep the same adoption checks as Fabric`, async t => {
    const f = await setup(t);
    f.input.loader = 'quilt';
    const library = 'libraries/org/quiltmc/quilt-loader/0.28.0/quilt-loader-0.28.0.jar';
    let touched = false;
    f.hooks.before = async url => {
      if (url.endsWith('/helper-1.jar') && change === 'missing library') {
        await fs.rm(path.join(await f.source(), library));
        touched = true;
      }
      if (url.endsWith('/quilt-loader-0.28.0.jar') && change === 'redirected library folder') {
        const parent = path.dirname(path.join(await f.source(), library));
        await fs.rename(parent, parent + '.original');
        await fs.symlink(f.other, parent, 'junction');
        touched = true;
      }
    };
    if (change === 'missing library' || change === 'redirected library folder') {
      const result = await f.create().then(() => null, error => error);
      assert.equal(touched, true);
      assert.deepEqual(await fs.readdir(f.other), []);
      assert.match(result?.message ?? '', /changed|missing|junction|link/i);
      assert.deepEqual(await fs.readdir(f.stage), []);
    } else {
      const prepared = await f.create();
      assert.equal(prepared.profile.args.at(-2), 'quilt-server-launch.jar');
      await prepared.assertSource();
      if (change === 'changed after preparation') {
        await fs.writeFile(path.join(prepared.sourceDir, library), 'replaced');
        await assert.rejects(prepared.assertSource(), /changed/);
      }
    }
  });
}
