# World landscapes

The fifteen landscapes in `apps/desktop/worlds/` are captures of real Minecraft worlds: alpine, autumn, canyon, coast, desert, icebergs, icespikes, jungle, mangrove, mushroom, orchard, palegarden, redwood, rust and vista.

Each has five files:

| File | Use |
| --- | --- |
| `<scene>-day.webp`, `<scene>-night.webp` | Window-size stills. A stopped world is shown at night, a running one by day. |
| `thumb-<scene>-day.webp`, `thumb-<scene>-night.webp` | Cards and small pictures |
| `<scene>.webm` | Silent loop shown while the world runs and the window is in front. The still covers loading, reduced motion and inactive windows. |

## How they were made

Minecraft 26.3 on Fabric with Tectonic terrain, Voxy and Voxy SeedGen for distant land, and the Photon shader through Iris. The camera moved on a scripted path. The newer views were filmed only after SeedGen reported all land out to 288 chunks finished; alpine, coast, orchard and rust are earlier takes, kept once repeated shots stopped changing.

## Rights

These pictures show Minecraft and are not covered by the repository's [MIT license](../LICENSE). Their use follows the [Minecraft Usage Guidelines](https://www.minecraft.net/en-us/usage-guidelines). SeedHost is not affiliated with Mojang or Microsoft.

Run `node --test tests/world-scenes.test.mjs` to check that every file is present, distinct, the right shape and within its size limit.

## Game type logos

`apps/desktop/loader-icons/` holds the marks of Fabric, Paper, NeoForge, Forge and Rust, used only to name those projects. They belong to their owners. The Vanilla block is drawn for SeedHost.
