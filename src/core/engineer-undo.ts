import { createHash } from 'node:crypto';
import type { SavedServer } from './saved-state.js';
import { previewEditedFiles, readSnapshot, type SnapshotOptions, type SnapshotManifest } from './snapshots.js';

/** An in-memory receipt, never a renderer argument or a persisted authorization. */
export interface EngineerUndoPoint {
  id: string;
  serverDir: string;
  snapshotId: string;
  backupId: string;
  expectedFiles: string;
  profile: string;
}
export interface EngineerEdit {
  tool: string;
  plugin?: string;
  properties?: { before: string; after: string };
}
export interface EngineerRestoreGuard { point: EngineerUndoPoint; checkSession: () => void }

function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

function editedPath(tool: string, pluginName?: string): ((path: string) => boolean) | null {
  switch (tool) {
    case 'edit_server_property':
    case 'edit_server_properties_batch':
      // The managed text writer also rotates its own adjacent recovery files.
      return file => file === 'server.properties' || /^\.seedhost-backup-[a-f0-9-]{36}\.bak$/.test(file);
    case 'install_modrinth_mod':
    case 'remove_minecraft_mod':
    case 'update_all_mods': return file => file === 'seedhost-mods.json' || /^(?:mods|plugins|seedhost-client-mods)\/[^/]+\.jar$/i.test(file);
    case 'edit_rust_config': return file => file === 'seedhost-rust.json' || /^server\/[^/]+\/cfg\/server\.cfg$/.test(file);
    case 'edit_rust_plugin_config': return file => file === `oxide/config/${pluginName}.json`;
    case 'toggle_rust_plugin':
    case 'remove_rust_plugin': return file => file === `oxide/plugins/${pluginName}.cs` || file === `oxide/plugins-disabled/${pluginName}.cs`;
    case 'wipe_rust_map': return file => file === 'seedhost-rust.json' || /^server\/[^/]+\/(?:cfg\/server\.cfg|[^/]+\.(?:map|sav)(?:\.\d+)?|player\.blueprints[^/]*\.db)$/i.test(file);
    default: return null; // A console command, restart or player action has no safe implicit inverse.
  }
}

export async function captureUndoPoint(server: SavedServer, backupId: string, edit: EngineerEdit,
  options: SnapshotOptions): Promise<EngineerUndoPoint | null> {
  const changed = editedPath(edit.tool, edit.plugin);
  if (server.group || !changed) return null;
  const { id, serverDir, storeDir, snapshotId } = server;
  const before = await readSnapshot(storeDir, backupId);
  // Only the known effect may differ from the safety copy. In particular an intervening player save
  // must never become part of an authorized rollback, even if it landed during the edit itself.
  const files = await previewEditedFiles(serverDir, before, changed, options);
  if (!files) return null;
  if (edit.properties) {
    const hash = (rows: SnapshotManifest['files']) => rows.find(row => row.path === 'server.properties')?.hash;
    if (hash(before.files) !== edit.properties.before || hash(files) !== edit.properties.after) return null;
  }
  return { id, serverDir, snapshotId, backupId, expectedFiles: digest(files), profile: digest(server.profile) };
}

export function checkUndoTarget(guard: EngineerRestoreGuard, server: SavedServer | null, snapshotId: string, current?: SnapshotManifest): void {
  guard.checkSession();
  const { point } = guard;
  if (!server || server.group || server.id !== point.id || server.serverDir !== point.serverDir ||
      server.snapshotId !== point.snapshotId || snapshotId !== point.backupId || digest(server.profile) !== point.profile ||
      (current && digest(current.files) !== point.expectedFiles)) {
    throw new Error('This world changed after the fix. Undo stopped to protect your progress. Review Backups instead.');
  }
}
