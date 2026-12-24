// Every start of an old server carries Mojang's Log4Shell fix, and Paper-style servers are told there is no terminal
// (Paper 1.18–1.20.4 hung forever on Stop without it). Fixture jars only: never a real JVM or Minecraft.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { javaProbeFixture } from './java-probe-fixture.mjs';
import { LOG_CONFIG_FILE, withLaunchGuards } from '../dist/src/core/launch-guards.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { loadManifest } from '../dist/src/core/snapshots.js';
import { writeZip } from '../dist/src/core/zip.js';

const temp = async t => { const dir = await mkdtemp(path.join(process.env.TMPDIR, 'launch-guards-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };
const CORE = 'org/apache/logging/log4j/core/';
const jars = {
  beta: { [CORE + 'LoggerContext.class']: 'x', [CORE + 'helpers/Loader.class']: 'x' },
  old: { [CORE + 'LoggerContext.class']: 'x', [CORE + 'util/Loader.class']: 'x' },
  v1165: { [CORE + 'LoggerContext.class']: 'x', 'version.json': '{"id":"1.16.5"}' },
  v1171: { [CORE + 'LoggerContext.class']: 'x', 'version.json': '{"id":"1.17.1"}' },
  v118: { 'META-INF/libraries.list': 'aa\torg.apache.logging.log4j:log4j-core:2.14.1\tx.jar\n' },
  v1181: { 'META-INF/libraries.list': 'aa\torg.apache.logging.log4j:log4j-core:2.16.0\tx.jar\n' },
  none: { 'a.txt': 'x' },
};
const jar = (dir, name, entries) => writeZip(path.join(dir, name), Object.entries(entries).map(([entry, text]) => ({ name: entry, data: Buffer.from(text) })));
const plan = name => ['-Xmx1024M', '-jar', name, 'nogui'];
const CONFIG = `-Dlog4j.configurationFile=${LOG_CONFIG_FILE}`, FLAG = '-Dlog4j2.formatMsgNoLookups=true', TERMINAL = '-Dterminal.jline=false';

test('old Mojang server jars start with the published Log4Shell fix for the Log4j they carry', async t => {
  for (const [key, guard, text] of [['beta', CONFIG, /RegexFilter regex="\.\*\\\$\\\{\[\^}\]\*\\\}\.\*"/], ['old', CONFIG, /%msg\{nolookups\}/], ['v1165', CONFIG, /%msg\{nolookups\}/], ['v1171', FLAG], ['v118', FLAG], ['v1181', null], ['none', null]]) {
    const dir = await temp(t); await jar(dir, 'server.jar', jars[key]);
    assert.deepEqual(await withLaunchGuards(dir, plan('server.jar')), [TERMINAL, ...(guard ? [guard] : []), ...plan('server.jar')], key);
    assert.deepEqual((await readdir(dir)).sort(), guard === CONFIG ? [LOG_CONFIG_FILE, 'server.jar'] : ['server.jar'], key);
    if (text) assert.match(await readFile(path.join(dir, LOG_CONFIG_FILE), 'utf8'), text, key);
  }
});

test('every server is told there is no terminal, whatever its jar is called; own choices are left alone', async t => {
  const dir = await temp(t);
  // An imported Paper server is often just server.jar: it hung on Stop when only its name was checked.
  for (const name of ['server.jar', 'my server.jar', 'fabric-server-launch.jar', 'paper-server.jar', 'paper-1.20.4-499.jar', 'forge-1.16.5-36.2.34.jar']) assert.deepEqual(await withLaunchGuards(dir, plan(name)), [TERMINAL, ...plan(name)]);
  const args = ['-Xmx1024M', '@libraries/net/neoforged/neoforge/21.1.268/win_args.txt', 'nogui'];
  assert.deepEqual(await withLaunchGuards(dir, args), [TERMINAL, ...args]);
  const own = ['-Dterminal.jline=true', ...plan('paper-server.jar')]; assert.deepEqual(await withLaunchGuards(dir, own), own);
  const set = ['-Dlog4j.configurationFile=mine.xml', '-jar', 'server.jar', 'nogui']; assert.deepEqual(await withLaunchGuards(dir, set), [TERMINAL, ...set]);
});

const POM = 'META-INF/maven/org.apache.logging.log4j/log4j-core/pom.properties';
const guardsOf = async (dir, args) => (await withLaunchGuards(dir, args)).filter(arg => arg === CONFIG || arg === FLAG);
test('old Paper-style jars are judged by the server they unpack, or by their Minecraft version before the first start', async t => {
  for (const [version, guard] of [['1.8.8', CONFIG], ['1.12.2', CONFIG], ['1.16.4', CONFIG], ['1.17.1', FLAG]]) {
    const dir = await temp(t); await jar(dir, 'anything.jar', { 'patch.properties': `patch=paperMC.patch\nversion=${version}\n` });
    assert.deepEqual(await guardsOf(dir, plan('anything.jar')), [guard], version);
    await mkdir(path.join(dir, 'cache'));
    await jar(path.join(dir, 'cache'), `patched_${version}.jar`, { [CORE + 'LoggerContext.class']: 'x', [POM]: 'version=2.17.1\n' });
    assert.deepEqual(await guardsOf(dir, plan('anything.jar')), [], `${version}, a build that already carries the fix`);
    await jar(path.join(dir, 'cache'), `patched_${version}.jar`, { [CORE + 'LoggerContext.class']: 'x', [POM]: 'version=2.8.1\n' });
    assert.deepEqual(await guardsOf(dir, plan('anything.jar')), [CONFIG], `${version}, a vulnerable build`);
  }
  const older = await temp(t); await jar(older, 'paper-server.jar', { 'patch.json': '{"patch":"paperMC.patch","version":"1.12.2"}' });
  assert.deepEqual(await guardsOf(older, plan('paper-server.jar')), [CONFIG]);
  const bundler = await temp(t); await jar(bundler, 'paper-server.jar', { 'META-INF/libraries.list': 'aa\torg.apache.logging.log4j:log4j-core:2.14.1\tx.jar\n' });
  assert.deepEqual(await guardsOf(bundler, plan('paper-server.jar')), [FLAG], 'Paper 1.18');
  const spigot = await temp(t); await jar(spigot, 'spigot.jar', { [CORE + 'LoggerContext.class']: 'x', [POM]: 'version=2.8.1\n' });
  assert.deepEqual(await guardsOf(spigot, plan('spigot.jar')), [CONFIG], 'Spigot');
});

test('Forge and Fabric are judged by the Log4j their server really loads', async t => {
  // A manifest wraps long lines at 72 bytes, in the middle of names.
  const manifest = version => `Manifest-Version: 1.0\r\nClass-Path: libraries/a.jar libraries/org/apache/logging/log4j/log4j-c\r\n ore/${version}/log4j-core-${version}.jar\r\n`;
  for (const [version, guard] of [['2.8.1', CONFIG], ['2.11.2', FLAG], ['2.15.0', null]]) {
    const dir = await temp(t); await jar(dir, 'forge-1.16.4-35.1.4.jar', { 'META-INF/MANIFEST.MF': manifest(version) });
    assert.deepEqual(await guardsOf(dir, plan('forge-1.16.4-35.1.4.jar')), guard ? [guard] : [], version);
  }
  const beside = await temp(t); await jar(beside, 'forge-1.12-14.21.1.2387-universal.jar', { 'version.json': '{"id":"1.12-forge"}' }); await jar(beside, 'minecraft_server.1.12.jar', jars.old);
  assert.deepEqual(await guardsOf(beside, plan('forge-1.12-14.21.1.2387-universal.jar')), [CONFIG], 'uses the Mojang jar beside it');
  const modern = await temp(t), folder = path.join(modern, 'libraries/net/minecraftforge/forge/1.17.1-37.0.90'); await mkdir(folder, { recursive: true });
  const args = ['-Xmx1G', '@libraries/net/minecraftforge/forge/1.17.1-37.0.90/win_args.txt', 'nogui'];
  await writeFile(path.join(folder, 'win_args.txt'), '-p libraries/org/apache/logging/log4j/log4j-core/2.14.1/log4j-core-2.14.1.jar');
  assert.deepEqual(await guardsOf(modern, args), [FLAG]);
  await writeFile(path.join(folder, 'win_args.txt'), '-p libraries/org/apache/logging/log4j/log4j-core/2.17.1/log4j-core-2.17.1.jar');
  assert.deepEqual(await guardsOf(modern, args), []);
  const fabric = await temp(t); await jar(fabric, 'fabric-server-launch.jar', { 'a.txt': 'x' }); await jar(fabric, 'vanilla.jar', jars.v1165);
  await writeFile(path.join(fabric, 'fabric-server-launcher.properties'), 'serverJar=vanilla.jar\n');
  assert.deepEqual(await guardsOf(fabric, plan('fabric-server-launch.jar')), [CONFIG]);
});

test('servers that print only through the TerminalConsole queue (Spigot, old Paper) still have a console', async t => {
  for (const [version, log4j] of [['1.8.8', '2.0-beta9'], ['1.12.2', '2.8.1']]) {
    const dir = await temp(t); await jar(dir, 'spigot.jar', { [CORE + 'LoggerContext.class']: 'x', [POM]: `version=${log4j}\n` });
    await withLaunchGuards(dir, plan('spigot.jar'));
    const config = await readFile(path.join(dir, 'seedhost-log4j2.xml'), 'utf8');
    assert.match(config, /packages="com\.mojang\.util"/, version); assert.match(config, /<Queue name="TerminalConsole">/); assert.match(config, /<AppenderRef ref="TerminalConsole"/);
    assert.equal(config.match(/%msg(?!\{nolookups\})/g)?.length ?? 0, version === '1.8.8' ? 3 : 0, 'the queue is protected like the rest');
  }
});

test('a damaged mod file cannot stall the mod check', async () => {
  const { parseModJson } = await import('../dist/src/core/fabric-loader.js');
  const started = performance.now();
  assert.throws(() => parseModJson('{"a":"\t","' + '\\"'.repeat(250_000)));
  assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`);
  assert.deepEqual(parseModJson('{"a":"x\ty\\"z\n","b":\t1}'), { a: 'x\ty"z\n', b: 1 });
});

test('Start uses the guards without changing the saved launch settings or putting its file in backups', async t => {
  const dir = await temp(t), source = path.join(dir, 'source'), java = await javaProbeFixture(dir);
  await mkdir(source);
  await jar(source, 'server.jar', jars.v1165);
  await writeFile(path.join(source, 'eula.txt'), 'eula=true\n'); await writeFile(path.join(source, 'server.properties'), 'server-port=0\n');
  const app = new SeedHostApplication(path.join(dir, 'app'), await createIdentity()); await app.open();
  try {
    await app.importExisting(source, true);
    await app.saveProfile({ executable: java, args: plan('server.jar'), startTimeoutSeconds: 20, stopTimeoutSeconds: 20 });
    await app.startServer(true);
    let server = (await app.getState()).server;
    const argv = (await readFile(path.join(server.serverDir, 'fixture-argv.txt'), 'utf8')).split(/\r?\n/).filter(Boolean);
    assert.ok(argv.includes(CONFIG), argv.join(' '));
    await app.stopServer();
    server = (await app.getState()).server;
    assert.deepEqual(server.profile.args, plan('server.jar'));
    assert.equal((await loadManifest(server.storeDir, server.snapshotId)).files.some(file => file.path === LOG_CONFIG_FILE), false);
  } finally { await app.close(); }
});
