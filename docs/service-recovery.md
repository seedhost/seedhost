# Recovering the Premium service and cloud worlds

This is an **operator** procedure for the current service. It includes the recovery format introduced in 1.3.5. Updating the desktop does not install a server update. Do not run a recovery drill against a live bucket, database or group.

## What a recovery point contains

With backups enabled, a new encrypted `SHB1` archive holds the Premium database, cloud group records, sealed keys, relays, ledgers and manifests, and the file content needed by the saved revisions. This includes queued revisions, group data evicted from disk and the exact solo Cloud Sync payloads referenced by the database. Content is checked against each captured manifest or database row. A released group is **not** a live world to resume. A backup is not a transaction across PCs: changes made after capture, including a host's unreturned progress, are not in it.

For groups first moved into Cloud without a world, the service records that fact in the new ownership ledger. The first accepted world retires that record. A missing ledger, an old group with no such evidence, or conflicting history is **not** evidence of an empty group. Preserve the last good archive, check the original group home and its owner, and recover the matching data before retrying. Do not create a blank ledger to clear an error.

Older archives may be **records only**. An upgrade cannot replace already lost objects. Keep a separate, synchronized copy of the service data, object store, directory database and required configuration/keys, preferably offline. The account directory, environment, TLS material and an active host's working folder are not backed up by this job. Never discard an independent copy until a trial restore and world read have succeeded.

- Use the existing private S3-compatible storage configuration, or `SEEDHOST_BACKUP_DIR` on another disk outside the service root for a disk-only deployment. Keep `SEEDHOST_BACKUP_KEY` (or the fallback `SEEDHOST_CLOUD_VAULT_KEY`) and the original vault key separately and securely. Do not put keys in command lines or support logs. For a service with cloud groups, both backup and verification check the captured device and active group identities against the service vault. An archive key alone may be sufficient to stage records but not to recover service. Keep the original vault key available even if group hosting has been switched off.
- One service root per private prefix. Concurrent jobs in one process queue; a second process sharing the directory must acquire the SQLite writer reservation or retry. This is **not** a distributed lock. Never run a second writer from a different root, a downgraded server, or an external expiry rule against these keys. The provider must support consistent reads after write/delete. Check provider version retention and incomplete uploads separately.
- Default: check every ten minutes, retain 48 points. Unchanged verified data need not be uploaded again. The existing 512 MiB uncompressed service data limit now includes world bytes. Allow space for **all** retained archives, a new complete point beside them, the journal and interrupted uploads. This can cost substantially more storage and download traffic. Compression, validation and restore are in memory; measure peak RAM, disk, CPU time and transfer costs on a representative isolated copy before rollout. Do not assume a small host can process a near-limit archive.
- World plan quotas and history limits are unchanged. A missing object, inconsistent record, size limit or insufficient storage can prevent a new point. Investigate the backup log and last successful timestamp. Preserve the last verified point; check mounts, free space outside protected data and take a separate coordinated copy before retrying. If data cannot fit the service limit, use an offline coordinated backup instead. Never lower retention or remove world data to force success.

## Interrupted writes and cleanup

Personal uploads reserve their full size in `premium.sqlite` before storage. An admitted snapshot replaces its reservation atomically. A refused upload still counts until absence is confirmed; interrupted or uncertain remote writes have an hour to settle. The service checks a bounded batch on startup and every minute. Run one writer per root and object store. Never copy `cloud-upload-origin` into a restored root: this local marker is deliberately excluded from backups so a stale reservation cannot delete a later successful upload. After restoring records, changing storage or losing that marker, review pending `cloud_uploads` offline against the original inventory, any later snapshots and the provider. Uncertain entries stay charged; do not blindly clear them or delete the objects.

Moving a group home does not free remote space immediately. Known payload bytes still count against the same owner quota during the release grace period and until deletion is confirmed, including after a failed cleanup or a restart. If a storage record is unreadable, do not treat an incomplete usage total as a verified inventory. Check the service logs and reconcile the affected group against storage offline.

