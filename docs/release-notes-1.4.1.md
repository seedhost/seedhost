# SeedHost 1.4.1

Stable release for Windows and Linux x64. Both downloads are unsigned.

SeedHost 1.4.1 rebuilds the Premium screens, adds saved Server Engineer chats and progress for Cloud Sync, and fixes a set of billing, backup and group-hosting problems.

Core hosting stays free. Keep an independent backup before updating. Update every PC in your hosting group, including the one that keeps it online.

Version 1.4.0 was tagged but never published: a test failed on the Windows build machines. 1.4.1 is the first release of these changes.

**Plans and billing**

- **Your plan** lists each add-on and its monthly allowance, and shows what will change before you switch.
- Checkout and plan changes are tied to the signed-in account, including if its username changes partway through. Only one plan change runs at a time.
- A late or out-of-order payment notice no longer overwrites a newer one. Plan changes pause while a payment needs attention or a dispute is open.

**Server Engineer**

- Conversations and applied changes are saved on this PC, separately for each account and server. **Clear chat** removes the conversation, not your world.
- You can see each check as it runs, compare a proposed change, and undo supported edits without overwriting newer progress.
- A new one-click check looks at lag, memory and mod conflicts. It only reads.
- Identical checks are reused, so the monthly allowance goes further.

**Cloud backups**

- Uploads and restores show progress and can be cancelled.
- See storage by world, search backups and preview one before restoring it.
- Optionally keep only the newest automatic backups of each world. This is off until you turn it on.
- If Cloud Sync lapses, you can still restore and delete existing backups.

**Group worlds**

- Backups show group homes, space still being freed and returned copies separately.
- Invites and approvals check that the person still owns the group and has the right server selected.
- A lapsed group explains how to move the world back to your PC.
- Setting up a group in SeedHost Cloud no longer reports a failure when the cloud PC starts taking over right away.

**For self-hosted services**

Updating the desktop app does not update a hosted service. The billing, storage and allowance changes need a separate deployment, and an older service cannot enforce them. Back up the service and its keys first, and do not point an older service at upgraded data. See the [Premium deployment checklist](https://github.com/seedhost/seedhost/blob/v1.4.1/docs/premium-deploy.md). Older services can still provide basic backups.
