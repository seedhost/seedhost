// One disposable Fabric world on loopback Modrinth/Minecraft metadata, for tests that install, update and switch mods.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { SeedHostApplication } from '../dist/src/core/application.js';
import { ServerSetupClient } from '../dist/src/core/server-setup.js';
import { fabricServerDir, fakeModrinth, jarBytes, loaderJar, modJar } from './fabric-fixtures.mjs';
import { javaProbeFixture } from './java-probe-fixture.mjs';
export { fakeModrinth, modJar, fabricServerDir, jarBytes, SeedHostApplication, createIdentity, ServerSetupClient, javaProbeFixture };
export const hash = (b, a = 'sha1') => createHash(a).update(b).digest('hex');
export const scratch = process.env.TMPDIR;

export async function tmp(t, n) { const r = await mkdtemp(path.join(scratch, n + '-')); t.after(() => rm(r, { recursive: true, force: true }).catch(() => {})); return r; }
/** Every official metadata endpoint the version list and a Fabric switch read, on one loopback origin. */
export async function fakeOfficial(t, root) {
  const jar = await jarBytes(root, { 'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\n' });
  const asm = await jarBytes(root, { 'org/objectweb/asm/Opcodes.class': 'asm' });
  const loader = await loaderJar(root, '0.20.1');
  let origin;
  const requests = [];
  const ids = [['26.4.1-rc-1', 'snapshot'], ['26.4', 'release'], ['26.4-pre-1', 'snapshot'], ['26.3', 'release'], ['1.21.11', 'release'], ['1.21.10', 'release'], ['1.21', 'release'], ['1.20.1', 'release'], ['25w14craftmine', 'snapshot']];
  const meta = id => JSON.stringify({ id, javaVersion: { majorVersion: 21 }, downloads: { server: { url: origin + '/server.jar', sha1: hash(jar), size: jar.length } } });
  const server = createServer((req, res) => {
    requests.push(req.url);
    const send = body => res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    if (req.url === '/mc/game/version_manifest_v2.json') return send({ latest: { release: '26.4', snapshot: '26.4.1-rc-1' }, versions: ids.map(([id, type]) => ({ id, type, url: origin + '/version/' + id, sha1: hash(meta(id)) })) });
    const version = /^\/version\/(.+)$/.exec(req.url);
    if (version) return send(meta(version[1]));
    if (req.url === '/server.jar') return send(jar);
    if (req.url === '/v2/versions/game') return send([{ version: '26.4.1-rc-1', stable: false }, { version: '26.4', stable: true }, { version: '26.4-pre-1', stable: false }, { version: '26.3', stable: true }, { version: '1.21.11', stable: true }, { version: '25w14craftmine', stable: false }]);
    if (req.url === '/v3/projects/paper') return send({ project: { id: 'paper', name: 'Paper' }, versions: { '26.4': ['26.4', '26.4-rc-1'], '26.3': ['26.3'], '1.21': ['1.21.11', '1.21.10', '1.21'] } });
    if (req.url === '/v2/purpur') return send({ project: 'purpur', metadata: { current: '26.3' }, versions: ['1.20.1', '1.21', '1.21.10', '1.21.11', '26.3'] });
    if (req.url === '/api/maven/versions/releases/net/neoforged/neoforge') return send({ isSnapshot: false, versions: ['0.25w14craftmine.3-beta', '20.1.5', '21.0.167', '21.10.3', '21.11.42', '26.3.0.5', '26.4.0.1-beta', '26.4.0.2-beta'] });
    if (req.url === '/net/minecraftforge/forge/promotions_slim.json') return send({ homepage: 'x', promos: { '1.20.1-latest': '47.4.0', '1.20.1-recommended': '47.3.0', '1.21.11-latest': '61.0.1', '26.3-latest': '63.0.2', '26.3-recommended': '63.0.1' } });
    if (req.url === '/v2/versions/loader/26.4') return send([{ loader: { version: '0.20.1', stable: true }, intermediary: { maven: 'net.fabricmc:intermediary:0.0.0', version: '0.0.0', stable: true }, launcherMeta: { version: 2, min_java_version: 8 } }]);
    if (req.url === '/v2/versions/loader/26.4/0.20.1/server/json') return send({ id: 'fabric-loader-0.20.1-26.4', inheritsFrom: '26.4', mainClass: 'net.fabricmc.loader.impl.launch.knot.KnotServer', libraries: [
      { name: 'org.ow2.asm:asm:9.10.1', url: origin + '/', sha256: hash(asm, 'sha256'), size: asm.length },
      { name: 'net.fabricmc:fabric-loader:0.20.1', url: origin + '/', sha256: hash(loader, 'sha256'), size: loader.length },
    ] });
    if (req.url === '/org/ow2/asm/asm/9.10.1/asm-9.10.1.jar') return send(asm);
    if (req.url === '/net/fabricmc/fabric-loader/0.20.1/fabric-loader-0.20.1.jar') return send(loader);
    res.statusCode = 404; res.end('missing');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return { origin, requests };
}


/** projects as in fakeModrinth; install = [{project, version(index), kind='server', indexed=true}] ; */
export async function world(t, root, { projects, install, gameVersion = '26.3', loaderV = '0.20.1', starts = true, modrinth, extra, loader = 'fabric' }) {
  const official = await fakeOfficial(t, root);
  const mr = modrinth ?? await fakeModrinth(t, projects);
  if (projects) mr.client.projects = async ids => projects.filter(p => ids.includes(p.id)).map(p => ({ id: p.id, slug: p.slug, title: p.title, description: '', iconUrl: null, downloads: 1 }));
  const java = await javaProbeFixture(root, { server: starts, version: '25.0.1' });
  const source = await fabricServerDir(root, path.join(root, 'source'), { mods: [], loader: loaderV, gameVersion });
  const mods = [];
  for (const i of install) {
    const p = projects.find(p => p.id === i.project), v = p.versions[i.version ?? 0], kind = i.kind ?? 'server';
    const name = i.name ?? v.filename ?? `${p.slug}-${v.number}.jar`;
    const dir = path.join(source, kind === 'client' ? 'seedhost-client-mods' : loader === 'paper' ? 'plugins' : 'mods');
    await mkdir(dir, { recursive: true });
    if (!i.gone) await writeFile(path.join(dir, name), v.bytes);
    if (i.indexed !== false) mods.push({ kind, name, source: { provider: 'modrinth', projectId: p.id, versionId: v.id, slug: p.slug, title: p.title, versionNumber: v.number, sha512: hash(v.bytes, 'sha512'), loader, gameVersion } });
  }
  await writeFile(path.join(source, 'seedhost-mods.json'), JSON.stringify({ version: 1, target: { loader, gameVersion }, mods }));
  await writeFile(path.join(source, 'eula.txt'), 'eula=true\n');
  await writeFile(path.join(source, 'server.properties'), 'server-port=0\n');
  await extra?.(source);
  const app = new SeedHostApplication(path.join(root, 'app'), await createIdentity(), { serverSetup: new ServerSetupClient({ testOnly: { origin: official.origin } }), modrinth: mr.client });
  t.after(() => app.close().catch(() => {}));
  await app.open(); await app.importExisting(source, true);
  await app.saveProfile({ executable: java, args: ['-Xmx1G', '-jar', 'fabric-server-launch.jar', 'nogui'] });
  const id = (await app.getState()).server.id;
  const dir = async () => (await app.getState()).server.serverDir;
  const ls = async (sub = 'mods') => (await readdir(path.join(await dir(), sub)).catch(() => ['<no folder>'])).sort();
  const index = async () => JSON.parse(await readFile(path.join(await dir(), 'seedhost-mods.json'), 'utf8'));
  return { app, id, dir, ls, index, mr };
}
export const say = (...a) => console.log('>>', ...a.map(x => typeof x === 'string' ? x : JSON.stringify(x)));
export const attempt = async (label, p) => { try { const v = await p; say(label, 'OK', v ?? ''); return v; } catch (e) { say(label, 'ERROR:', e.message); return e; } };
