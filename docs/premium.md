# Using SeedHost Premium

**Hosting is free.** Premium adds two optional tools to your SeedHost account. You can use either one without the other. Minecraft and Rust still run on a player’s PC.

## Pick a plan or change one

Open **Premium**. Quick picks select tiers; they never start a payment. **Your plan** shows each item, the monthly price before tax and what would change on an existing subscription. A monthly price difference is not today’s invoice: Stripe calculates any proration and tax.

- Use **Account & Billing** for payment methods and invoices. If the app lost its connection, **Retry Premium** reconnects without buying anything.
- After checkout, use **Check again** if the change hasn’t appeared. Don’t pay a second time. The service checks Stripe before granting access.
- For a failed renewal, fix the payment method first. A disputed payment pauses access while it’s reviewed. Neither state requires a second subscription.
- A scheduled cancellation keeps access through the date shown. **Resume subscription** reverses that cancellation before the end date.

## Diagnose a server

Select the world and open **Agentic Server Engineer**. **Crash / lag triage** checks the selected local server and uses one read-only request. It can also appear on Overview after a crash or a recent lag signal. Missing measurements aren’t a clean bill of health.

Questions and relevant diagnostic excerpts go through SeedHost to **DeepSeek V4.1 Flash**. Don’t paste passwords, private keys or other secrets. The allowance resets at the start of each UTC month: **$1.50** for Standard or **$3.00** for Pro. Pending usage is held separately until the service can confirm what the request cost.

1. Watch the inspection steps. Review the named server, proposed changes, risk and any stop or restart before you approve a fix.
2. **Auto-apply safe fixes** is optional. Removals and Rust wipes still require approval. Triage never applies a change.
3. For an eligible applied change, stop the server before choosing **Undo** on the card. If the world has changed, keep the newer progress. Inspect Backups rather than forcing a rollback.

Up to **24 turns** and their decisions are protected on this PC per account and server. Reopening a chat doesn’t revive old approvals or Undo controls. **Clear chat** removes this conversation, not your world or backups. On an older service that can’t confirm a stable account ID, the conversation lasts only for the session.

## Protect a solo world

Open **Premium → Cloud backups** with the world selected. Stop the server, add a label you’ll recognize and choose a key **before** uploading:

| Where can you restore? | What to keep |
| --- | --- |
| **This PC only** | Keep this PC’s SeedHost profile and its saved key. Signing in on another computer does not copy the key. |
| **Any PC · Use a passphrase** | Enter the same passphrase twice and store it separately. SeedHost can’t reset it. Make and test a portable copy before replacing or reinstalling this PC. |

Use **Cancel** while a transfer can still be stopped. If the connection fails near the end, check the list before retrying. For a restore, search by name or label, choose the game and select **Review restore**. Check the name, time, size and label, then choose **Restore to Library**. It adds a separate world; it doesn’t replace the current one.

**Back up after a clean stop** uses this PC’s key. **Automatic cleanup** starts at **Keep all**. Select a world, choose 1–30 automatic copies and choose **Save rule**. A rule applies on future successful backups, not when you save it. A replacement must fit and pass verification first. Manual, passphrase and older unmarked copies aren’t pruned. Only matching automatic copies for this account, world, game and PC key qualify. If there’s no room for a replacement, review older copies yourself or increase storage.

## Share a group world

**Storage by world** separates solo backups from group homes. Both use the owner’s 15 GB or 50 GB plan. Pending transfers reserve space. Returned copies and incomplete cleanup still count until storage confirms removal. A group home isn’t a downloadable solo backup.

For Minecraft Java groups, the owner can choose **Sharing → Group → Keep in SeedHost Cloud**. The current home must be reachable for the verified move. Cloud keeps the group address online and stores the world between hosts. A member still needs to run the game. Share the address shown in SeedHost, not a previous host’s address.

If Cloud Sync ends, the last host keeps new saves. Select the group world, use **Open Sharing** in its storage row, then **Move back to my PC**. If a transfer was interrupted, keep every copy until you know who holds the latest revision. The old address is released after a confirmed return. Cleanup of that cloud copy normally starts after **seven days**, not on the day the plan lapses. Moving back into Cloud doesn’t shorten that interval.

The availability of group hosting, the detailed inventory and automatic cleanup depends on the service version. For operators: [billing and backup checks](premium-deploy.md), [group homes](cloud-groups.md), [offline service recovery](service-recovery.md).
