# Seed Hosting 1.1.4

Stable release for Windows and Linux x64. Both portable builds are unsigned. This update is about not losing progress and about friends being able to host. Everyone in a hosting group should update, including the PC that keeps the group online.

- **Backups while you play:** A running Minecraft server is now backed up every 2 hours without stopping it, and **Save backup** and backup schedules work while it runs. Turn this off with **Also back up while running** in Backups. Rust servers are still backed up when they stop.
- **More backups kept:** Seed Hosting keeps the last 5 backups of a world instead of 1, and you can choose up to 20. Worlds set to keep 1 move to 5 once with this update; change it back in Backups if you prefer. Backups now show when they were made.
- **Hosting groups:**
  - A friend can start the group’s world without setting up Java first. Seed Hosting finds or installs the right version.
  - Forge and NeoForge worlds can now be hosted by any member.
  - One damaged file on a PC no longer blocks handing the world over when another PC has a good copy.
  - Worlds with more than 65,536 files, for example with web map tiles, can be shared. If the group can’t take a world, it stays usable on your PC.
  - A group’s world that can’t start any more can be restored from **Backups** while nobody hosts it. The owner can do this, and members the owner lets reset the world.
  - An always-on PC no longer restarts a crashing world every 15 seconds. It waits longer each time and says so.
- **Creating and importing servers:** Creating a server no longer asks for a download folder. Servers work when your Windows user name has letters such as Cyrillic or Chinese. An imported Paper server whose file is called `server.jar` stops normally instead of hanging.
- **Cloud Sync:** Every backup that uploads can be restored, including very large worlds, and a restored world keeps its name and is ready to start. Slow uploads no longer stop after 5 minutes, and a failed automatic upload is reported.
- **Account and Premium:** Changing your username keeps your Premium plan, cloud backups and cloud groups, and nobody else can take your old name. A payment page that failed to open no longer blocks the next try.
- **Agentic Helper:** Long chats keep working. If a fix fails after the server was stopped for it, the server starts again.
- **Move data:** Your account, friends, groups and Premium are there right after the move.
- **Ubuntu 23.10 and newer:** If the system blocks Seed Hosting from opening, the launcher now explains it and gives the one command that allows it.

Backups are kept on the same PC as the world. Keep an independent copy of worlds that matter to you.
