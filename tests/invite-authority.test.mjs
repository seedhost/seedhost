import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createIdentity } from '../dist/src/core/peer-transport.js';
import { RelayNode } from '../dist/src/core/relay.js';
import { relayInviteFor, relayInvite, joinRelayInvite, relayFriends } from '../dist/src/core/relay-client.js';
import { explainAcceptFailure } from '../dist/src/core/accept-failure.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR, 'invite-authority-'));
  const identity = await createIdentity();
  const f = { root, owner: await createIdentity(), member: await createIdentity(), guest: await createIdentity() };
  const open = async () => {
    f.hub = new RelayNode(root, identity, { log() {} });
    await f.hub.open(); await f.hub.listen({ host: '127.0.0.1', port: f.port ?? 0 });
    f.port = f.hub.endpoint.port;
    f.peer = { ...f.hub.endpoint, fingerprint: identity.fingerprint };
  };
  f.reopen = async () => { await f.hub.close(); await open(); };
  t.after(async () => { await f.hub.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  await open();
  await f.hub.trust('Owner', f.owner.fingerprint); await f.hub.setOwner(f.owner.fingerprint);
  await f.hub.trust('Member', f.member.fingerprint);
  await f.hub.setMemberInvites(true);
  f.accept = (invite, who = f.guest) => joinRelayInvite(who, invite.code, 'Friend');
  f.refused = async invite => {
    const error = await f.accept(invite).then(() => null, error => error);
    assert.ok(error, 'this invitation must not work');
    const shown = explainAcceptFailure(error, { from: 'sam' });
    assert.match(shown.message, /send (you )?a new one/i);
    assert.doesNotMatch(shown.message, /closed this group/i, 'the group is still open');
    assert.doesNotMatch(shown.message, /withdrew/, 'permission changes are not manual withdrawals');
  };
  f.records = async () => Promise.all((await fs.readdir(path.join(root, 'invites'))).map(async name => ({ name, ...JSON.parse(await fs.readFile(path.join(root, 'invites', name), 'utf8')) })));
  return f;
}

for (const kind of ['by username', 'by code']) {
  test(`an owner invitation (${kind}) survives turning member invitations off, restarts and an offline recipient`, async t => {
    const f = await fixture(t);
    const invite = kind === 'by username' ? await relayInviteFor(f.owner, f.peer, f.guest.fingerprint) : await relayInvite(f.owner, f.peer);
    await f.hub.setMemberInvites(false);
    await f.reopen();
    await f.accept({ ...invite, code: invite.code });
    const friends = await relayFriends(f.guest, f.peer);
    assert.equal(friends.members.some(m => m.fingerprint === f.guest.fingerprint), true);
  });
}

test('a member invitation stays withdrawn after the setting returns and after that member becomes owner', async t => {
  const f = await fixture(t);
  const invite = await relayInvite(f.member, f.peer);
  await f.hub.setMemberInvites(false);
  await f.refused(invite);
  await f.hub.setMemberInvites(true);
  await f.hub.setOwner(f.member.fingerprint);
  await f.reopen();
  await f.refused(invite);
});

test('an invitation from a former owner, or with unrecorded provenance, is not revived by current roles', async t => {
  const f = await fixture(t);
  const former = await relayInvite(f.owner, f.peer);
  const [first] = await f.records();
  const legacy = await relayInvite(f.owner, f.peer);
  // A record written by an older relay says who issued it, not what they were at the time.
  const newest = (await f.records()).find(r => r.name !== first.name);
  const { name, ownerIssued: _flag, ...record } = newest;
  await fs.writeFile(path.join(f.root, 'invites', name), JSON.stringify(record));
  await f.hub.setOwner(f.member.fingerprint);
  await f.hub.setMemberInvites(false);
  await f.refused(former);
  await f.refused(legacy);
});

for (const field of [undefined, 'true', null]) {
  test(`an ambiguous role (${field}) cannot inherit current owner privileges on upgrade`, async t => {
    const f = await fixture(t);
    await f.hub.setMemberInvites(false);
    const invite = await relayInvite(f.owner, f.peer);
    const [{ name, ...record }] = await f.records();
    await fs.writeFile(path.join(f.root, 'invites', name), JSON.stringify({ ...record, ownerIssued: field }));
    await f.reopen();
    await f.refused(invite);
    await f.hub.setMemberInvites(true);
    await f.refused(invite);
    assert.equal((await relayFriends(f.owner, f.peer)).members.some(m => m.fingerprint === f.guest.fingerprint), false);
    await f.accept(await relayInvite(f.owner, f.peer));
  });
}

test('an owner role round trip cannot revive an invitation from a previous tenure', async t => {
  const f = await fixture(t);
  const old = await relayInviteFor(f.owner, f.peer, f.guest.fingerprint);
  await f.hub.setOwner(f.member.fingerprint);
  await f.reopen();
  await f.refused(old);
  const next = await relayInvite(f.member, f.peer);
  await f.hub.setOwner(f.owner.fingerprint);
  await f.reopen();
  await f.refused(old);
  await f.refused(next);
  await f.accept(await relayInviteFor(f.owner, f.peer, f.guest.fingerprint));
});

test('owner and member provenance survive promotion, an unchanged switch and two permission changes', async t => {
  const f = await fixture(t);
  const before = await relayInvite(f.member, f.peer);
  await f.hub.setOwner(f.member.fingerprint);
  const after = await relayInvite(f.member, f.peer);
  await f.hub.setMemberInvites(false); await f.hub.setMemberInvites(false);
  await f.reopen(); await f.refused(before);
  await f.hub.setMemberInvites(true); await f.hub.setMemberInvites(true);
  await f.reopen(); await f.refused(before);
  await f.accept(after);
});

test('unchanged permissions preserve valid member, owner and local relay invitations', async t => {
  const f = await fixture(t);
  const member = await relayInvite(f.member, f.peer);
  const local = await f.hub.createInvite({ minutes: 5 });
  const owner = await relayInvite(f.owner, f.peer);
  await f.hub.setOwner(f.owner.fingerprint);
  await f.hub.setMemberInvites(true); await f.reopen();
  await f.accept(member);
  await f.hub.setMemberInvites(false); await f.reopen();
  await f.accept(local, await createIdentity());
  await f.accept(owner, await createIdentity());
});

test('a member link is not an owner link even if the relay reopens during a permission change', async t => {
  const f = await fixture(t);
  const old = await relayInvite(f.member, f.peer);
  await f.hub.setOwner(f.member.fingerprint);
  const [{ name, ...record }] = await f.records();
  await f.hub.setMemberInvites(false);
  // Interrupted export: the setting is new but the single-use link is from just before it.
  await fs.writeFile(path.join(f.root, 'invites', name), JSON.stringify(record));
  await f.reopen(); await f.refused(old);
  await f.accept(await relayInvite(f.member, f.peer));
});

test('re-enabling invitations cannot reactivate a stale member record after restart', async t => {
  const f = await fixture(t);
  const old = await relayInvite(f.member, f.peer);
  const [{ name, ...record }] = await f.records();
  await f.hub.setMemberInvites(false);
  await f.hub.setMemberInvites(true);
  await fs.writeFile(path.join(f.root, 'invites', name), JSON.stringify(record));
  await f.reopen(); await f.refused(old);
  await f.accept(await relayInvite(f.member, f.peer));
});

for (const patch of [{ issuer: undefined }, { issuer: 'unknown' }, { issuer: null }, { authority: undefined }]) {
  const field = Object.keys(patch)[0];
  test(`a damaged ${field} (${patch[field]}) refuses this code, not a replacement or an unrelated owner code`, async t => {
    const f = await fixture(t);
    const damaged = await relayInvite(f.owner, f.peer);
    const [{ name, ...record }] = await f.records();
    const unrelated = await relayInvite(f.owner, f.peer);
    await fs.writeFile(path.join(f.root, 'invites', name), JSON.stringify({ ...record, ...patch }));
    await f.reopen(); await f.refused(damaged);
    await f.hub.setMemberInvites(false);
    await f.accept(unrelated);
    await f.accept(await relayInvite(f.owner, f.peer), await createIdentity());
  });
}
