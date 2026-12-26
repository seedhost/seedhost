import { open } from 'node:fs/promises';
import path from 'node:path';
import { centralDirectory, entryData, withFileSource } from './fabric-loader.js';
import type { ModLoader } from './modrinth.js';
import { modsDirectory } from './mods.js';

/*
 * Far terrain: nobody plays without its mods. (Voice chat has its own switch for this, `force_voice_chat`, see
 * voice-chat.ts.) SeedGen has none, but a player's SeedGen introduces itself on joining and the server's copy logs the
 * answer, whether or not their other terrain mods match. A player it says nothing about does not have it.
 * Distant Horizons never tells the server's log who has it, so a player with SeedGen alone is not noticed.
 */

/** A slow PC reads all of its mods' world generation data before SeedGen answers. */
export const TERRAIN_JOIN_WAIT_MS = 30_000;
const KICK_REASON = 'This server needs the Distant Horizons and SeedGen mods. Ask the owner for the client pack.';

// Anchored to the log's own [time] [thread/LEVEL]: header, so nothing written in chat can pass for one of these lines.
const HEADER = String.raw`^\s*(?:\[[^\]]*\]\s*)+:\s+`;
const NAME = String.raw`([.*]?[A-Za-z0-9_]{1,16})`;
const JOINED = new RegExp(`${HEADER}(?:System chat: )?${NAME} (?:\\(formerly known as [^)]*\\) )?joined the game\\s*$`);
const LEFT = new RegExp(`${HEADER}(?:System chat: )?${NAME} left the game\\s*$`);
const HAS_SEEDGEN = new RegExp(`${HEADER}Seed Renderer (?:is not sharing this world with ${NAME}: |shared this world's seed and type for \\d+ dimension\\(s\\) with ${NAME}, |could not answer ${NAME}: )`);
/** The same lines as SeedGen's own code holds them. */
const LOG_TEXTS = ['Seed Renderer is not sharing this world with {}: ', "Seed Renderer shared this world's seed and type for {} dimension(s) with {}, ", 'Seed Renderer could not answer {}: '];

export interface TerrainCheck { enforced: boolean; detail: string | null }

/** Whether SeedGen will say who has it. Without that certainty nobody is turned away: it would be everybody. */
export async function terrainCheck(serverDir: string, loader: ModLoader | null, seedgen: string | null): Promise<TerrainCheck> {
  const no = (detail: string): TerrainCheck => ({ enforced: false, detail });
  if (!seedgen) return no('SeedGen’s file was not found.');
  const speaks = await withFileSource(path.join(modsDirectory(serverDir, 'server', loader), seedgen), async (source) => {
    const entry = (await centralDirectory(source)).get('mobius/seedrenderer/net/SeedSharing.class');
    if (!entry) return false;
    const code = await entryData(source, entry, 4 * 1024 * 1024);
    return LOG_TEXTS.every((text) => code.includes(text));
  }).catch(() => false);
  if (!speaks) return no('This SeedGen version doesn’t report who has it.');
  let settings: { enabled?: unknown; shareSeedWithClients?: unknown } | null = null;
  try {
    const handle = await open(path.join(serverDir, 'config', 'seedgen.json'), 'r');
    try { if ((await handle.stat()).size <= 1024 * 1024) settings = JSON.parse(await handle.readFile('utf8')); } finally { await handle.close(); }
  } catch { /* no file yet, or one SeedGen replaces: both mean its defaults, which are on */ }
  if (settings?.enabled === false || settings?.shareSeedWithClients === false) return no('SeedGen is set not to share with players in config/seedgen.json.');
  return { enforced: true, detail: null };
}

export class TerrainGate {
  private readonly waiting = new Map<string, NodeJS.Timeout>();
  private readonly seen = new Set<string>();
  constructor(private readonly options: { kick(command: string, name: string): void; waitMs?: number }) {}

  ingestLine(line: string): void {
    if (line.length > 4096) return;
    const has = HAS_SEEDGEN.exec(line), name = has ? has[1] ?? has[2] ?? has[3] : undefined;
    if (name) { this.seen.add(name.toLowerCase()); this.stopWaiting(name); return; }
    const joined = JOINED.exec(line)?.[1];
    if (joined) {
      this.stopWaiting(joined);
      if (this.seen.has(joined.toLowerCase())) return;
      this.waiting.set(joined.toLowerCase(), setTimeout(() => {
        this.waiting.delete(joined.toLowerCase());
        this.options.kick(`kick ${joined} ${KICK_REASON}`, joined);
      }, this.options.waitMs ?? TERRAIN_JOIN_WAIT_MS));
      return;
    }
    const left = LEFT.exec(line)?.[1];
    if (left) { this.stopWaiting(left); this.seen.delete(left.toLowerCase()); }
  }

  close(): void { for (const timer of this.waiting.values()) clearTimeout(timer); this.waiting.clear(); this.seen.clear(); }
  private stopWaiting(name: string): void { clearTimeout(this.waiting.get(name.toLowerCase())); this.waiting.delete(name.toLowerCase()); }
}
