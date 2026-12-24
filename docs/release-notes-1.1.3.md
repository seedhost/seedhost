# Seed Hosting 1.1.3

Stable release for Windows and Linux x64. Both portable builds are unsigned. This is a reliability update: creating servers, installing modpacks, backups, hosting groups and shutting down. Everyone in a hosting group should update, including the PC that keeps the group online.

- **Security fix for old Minecraft versions:** Servers for Minecraft 1.7 to 1.18 now start with protection against the Log4Shell security hole, which the original server files for those versions still have. If you host one of these versions, update and restart the server.
- **Creating a server:** Many creations that used to fail now work: names with punctuation, brief file locks from antivirus software, a slow first start of Java, and older Vanilla and Forge versions. A failed attempt no longer leaves files behind, and versions that couldn’t load can be loaded again with **Try again**. Paper 1.20.4 no longer hangs when you press Stop.
- **Modpacks:** Popular Modrinth packs that were refused because of their file names, size or number of files now install. The mod check before Start no longer rejects several mod combinations that Fabric, Forge and NeoForge accept. Exported modpacks no longer make players install mods that Modrinth lists as server-only.
- **Mods:** You can add a mod when its library came with a modpack or was copied in by hand. **Update all** handles mods that depend on each other’s updates, a mod install that was cut off can be cleaned up with **Undo the last mod change**, and Undo never puts back mods made for a different Minecraft version.
- **Windows shutdown and closing:** If Windows shuts down or restarts while a server is running, Seed Hosting asks it to wait, saves the world, makes the final backup and then closes. Alt+F4 and closing from the taskbar now follow your close button setting.
- **Backups and moving servers:** One damaged backup file no longer blocks Stop or hides your older backups. Servers can be moved after a manual backup, and to drives formatted as exFAT. The backup made before **Reset world** is kept, and deleting one world no longer removes backups another world uses. Backup copies in another folder can be larger than 4 GB.
- **Importing a .zip:** Archives made on a Mac, with Windows Explorer or with Windows’ own `tar` open correctly, including accented names and a readme next to the server folder.
- **Hosting groups:**
  - Time the always-on PC spent switched off or asleep no longer counts against the PC that is hosting. Before, the group could take over a world somebody was still playing.
  - If the group does go on without your PC, you can stop and start again, and what was played only on your PC is kept as a backup named “Played here without the group”.
  - Start waits up to 15 minutes while the always-on PC saves and hands over a big world, instead of giving up after 90 seconds.
  - A hosting invitation reaches every PC your friend is signed in on.
- **Automation:** Changing or deleting a scheduled restart during its countdown cancels it. Scheduled restarts wait for a slow save, and a failed restart is tried again when automatic restart is on. A daily stop or restart that is more than two hours late because the PC was asleep is now skipped.
- **Public address:** **Try again** now fixes an address after a port change, a stopped playit agent or a short playit.gg problem, and an address you turned off on playit.gg says so.
- **Rust:** **Reset world** really wipes the map and keeps a backup first. Settings you are typing are no longer overwritten, Minecraft-only settings are hidden, players with emoji or very long names can be managed, and failed Steam downloads explain what to do.
- **Cloud backups and updates:** Deleting a cloud backup asks first, and the upload button names the right world. Pressing Update twice no longer starts two installers.

If Seed Hosting itself is ended while a server is running, you still need to choose **Confirm stopped & recover** the next time you open it. Keep an independent backup of worlds that matter to you.
