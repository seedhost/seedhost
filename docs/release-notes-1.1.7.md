# Seed Hosting 1.1.7

Stable release for Windows and Linux x64. Both portable builds are unsigned. This update adds voice chat and far terrain as one switch each, lets you turn a singleplayer world into a server from inside Minecraft, and tidies up the world and Premium pages. Everyone in a hosting group should update, including the PC that keeps the group online.

- **Voice chat:** A new switch on Overview and in Server settings adds Simple Voice Chat and gives it a public address, so friends outside your network can hear each other. It also works for servers that already have the mod. Seed Hosting checks that the address answers and tells you if it doesn’t. In a hosting group the address stays the same whoever hosts. If a PC keeps your group online, update Seed Hosting there too.
- **Far terrain:** Another switch adds Distant Horizons and its SeedGen add-on, for the server and for the client pack your friends get. Seed Hosting picks versions that work together: SeedGen 0.9.1 breaks with Distant Horizons 3.4 and newer, and mod updates now respect that.
- **Before you turn them on:** Both switches first tell you which mods your friends need. Friends without the mods can still join. If your client pack lacks one of these mods, one button adds it.
- **Bring a singleplayer world over from Minecraft:** The new SeedHost World Sharing mod for Fabric adds a **Keep going with friends...** button to the singleplayer pause menu. Seed Hosting makes a server from a copy of that world, with its builds, inventories, game mode, difficulty and the mods a server can run. The singleplayer world is only read, never changed. The mod itself isn’t available to download yet. It will come to CurseForge separately.
- **Reset world:** Now at the top right of each world’s page instead of at the bottom of Settings. It replaces **Refresh data**, because the page refreshes by itself.
- **Overview:** The last console line and **Technical details** are gone. The console has its own tab, and folder locations are in **Settings → Storage**. The page now fits the window instead of scrolling. Voice chat and Far terrain sit in its Performance section.
- **Agentic Server Engineer:** The new name for the Agentic Helper. With the add-on it has its own tab under Home and Friends. The button at the top of the window is gone.
- **Premium:** The page is simpler and fits on one screen. Cloud backups open from their own button there if you have Cloud Sync. The Premium button no longer says **Optional**.
- **Keep in SeedHost Cloud:** No longer shown for a group that one of your PCs already keeps online.
- **Mods tab:** Installed mods are now one row you open when you need it, so the Modrinth search stays in view.
- **Mods for players:** When a mod your players get needs another mod, that one is now added for them too, even if Modrinth lists it as server-only. Before, friends’ games could refuse to start (Tectonic without Lithostitched, for example).
- **Setup guide:** Rust is now a game type under **Create a new world** instead of a separate first choice. Purpur is no longer offered there. Existing Purpur servers keep working.
- **Hardcore:** Turning it on now locks the game mode to Survival as well as the difficulty to Hard.
- **Rust servers:** New public addresses work again. playit now wants to know what each address is for, and refused the old request.

Backups are kept on the same PC as the world. Keep an independent copy of worlds that matter to you.
