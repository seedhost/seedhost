# SeedHost 1.3.2

Stable release for Windows and Linux x64. Both downloads are unsigned.

- **playit.gg cleanup:** Deleting the last managed server on this PC (or closing a hosting group) now requests removal of its empty playit.gg agent after its tunnels are removed, helping avoid hitting the playit.gg agent limit. SeedHost verifies the agent identity and refuses deletion if any tunnel remains; pending cleanup retries automatically.
- **Home layout:** Balanced centered rows for 1–8+ worlds, a redesigned spotlight card when you have a single server, and removal of the redundant **Import** buttons on Home (still available inside the Setup Guide, via `Ctrl+Shift+O`, Command Palette, or drag-and-drop).
- **Setup guide:** Refreshed stepper rail with progress track, clearer cards and icon badges across all five steps, **Save changes** grouped directly beneath the Memory slider, connected Multi-host group cards, and cleaner Done checklist.

Keep an independent backup of your worlds before updating.
