# Seed Hosting 1.1.6

Stable release for Windows and Linux x64. Both portable builds are unsigned. This update smooths out the first hour with the app and fixes the remaining problems from our review. Everyone in a hosting group should update, including the PC that keeps the group online.

- **Your first server:** If a server can’t be created because you’re offline, the message says so. The setup guide’s last button opens your server’s page, where Start is. Vanilla worlds show their Minecraft version.
- **After a power cut:** Start tells you to use **Confirm stopped & recover** instead of showing an ownership error.
- **Importing a server:** If a folder holds several server files, Seed Hosting uses the one your start script runs, or else the newest.
- **Forgotten password:** New accounts get a recovery code that can set a new password. If you already have an account, open **Profile** and choose **Get a recovery code**. Signing in on a ninth PC now works: the PC that signed in longest ago is signed out.
- **Quilt modpacks:** Packs made for Quilt now run on Quilt instead of Fabric, and stay on it when you switch Minecraft versions.
- **Playing with friends:** Resource packs, shaders and settings that a modpack has only for players are now included when you export the client pack. Its instructions name the Minecraft version, the mod loader and your server’s address.
- **Hosting groups:**
  - If a PC loses contact while its server starts and the group carries on without it, that PC notices when it is back online. It warns the players, stops its copy once they leave and keeps their progress as a backup.
  - A friend’s Start waits while the always-on PC stores a big world, instead of failing after 90 seconds.
  - A group address that couldn’t start keeps trying while the server runs.
  - If Quit is refused, the groups this PC keeps online come back.
  - If a server crashes right after it starts, the group gets the world back. It could stay locked as “hosting” on that PC.
- **When something breaks:** If the window crashes, a running server stays on and you can open the window again. If the file with your server list is damaged, the last good copy is used. Dismissed notices stay away and no longer hide the ones behind them.
- **Linux:** If your PC has no keyring, the message says which package to install.

Backups are kept on the same PC as the world. Keep an independent copy of worlds that matter to you.
