# Seed Hosting 1.1.5

Stable release for Windows and Linux x64. Both portable builds are unsigned. This update fixes backups that failed while people were playing, and Rust servers. Everyone in a hosting group should update, including the PC that keeps the group online.

- **Backups while you play:** Backups of a running vanilla or Fabric server no longer fail while players explore. Minecraft keeps writing mob and villager data even when told to stop saving, and Seed Hosting gave up when it did.
- **Rust servers:** Stop no longer ends a Rust server unsaved on Windows when Seed Hosting has lost its connection to the server’s console. It reconnects, saves and then stops. If it can’t reconnect, the server keeps running and Seed Hosting tells you.
- **Rust in hosting groups:** Friends can start a Rust server that is shared with a group. Until now Start always failed with a message about Java.
- **Rust on Linux:** Rust servers now start on a PC that doesn’t have Steam, and a normal Stop is no longer reported as a crash. If 32-bit libraries are missing, Seed Hosting says which command installs them.
- **Rust automation:** **Stop when empty** and **Skip if empty** now work for Rust servers.

Backups are kept on the same PC as the world. Keep an independent copy of worlds that matter to you.
