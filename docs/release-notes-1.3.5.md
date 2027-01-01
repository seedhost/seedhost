# SeedHost 1.3.5

Stable release for Windows and Linux x64. Both downloads are unsigned.

SeedHost 1.3.5 improves recovery from interrupted hand-offs and protects external backups when the newest local save is unreadable. If the external copy fails, the warning now says whether to check the local backup or the drive.

Keep an independent backup before updating. Update every PC in your hosting group, including the one that keeps it online.

**Sharing a world**

- If a connection drops while a friend declines a direct hand-off, retry on the same two PCs. When both are updated, SeedHost can now confirm the declines across restarts and let you host again.
- If the other PC might already have accepted, your copy stays locked. Keep both copies. Ask your friend to accept on that same PC and send the latest world back. A timeout alone never returns ownership.
- Turning off **Members can invite people** no longer cancels invitations the owner sent through an updated group host. A revoked invitation stays revoked. If an older invitation can’t be verified, ask the owner for a fresh one.

**Backups and startup**

- **Mirror now** checks the current backup rather than silently copying an older one over your external save. If older backup records disagree, make a new backup with the drive connected.
- If a running save was recorded by an older version, **Mirror now** cannot be sure which save is newer, so it adds a copy and removes none.
- Starting a newly imported server clears that world’s “Press Start” hint without dismissing other alerts or Undo actions.
- Moving the pointer over Undo or tabbing through a warning no longer shortens the time you have to respond.

**For self-hosted services**

This desktop update does not change the hosted cloud service. The server code in this release requires a separate deployment. It bundles verified world files with new recovery points, tracks interrupted uploads and deletions, and checks that an object is gone before releasing its space. Storage quotas are unchanged.

- A rejected or interrupted Cloud Sync upload stays counted until its removal is confirmed, including after a restart.
- A group folder linked to a larger disk can be backed up, served, moved back and cleaned up. Any other link in the server data still stops the backup.
- A group moved in without a world by this version no longer blocks the service backup or its own cleanup. An older empty group has no such record; see the recovery guide.
- Free space inside a database no longer counts against the backup size limit.

Older service archives may contain records only. The existing 512 MiB uncompressed recovery limit now includes world data. If a new point cannot fit, the backup fails and the previous point is kept. See the [service recovery guide](https://github.com/seedhost/seedhost/blob/v1.3.5/docs/service-recovery.md) before upgrading a service.
