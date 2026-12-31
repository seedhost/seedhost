# SeedHost 1.3.4

Stable release for Windows and Linux x64. Both downloads are unsigned.

This update focuses on reliability: protecting worlds during hand-offs, backups and restores, and making SeedHost easier to recover when something is interrupted.

Update every PC in your hosting group. Keep an independent backup before updating.

**Worlds, backups and storage**

- Check what the other PC actually received when a hand-off is interrupted, so a lost reply can’t leave two PCs able to change the same world.
- Let a friend retry a first download that was interrupted just before it finished.
- Stop a restore if the selected world changes, and report a failure if the restored world can’t be saved.
- Verify copies before removing originals when moving storage or freeing space, and leave files added after the scan alone.
- Rust wipes are validated and confirmed first. Wipe files stay until the save and library updates succeed. Minecraft resets leave unrelated maps alone.
- Backups made while the server runs update the last-backup time and copy to your other drive. Scheduled backups follow your default limit.

**Hosting and addresses**

- Recheck players, the running server and its port before an automatic stop or restart.
- New worlds get their own playit approval and one game tunnel each. Voice chat and Bedrock still add a UDP tunnel when enabled.
- Remove outdated Java, Bedrock and voice addresses after the host or port changes.
- Recognize a world that is already running elsewhere on this PC, even on a new port.

**Mods, plugins and launchers**

- Mod updates, plugin changes and **Undo** leave unrelated files and your current Java settings alone.
- Respect mods that players disabled or removed in their launcher.
- Remove deleted worlds from linked launcher server lists without deleting the instance.
- Optimize and Far terrain use Photon with the same lighter preset. Run Optimize again to switch an untouched MakeUp pack.

**Setup, accounts and Premium**

- Show version choices without waiting for the Java search.
- Keep notifications, console drafts, settings and keyboard focus on the right world or invitation while the page refreshes.
- Clear the previous account’s details as soon as you switch accounts.
- Cancel Agentic Server Engineer changes if the world has changed since you reviewed them.
- Capture the latest saved changes in cloud uploads, and keep the backup until the upload finishes.
- Fix clipped text and overlapping buttons in small or zoomed windows.

**Known issues**

- If you send a world directly to a friend and the connection drops while they decline, the world can stay locked on your PC even if they decline again. Ask them to accept it **on the same PC**, then send it back. Don’t delete either copy.
- Turning off invitations by members can also stop an invitation the owner already sent. Send a new one.
- “Press Start” can stay on screen for a few seconds after a newly imported server is already running.