`backups/server-data/latest.json` is the published history. The sealed `writes.json` tracks intent before upload. Keep both with the archives. After interruption the next job verifies committed history, reuses a matching pending upload or records it for cleanup. Superseded uncommitted writes have a one-hour grace period from reservation. Two outstanding retirements can pause new writes. An indexed archive is retired only after a verified replacement and the configured history rotation. Conflicts or unreadable journal entries require review, not a sweep.

For read-only inspection with the matching configuration:

```text
node dist/src/premium/cli.js --root <offline-root> --inventory-data-backups
```

Local storage enumerates archive files. With S3 supply a fresh provider export using `--backup-key-list <file>` (one full archive key per line, not URLs). Without a complete listing the figures only cover known and supplied keys. Counts refer to archive objects, not total provider billing. An unknown file, including an unlisted pre-upgrade archive, is **not** automatically an orphan. Preserve and identify it separately. Do not edit the index or journal by hand.

Each group's `cloud-storage.json` records pending uploads and removals. Even a new group without a world gets a verified inventory before serving. If an older group lacks one, restore the matching inventory. Automatic reinitialization on resume requires no surviving mirrors and independent confirmation of an empty prefix from the configured store. A missing file is never enough to authorize purge. Failed removals keep their byte reservation. The service retries only known keys in that group, checks references and confirms absence.

A returned group stops serving. The verified hand-back starts its own grace period (normally seven days). The version 2 catalog stores `purgeAfter` and can retain more than one stay for a group, never more than one active home. A repeat stay can have `objectHome` and its own `groups/<fingerprint>/homes/<home-id>/` prefix. Match each index to its own prefix. A new invitation or a shorter service default does not supersede an earlier stored deadline. The cleanup marker is not itself proof of a hand-back. An interrupted local removal resumes only against the recorded directory identity. Do not downgrade to the 1.3.5 writer over this catalog.

A live-tier purge does not erase historical service archives; those age out under backup retention. Keep retired copies private and respect any separate removal obligations.

## Rehearse a restore offline

1. Isolate the recovery instance. No active hosts, scheduled writers, provider mutations or network clients. Use a new empty directory, a private copy of the recovery point and the matching keys. Do not mix in an existing SQLite database, WAL or journal. Use the same service version or newer compatible recovery tools.
2. Restore to that directory. The command stages the latest archive, checks it and verifies the resulting files before reporting recovery. The programmatic `restoreDataBackup` can select a specific retained archive via `object`; for a full offline restore set `materializeWorlds: true, reviewGroups: true` and run verification separately.

```text
node dist/src/premium/cli.js --root <empty-directory> --restore-data-backup
node dist/src/premium/cli.js --root <recovered-directory> --verify-restored-worlds
```

3. A nonzero exit is **not** success. Exit 2 on restore means records were staged but world checks found missing or damaged data. Recover the matching payloads from an independent backup and verify again. For disk storage keep `objects/` with the data. For S3, solo files staged under `objects/users/` must be reconciled to the matching `users/` keys in a separate recovery store; verify against that store. Reconcile the group cache, remote tier and all outstanding cleanup keys before relying on remote durability. These commands do not repopulate a remote bucket.
4. Check each identity, ledger, revision and actual world content by opening a **disposable isolated** copy. A successful byte check is not evidence of current ownership. Group paths in the catalog are absolute; restore the original layout on an isolated replacement or reconcile the paths explicitly. Never serve or purge through an old path into another instance.
5. Group restores leave `review-restored-groups.txt` to block service startup. Confirm which PC owns the latest progress; compare with any newer hand-backs, releases, deletion requests, membership and account changes. Resolve obsolete cleanup intents and restore only to a matching store, never over a newer live one. Ensure all other writers are retired. Keep the hold until ownership, configuration, pending work and data have been reconciled. If uncertain, do not start the service or remove the hold.
