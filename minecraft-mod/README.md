# SeedHost World Sharing

A small Fabric client mod that adds one button to the singleplayer pause menu: **Keep going with friends...**
It saves and closes the world, then hands it to the free [SeedHost](https://seedhost.org) desktop app, which makes a
server from a copy. Friends can join it and take turns hosting it.

- Minecraft 26.3 or newer, Fabric Loader 0.19 or newer, Fabric API, Java 25.
- Needs the SeedHost app, version 1.1.7 or newer, on Windows or Linux x64.
- Only the person sharing the world needs the mod.

## How it talks to the app

The mod writes one small file to the app's `world-handoff` folder: the world's folder, name, Minecraft version, game
mode, difficulty and the paths of loaded mods a server could use. It then opens `seedhost://import-world?id=...`. The
link holds only the file's id, never a path. The mod sends nothing over the network. The app only reads the save.

## Build and test

Needs a Java 25 JDK.

```sh
./gradlew build              # build/libs/seedhost-fabric-<version>.jar
./gradlew runClientGameTest  # opens a real Minecraft client and presses the button
./gradlew runClientGameTest -Pminecraft_version=26.4.1 -Pfabric_api_version=0.170.1+26.4.1
```

MIT licensed. Most of this mod's code was written with AI assistance.
