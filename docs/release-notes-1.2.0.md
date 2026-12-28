# SeedHost 1.2.0

Stable release for Windows and Linux x64. The downloads are unsigned. This update puts your mods into your Minecraft launcher for you, makes Optimize go much further, and stops banners from piling up. PCs on 1.1.9 and 1.2.0 can share a hosting group.

- **Add to launcher:** A new button in **Mods → Installed mods** replaces the .mrpack export. Pick a launcher and SeedHost adds this world’s mods there as a new instance, with your server’s photo. Nothing already in the launcher changes.
  - **Prism Launcher** and **Minecraft Launcher:** Ready to play. The Minecraft Launcher takes Fabric and Quilt packs, and has to be closed while SeedHost adds one.
  - **Modrinth App:** Opens and installs the pack.
  - **CurseForge:** SeedHost saves a file that you import there. CurseForge can’t show the server’s photo.
  - **For a friend:** **Save as a file** still makes a `.mrpack` to send.
- **Optimize, for the server:** It now measures the longest freeze as well as the tick time, and picks Java settings for this PC’s memory and processor. On our test server the longest freeze went from 126 ms to under 1 ms. View distance only gets shorter if the server is still slow after everything else. Clumps joins the performance mods, and faster redstone is there if you want it.
- **Optimize, for players:** On Fabric, Quilt, Forge and NeoForge servers it also adds performance mods and the MakeUp Ultra Fast shader to the client pack, where there are versions that work together. Press **K** in the game to turn the shader off or on. Friends can still join without any of it.
- **Shaders with Far terrain:** They now work together. SeedGen could crash the game with a shader on, so packs with shaders leave it out. The server keeps it and sends players the far terrain.
- **Already optimized?** Run Optimize again to add what’s new. Undo still goes back to how the world was before the first time.
- **Banners:** They leave by themselves once you have had time to read them, and wait while you point at one. At most two show at once. Anything you missed stays unread in the bell.

Backups are kept on the same PC as the world. Keep an independent copy of worlds that matter to you.
