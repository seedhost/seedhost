// REVIEW-ONLY: the real SeedHost interface with sample worlds and a pretend Start/Stop. No server, file or account is touched.
const { contextBridge } = require('electron');
const api = {}, expose = contextBridge.exposeInMainWorld.bind(contextBridge);
contextBridge.exposeInMainWorld = (name, value) => { api[name] = value; };
require('./dashboard-fixture-preload.cjs');
const f = api.dashboardFixture, HOUR = 3600e3, copy = v => JSON.parse(JSON.stringify(v));
{
  const s = f.read(), { serverMap, dashboard, state } = s, first = state.servers[0], second = state.servers[1];
  const add = (id, name, loader) => {
    serverMap[id] = { ...copy(serverMap.bravo), id, name, snapshotId: id + '-backup', modTarget: { loader, gameVersion: '1.21.1' } };
    dashboard[id] = { ...copy(dashboard.bravo), serverId: id };
    state.servers.push({ ...copy(second), id, name });
  };
  // Ten worlds: how Home and the Worlds menu look for someone who really collects them.
  for (const [id, name, loader] of [['redarch', 'Red Arch', 'paper'], ['blossom', 'Blossom Keep', 'fabric'], ['skyblock', 'Skyblock Saturdays', 'paper'], ['hardcore', 'Hardcore Season 3', 'fabric'],
    ['creative', 'Creative Plots', 'vanilla'], ['pixel', 'Pixelmon Adventures', 'neoforge'], ['family', 'Family Server', 'vanilla'], ['modded', 'All The Mods Night', 'forge']]) add(id, name, loader);
  for (const id of Object.keys(serverMap)) { serverMap[id].bedrock = { supported: true, enabled: false }; dashboard[id].logs = []; }
  serverMap.alpha.mods = { server: [{ name: 'lithium-fabric-0.13.0.jar', size: 712000 }, { name: 'fabric-api-0.102.0.jar', size: 2100000 }], client: [{ name: 'sodium-fabric-0.6.0.jar', size: 1200000 }] };
  first.publicJoinAddress = { ...first.publicJoinAddress, address: 'mossy-hollow.joinmc.link' };
  state.server = serverMap.alpha; state.version = require('../package.json').version; state.settings = { ...state.settings };
  f.set({ serverMap, dashboard, state });
  f.set({ accountStatus: { configured: true, signedIn: true, online: true, username: 'angel', detail: 'Signed in' },
    accountFriends: [{ username: 'envo_sloth', since: 1720000000000 }, { username: 'bob_builder', since: 1720000000000 }, { username: 'israe', since: 1720000000000 }],
    accountFriendRequests: [{ id: '11111111-2222-4333-8444-555555555555', from: 'dave_digs', expiresAt: Date.now() + 100 * HOUR }], accountRequests: [],
    accountProfiles: { angel: { username: 'angel', color: 'ocean', bio: 'Hosting tonight', photo: null }, envo_sloth: { username: 'envo_sloth', color: 'teal', bio: 'Builds castles', photo: null } },
    presence: { supported: true, online: ['envo_sloth', 'israe'] }, simulateMods: true });
}
let timers = [], since = 0, cpu = 14, memory = 2300;
const later = (ms, run) => timers.push(setTimeout(run, ms));
function edit(run) { const s = f.read(), id = s.state.server.id; run(s, id, s.dashboard[id]); s.serverMap[id] = s.state.server; for (const e of s.state.servers) if (e.id === id) e.state = s.state.server.state; f.set({ state: s.state, serverMap: s.serverMap, dashboard: s.dashboard }); }
const phase = (name, alive) => edit((s, id, d) => { s.state.server.state = name; s.state.server.processAlive = alive; d.state = name; });
const log = line => edit((s, id, d) => { const text = `[${new Date().toTimeString().slice(0, 8)}] [Server thread/INFO]: ${line}`; d.logs = [...(d.logs ?? []), text]; s.state.logs = [...(s.state.logs ?? []), text]; });
const players = names => edit((s, id, d) => { d.players = { online: names.length, max: 20, sample: names.map((name, i) => ({ name, id: String(i + 1) })), error: null }; });
const HITS = require('./look-review-mods.json'); // Real Modrinth results, saved once; only their pictures load from cdn.modrinth.com.
const search = payload => { const q = String(payload?.query ?? '').toLowerCase(), hits = HITS.filter(h => (h.title + ' ' + h.description).toLowerCase().includes(q)); const offset = payload?.offset ?? 0; return { hits: hits.slice(offset, offset + 24), total: hits.length, sort: payload?.sort || 'downloads', sortScope: 'catalogue' }; };
const RESPONSES = {
  searchMods: search, searchSetupMods: search,
  listMinecraftVersions: () => ['1.21.1', '1.20.1', '1.19.4'].map(id => ({ id })), listServerVersions: () => ({ latest: '1.21.1', versions: [{ id: '1.21.1' }, { id: '1.20.1' }] }),
  getServerPerformance(payload) {
    const s = f.read(), live = s.state.server; if (live.state !== 'running' || (payload?.id && payload.id !== live.id)) return undefined;
    cpu = Math.max(6, Math.min(46, cpu + (Math.random() - .5) * 11)); memory = Math.min(3300, memory + Math.random() * 46 - 12);
    return { serverId: live.id, state: 'running', sampledAt: Date.now(), pid: 4242, error: null, stats: { cpuPercent: Math.round(cpu * 1.9), memoryUsedMiB: 9000 + memory / 4, memoryTotalMiB: 16384, serverMemoryMiB: memory, playersOnline: s.dashboard[live.id].players.online, playersMax: 20, uptimeSeconds: Math.round((Date.now() - since) / 1000), serverCpuPercent: Math.round(cpu * 10) / 10, serverMemoryMaxMiB: 4096, tps: 19.9, mspt: 18 + cpu / 6 } };
  },
  publicAddressStatus() {
    const s = f.read(); if (s.state.server.id !== 'alpha') return undefined;
    const on = s.state.server.state === 'running', address = 'mossy-hollow.joinmc.link';
    return { state: 'reachable', address, reservedAddress: address, joinAddress: on ? address : null, detail: '', approveUrl: null, ...(on ? { readiness: 'verified' } : {}) };
  },
};
async function call(method, payload) {
  if (method === 'installMod') {
    const hit = HITS.find(h => h.projectId === payload.projectId), places = payload.targets ?? hit.placement;
    await new Promise(done => setTimeout(done, 900));
    edit(s => { for (const side of places) { const list = s.state.server.mods[side] ??= []; if (!list.some(m => m.source?.projectId === hit.projectId)) list.push({ name: `${hit.slug}-1.0.0.jar`, size: 900000, source: { projectId: hit.projectId, title: hit.title, iconUrl: hit.iconUrl } }); } });
    return { installed: true };
  }
  if (method === 'startServer') {
    timers.forEach(clearTimeout); timers = []; await api.seedhost.call(method, payload); phase('starting', true); log('Starting minecraft server version 1.21.1');
    later(900, () => log('Loading properties')); later(1900, () => log('Preparing level "world"')); later(2900, () => log('Preparing spawn area: 64%'));
    later(4300, () => { since = Date.now(); phase('running', true); log('Done (4.312s)! For help, type "help"'); players([]); edit((s, id, d) => { d.tickHealth = { status: 'healthy', tps: 19.9, mspt: 21.2, lastSampledAt: Date.now(), overloadCount: 0, lastOverloadMs: null, source: 'log' }; }); });
    later(8000, () => { players(['envo_sloth']); log('envo_sloth joined the game'); }); later(12500, () => { players(['envo_sloth', 'israe']); log('israe joined the game'); }); later(17000, () => log('<israe> anyone up for the nether?'));
    return { started: true };
  }
  if (method === 'stopServer') {
    timers.forEach(clearTimeout); timers = []; phase('stopping', true); log('Stopping the server'); await new Promise(done => setTimeout(done, 2400));
    log('Saving worlds'); edit((s, id, d) => { d.players = { online: null, max: null, sample: [], error: null }; d.tickHealth = { status: 'offline', tps: null, mspt: null, lastSampledAt: null, overloadCount: 0, lastOverloadMs: null, source: null }; }); phase('offline', false); return { stopped: true };
  }
  const mine = RESPONSES[method]?.(payload); if (mine !== undefined) return mine;
  return api.seedhost.call(method, payload);
}
expose('dashboardFixture', f);
expose('seedhost', { ...api.seedhost, call });
