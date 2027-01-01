# Cloud Sync for groups: SeedHost keeps the group online

Status: implemented and tested locally. Not deployed.

Real-Minecraft check (loopback, disposable folders): a real vanilla 26.1 server hosted by a member's app while the
owner's app was closed; a scripted 26.1 client joined through `moss-island.play.seedhost.org` via the router, and the
server log shows its join and chat. The address answered "Nobody is hosting" before, and the real server's status
while hosted. The world (evicted from the server's disk first) was restored from a local stand-in for R2.

| Part | Code | Tests |
| --- | --- | --- |
| Address router (`<name>.play.seedhost.org`) | `src/cloud/address-router.ts` | `tests/cloud-address-router.test.mjs` |
| Cloud group home (takeover, serving, restart, release) | `src/cloud/cloud-home.ts` | `tests/cloud-home.test.mjs` |
| R2 storage tier, plan quota, eviction, verified restore | `src/cloud/group-storage.ts`, `RelayStorageTier` in `src/core/relay.ts` | `tests/cloud-storage.test.mjs` |
| Premium API (`/v1/cloud/groups`, `/v1/cloud/address`) | `src/premium/server.ts` | `tests/premium-cloud-groups.test.mjs` |
| Owner's one click | `src/core/cloud-group-setup.ts`, `cloudGroupStatus`/`cloudKeepGroup` IPC | `tests/cloud-group-setup.test.mjs`, `tests/cloud-group-ui.test.mjs` |
| Verified owner handoff and member address | `src/core/keep-online-service.ts`, `src/core/relay.ts` | `tests/cloud-group-owner-loopback.test.mjs`, `tests/cloud-group-control.test.mjs` |
| Group storage and cleanup grace | `src/premium/cloud-inventory.ts`, `src/cloud/group-records.ts` | `tests/cloud-group-inventory.test.mjs`, `tests/cloud-return-grace.test.mjs`, `tests/premium-group-storage.test.mjs` |
| Server launcher, sealed keys | `src/premium/cli.ts`, `src/cloud/server-vault.ts` | `tests/cloud-cli.test.mjs` |

Server settings (environment file): `SEEDHOST_CLOUD_GROUPS=1`, `SEEDHOST_CLOUD_VAULT_KEY` (64 hex characters, kept
only in the environment file; losing it makes stored group keys unusable), optional `CLOUD_ADDRESS_SUFFIX`
(default `play.seedhost.org`), `CLOUD_GAME_HOST`/`CLOUD_GAME_PORT` (default `0.0.0.0:25565`), and the `S3_*` settings
for R2. DNS needs a wildcard `*.play.seedhost.org` record pointing at the server, and port 25565/TCP open.

## Goal

A Cloud Sync subscriber turns on **Keep in SeedHost Cloud** for one world at a time. For a group world, SeedHost's
server becomes the group's always-on PC: the world rests there between hosts, any member can Start even when every
other PC (including the last host and the owner) is off, and the group gets one fixed address,
`<name>.play.seedhost.org`, with no playit setup. Group members pay nothing; the owner's subscription covers the group.

## What already exists and is reused

| Piece | Today | Cloud version |
| --- | --- | --- |
| Group home (authority, ledger, stored revisions) | owner's PC or the Keep-online PC (`RelayNode`) | a headless multi-group home on the Premium server, same `RelayNode` per group, Address + hand-offs mode only (never runs Minecraft) |
| Moving the home | `home-move` (freeze, verified copy, single commit point, crash-safe) | same protocol, target = the cloud home |
| Reaching the home | direct, or the account directory rendezvous by group fingerprint | rendezvous by fingerprint (the cloud registers each group like a PC would) |
| Group address | the home's own playit agent → its game gateway | one public Minecraft port on the server that reads the hostname from the Minecraft handshake and hands the connection to that group's game gateway |
| "Nobody is hosting" answer | home's game gateway | unchanged |

Because the cloud is just another home, hosting, hand-offs, the start hint, mixed versions and recovery keep their
existing rules and tests.

## New parts

1. **Cloud home service** (`src/cloud/`, runs next to Premium on the server).
   - Loads many groups, one `RelayNode` each, listening on loopback; registers each group with the account directory.
   - Storage: stored revisions are content-addressed objects. Cloudflare R2 is the source of truth (server-side
     encryption, per the user's choice); the server keeps a bounded local cache for transfers in progress.
   - Quota: the group's current revision plus kept older revisions count against the owner's Cloud Sync plan; older
     revisions are pruned first to stay under it. A park that would exceed the plan is refused with a plain message
     and the world stays on the host's PC.
2. **Address router**: wildcard DNS `*.play.seedhost.org` → server; a TCP listener on 25565 parses the handshake's
   server address (ignoring Forge/FML suffixes), looks up the group, and pipes to its loopback game gateway. Unknown
   names get a short Minecraft disconnect message. The service suggests a unique name based on the world name.
   Minecraft Java only; Bedrock and Rust keep each PC's own address. Updated members see the routed
   `*.play.seedhost.org` address through the group relay. Custom domains do not override a member's join bubble.
3. **Turning it on (one click per world, owner only)**: Premium checks the entitlement, the app picks the address name
   from the world name, invites SeedHost Cloud with an invitation only it can use, approves its Keep-online request
   (same click), and the cloud pulls the group with `home-move`. The current home PC must be online once for this move.
   Progress shows on the world's Sharing → Group page. The card is hidden while a PC keeps the group online; turning that off shows it. Solo worlds keep the existing Cloud Sync backups.
4. **Return to a PC**: use **Move back to my PC**, not a generic off switch. The verified home move hydrates
   evicted files and checks them. Only a committed return releases the old address. While a plan is inactive, new
   saves stay with the last host. Renew or bring the group home. Plan lapse alone never starts the cleanup clock.
5. **Storage by world**: Premium → Cloud backups lists serving, moving, unavailable and returned homes separately.
   Usage includes stored solo backups, active homes and held bytes, even during a provider outage. Pending writes
   also reserve space. Retained homes are not solo restore points, and an old label no longer identifies a live address.

## Grace and repeat moves

The normal grace period is seven days **after verified return**. The next cleanup pass can remove an expired copy;
space is not free until storage confirms removal. Starting another move, including a refused invitation, does not
shorten that period. If a group returns during grace, the old and new copies count separately until cleanup succeeds.
Choose enough storage for the new copy, or wait for verified removal.

An updated writer stores `purgeAfter` on return. If a prior stay still exists it gives the new stay an `objectHome`
and a separate `groups/<fingerprint>/homes/<home-id>/` prefix. Never mix it with the previous prefix or point both
records at the same directory. The registry switches to version 2 when these fields are needed. Only one stay can serve.
**Do not downgrade** a service over this registry. Confirm a complete recovery point and the old storage layout first.

## Safety rules carried over

- Exactly one home at a time (`movedTo` commit point). A lost reply is not proof of failure. Check both homes before retrying.
- The cloud never runs Minecraft and never unpacks worlds; it only stores verified objects and forwards bytes.
- A host that crashes while hosting keeps the world checked out as today; "Recover stuck host" restarts from the last
  stored revision.

## Recovering the group home

The encrypted service archive covers `premium.sqlite` and `<root>/cloud`: device and sealed group keys, members,
registry, ledgers, manifests and the verified payloads for captured active revisions. It cannot include a host's
unreturned edits or replace separate key and storage backups. A missing record is not permission to create a new group.
Keep every copy and check the latest holder. Restore only while the old service is stopped. Preserve the original
absolute layout and keep `review-restored-groups.txt` until the operator has reconciled ownership and pending work.
See [service recovery](service-recovery.md) and the [Premium deployment checklist](premium-deploy.md).

## Known gaps

- [Service backup and recovery](service-recovery.md) requires configured backup storage, separately held keys,
  sufficient space for independent archives and an offline restore drill. Older backups may need matching world objects.
- Worlds in R2 rely on R2's encryption at rest; they are not additionally encrypted by SeedHost.
- Not tested on the VPS, against real Cloudflare R2, or with a real Minecraft client from another network.

## Costs and limits to watch

- Gameplay traffic passes through the server (roughly 0.1 GB per player-hour); the current plan includes 1 TB/month.
- The current server has 1 vCPU and 1 GB RAM shared with the account directory; plan an upgrade before launch.
- Added latency depends on the server's region.

## Verification plan

- Unit and integration tests for the router, quota, entitlement, move to cloud, move back, and lapse.
- A live run: this PC and the mini PC as members, the cloud home running on a disposable test server, a real Minecraft
  client joining `<name>.play.seedhost.org` while the owner's PC is off.
