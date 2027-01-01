// Disposable local storage, real group ledgers, TLS handoffs and restart. No outside service.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { LocalDiskObjectStore } from '../dist/src/premium/storage.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { loadIdentity } from '../dist/src/core/identity-store.js';
import { finishHomeMove, receiveGroupHome, relayKeepOnlineApprove, relayKeepOnlineRequest } from '../dist/src/core/keep-online.js';
import { fixture, eventually, vault } from './cloud-fixture.mjs';

export const hour = 60 * 60 * 1000;
export const json = async file => JSON.parse(await readFile(file, 'utf8'));
export async function cloudWithWorld(t, changes = {}) {
  const options = { quotaFor: () => 15 * 1024 ** 3, releaseGraceMs: hour, ...changes };
  const f = await fixture(t, options);
  const storage = path.join(f.root, 'objects');
  const disk = new LocalDiskObjectStore(storage); options.objectStore = disk;
  const keys = async () => (await readdir(storage, { recursive: true, withFileTypes: true }))
    .filter(e => e.isFile()).map(e => path.relative(storage, path.join(e.parentPath, e.name)).replaceAll('\\', '/')).sort();
  let { cloud, router } = await f.openCloud();
  const { group } = await f.takeOver(cloud);
  await cloud.flushUploads();
  const [first] = await cloud.groups();
  assert.ok(first.cloudBytes > 0);
  const file = path.join(f.cloudRoot, 'cloud-groups.json');
  const registry = () => json(file);
  const shutdown = async () => {
    await router.close(); await cloud.close();
    for (const item of [router, cloud]) {
      const i = f.closers.indexOf(item);
      if (i >= 0) f.closers.splice(i, 1);
    }
  };
  async function reopen() { await shutdown(); ({ cloud, router } = await f.openCloud()); return cloud; }
  async function moveBack(name = 'returned') {
    const peer = { fingerprint: group, ...cloud.endpointOf(group) };
    await relayKeepOnlineRequest(f.owner.identity, peer, 'address');
    await relayKeepOnlineApprove(f.owner.identity, peer, f.owner.identity.fingerprint, true);
    const { root } = await receiveGroupHome(f.owner.identity, peer, path.join(f.root, name), vault);
    assert.equal(await finishHomeMove(f.owner.identity, root), 'serving');
    await eventually(async () => {
      const { groups } = await registry();
      return !(await cloud.groups()).length && groups.length > 0 && groups.every(r => r.releasedAt);
    }, 'release grace persisted');
    return root;
  }
  async function local(root) {
    const id = await loadIdentity(root, vault, { requireExisting: true });
    const home = new RelayNode(root, id, { name: 'Returned home', log() {} });
    f.closers.push(home); await home.open(); await home.listen({ host: '127.0.0.1', port: 0 });
    const peer = { fingerprint: group, ...home.endpoint };
    const invite = async () => (await home.createInvite({ advertise: home.endpoint, persistAdvertise: false })).code;
    const approve = () => eventually(async () => {
      await relayKeepOnlineApprove(f.owner.identity, peer, cloud.fingerprint, true);
      return true;
    }, 'approve return to the cloud', 8500);
    return { home, peer, invite, approve };
  }
  return { ...f, get cloud() { return cloud; }, options, keys, disk, group, first, file, registry, shutdown, reopen, moveBack, local };
}
