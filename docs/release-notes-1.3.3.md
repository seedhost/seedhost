# SeedHost 1.3.3

Stable release for Windows and Linux x64. Both downloads are unsigned.

This update improves signup and hosting invitations on unreliable connections, checks alternate mod versions, and refreshes Home and Profile.

Update every PC in your hosting group. Keep an independent backup before updating. **Disband & delete** removes the group’s copies and backups, including on offline PCs when they reconnect.

- Keep the Home join address and Copy button inside the single-world card, including long addresses.
- Try alternate mod and dependency versions on add and update, respecting version pins and update channels.
- Verify ownership before offering Disband & delete. Keep the world if the group cannot close safely.
- Retry an unacknowledged Minecraft stop once and allow extra time for active saves.
- Allow building at spawn in new worlds unless a modpack sets its own protection radius. Existing servers can turn off spawn protection in Server settings.
- Show the profile preview beside the editor and separate account settings. Explain Modrinth’s unpublished pack warning.
- Retry a dropped connection once before sending signup or login details and when reading hosting invitations. If a signup reply is lost, suggest logging in instead of submitting signup again.
- Wait out short Windows file locks when opening or saving the encrypted account session.
