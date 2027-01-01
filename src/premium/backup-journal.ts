import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CloudObjectStore } from './storage.js';

const writers = new Map<string | CloudObjectStore, Promise<void>>();

/** Queue workers sharing either resource. SQLite releases the cross-process
 * reservation on crash. A private bucket prefix must have one service root. */
export function backupWriter<T>(root: string, store: CloudObjectStore, work: () => Promise<T>): Promise<T> {
  const dir = path.resolve(root);
  const id = process.platform === 'win32' ? dir.toLowerCase() : dir;
  const run = Promise.all([writers.get(id), writers.get(store)]).then(async () => {
    const lock = new DatabaseSync(path.join(dir, 'backup-writer.sqlite'));
    try {
      lock.exec('BEGIN IMMEDIATE');
      return await work();
    } finally { lock.close(); }
  });
  const done = run.then(() => {}, () => {}).finally(() => {
    if (writers.get(id) === done) writers.delete(id);
    if (writers.get(store) === done) writers.delete(store);
  });
  writers.set(id, done);
  writers.set(store, done);
  return run;
}

export const PREFIX = 'backups/server-data/';
export const LATEST = `${PREFIX}latest.json`;
const JOURNAL = `${PREFIX}writes.json`;
const GRACE = 60 * 60_000;
const archive = /^backups\/server-data\/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[a-f0-9]{6}\.shb$/;
const validName = (name: unknown): name is string => typeof name === 'string' && archive.test(name);
const equal = (a: Buffer | null, b: Buffer | null) => a === null ? !b : !!b && a.equals(b);
const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const invalid = 'The backup journal or index is inconsistent. Check the backup storage and key before retrying.';

export interface Latest {
  version: 1; key: string; createdAt: number; contentSha256: string; bytes: number;
  history: string[]; cloudCatalog?: boolean; cloudDevice?: boolean; journal?: 1;
}
export interface Archive { name: string; bytes: number; hash: string; content: string }
interface Tracked extends Archive { created: number; retireAfter?: number }
interface State { version: 1; history: string[]; items: Tracked[]; pending?: Latest; before?: Latest }
interface Codec {
  encode: (state: State) => Buffer;
  decode: (raw: Buffer) => State;
  identify: (blob: Buffer) => string;
}

function validate(s: State) {
  const history = (v: string[]) => Array.isArray(v) && v.every(validName) && new Set(v).size === v.length;
  const digest = (v: string) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
  if (s.version !== 1 || !history(s.history) || !Array.isArray(s.items) || !history(s.items.map(i => i.name))) throw Error(invalid);
  const p = s.pending;
  if (p && (!history(p.history) || p.history.at(-1) !== p.key || s.history.includes(p.key)
    || !s.items.some(i => i.name === p.key && i.content === p.contentSha256 && i.bytes === p.bytes))) throw Error(invalid);
  for (const i of s.items) {
    if (!digest(i.hash) || !digest(i.content) || !Number.isSafeInteger(i.bytes) || i.bytes < 1 || !Number.isSafeInteger(i.created)
      || (i.retireAfter !== undefined && !Number.isSafeInteger(i.retireAfter))
      || (i.retireAfter === undefined) !== (s.history.includes(i.name) || p?.key === i.name)) throw Error(invalid);
  }
}

/** Deletion authority comes only from this sealed write-ahead record, never
 * from the absence of a name in latest.json or a listing of the bucket. */
export class BackupJournal {
  private state: State = { version: 1, history: [], items: [] };
  private recovered = false;
  private receipt: Buffer | null = null;
  private pointer: Buffer | null = null;

  constructor(private store: CloudObjectStore, private codec: Codec, private log?: (message: string) => void) {}

  async open(writer = false): Promise<Latest | null> {
    this.pointer = await this.store.getObject(LATEST);
    this.receipt = await this.store.getObject(JOURNAL);
    let latest: Latest | null;
    try { latest = this.pointer ? JSON.parse(this.pointer.toString('utf8')) : null; }
    catch { throw Error(invalid); }
    const history = Array.isArray(latest?.history) ? latest.history.filter(validName) : [];
    if (this.pointer && (!latest || latest.version !== 1 || !validName(latest.key)
      || history.at(-1) !== latest.key || new Set(history).size !== history.length)) throw Error(invalid);
    if (!this.receipt) {
      if (latest?.journal !== undefined) throw Error(invalid);
      // Upgrade a history from before journaling. Enroll only indexed, readable
      // service archives. Other files are never swept, even if they look old.
      this.state.history = history;
      for (const name of history) {
        const blob = await this.store.getObject(name);
        if (!blob) continue;
        let content: string;
        try { content = this.codec.identify(blob); }
        catch {
          if (latest?.key === name) throw Error('Check the backup key and the latest archive before upgrading its index.');
          this.log?.('An older archive could not be identified. Keep it for operator review.');
          continue;
        }
        this.state.items.push({ name, bytes: blob.length, content, hash: createHash('sha256').update(blob).digest('hex'), created: Date.now() });
      }
    } else {
      try { this.state = this.codec.decode(this.receipt); validate(this.state); }
      catch { throw Error(invalid); }
      const pending = this.state.pending;
      if (pending && this.pointer?.equals(Buffer.from(JSON.stringify(pending)))) {
        // A committed index with a lost response is not evidence of a complete
        // archive. Only a writer holding the reservation may repair the pointer.
        if (writer && !await this.intact(pending)) {
          return this.restoreBefore();
        }
        this.settle(pending);
        this.recovered = true;
      } else if (!same(history, this.state.history)) throw Error(invalid);
    }
    return latest;
  }

  private async guard() {
    if (!equal(this.pointer, await this.store.getObject(LATEST)) || !equal(this.receipt, await this.store.getObject(JOURNAL))) throw Error(invalid);
  }

  private async save() {
    validate(this.state);
    const raw = this.codec.encode(this.state);
    await this.guard();
    await this.store.putObject(JOURNAL, raw, 'application/json');
    if (!(await this.store.getObject(JOURNAL))?.equals(raw)) throw Error('Backup journal write was not verified. Check storage before retrying.');
    this.receipt = raw;
    await this.guard();
  }

  private async intact(point: Latest): Promise<boolean> {
    const item = this.state.items.find(i => i.name === point.key);
    return !!item && item.bytes === point.bytes && item.content === point.contentSha256
      && (await this.inspect(point.key))?.hash === item.hash;
  }

  // Repair only this journal's in-flight index, never an unrelated or newer
  // pointer. Leave the reservation pending: a crash on either side of this PUT
  // is recoverable, and the usual grace and byte checks still apply.
  private async restoreBefore(): Promise<Latest | null> {
    const prior = this.state.before;
    if (!prior && this.state.history.length === 0) {
      // First publication: retract only our own exact pending pointer. Leave
      // the object itself under the ordinary journal and grace-period rules.
      await this.guard();
      await this.store.deleteObject(LATEST);
      this.pointer = null;
      await this.guard();
      return null;
    }
    if (!prior || prior.key !== this.state.history.at(-1) || !same(prior.history, this.state.history)
        || !await this.intact(prior)) throw Error('Cannot verify the previous backup. Check storage before retrying.');
    const index = Buffer.from(JSON.stringify(prior));
    await this.guard();
    await this.store.putObject(LATEST, index, 'application/json');
    this.pointer = index;
    await this.guard();
    return prior;
  }

  private settle(published: Latest) {
    delete this.state.before;
    this.state.history = published.history;
    delete this.state.pending;
    for (const i of this.state.items) {
      if (!published.history.includes(i.name)) i.retireAfter ??= 0;
    }
  }

  private async inspect(name: string) {
    const stream = await this.store.openStream(name);
    if (!stream) return null;
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const part of stream) { hash.update(part); bytes += part.length; }
    return { bytes, hash: hash.digest('hex') };
  }

  /** Reuse exactly the verified ciphertext across retries (including lost PUT
   * acknowledgements). Superseded uploads get a full grace interval from intent. */
  async resume(content: string | null): Promise<Archive | undefined> {
    if (this.recovered) await this.save();
    const item = this.state.items.find(i => i.name === this.state.pending?.key);
    if (!item) return;
    if (item.content === content && (await this.inspect(item.name))?.hash === item.hash) return item;
    item.retireAfter = item.created + GRACE;
    delete this.state.before;
    delete this.state.pending;
    await this.save();
  }

  async reserve(item: Archive, keep: number, cloudCatalog: boolean, cloudDevice: boolean) {
    // Bound interrupted writes, even with constantly changing service records.
    if (this.state.items.filter(i => i.retireAfter !== undefined).length >= 2) {
      throw Error('Backup cleanup is pending. Wait for the grace period and check storage before retrying.');
    }
    const createdAt = Date.now();
    const { name, bytes, content } = item;
    if (await this.inspect(name)) throw Error('The new backup name is already in use. Retry to choose a new name.');
    const history = [...this.state.history, name].slice(-keep);
    this.state.items.push({ ...item, created: createdAt });
    if (this.pointer) this.state.before = JSON.parse(this.pointer.toString('utf8'));
    this.state.pending = { version: 1, journal: 1, key: name, bytes, contentSha256: content, createdAt, history, cloudCatalog, cloudDevice };
    await this.save(); // Before sending any archive bytes.
  }

  async publish(firstRevision?: string) {
    const next = this.state.pending!;
    const index = Buffer.from(JSON.stringify(next));
    await this.guard();
    await this.store.putObject(LATEST, index, 'application/json');
    if (!(await this.store.getObject(LATEST))?.equals(index)) throw Error('The server backup index could not be verified');
    this.pointer = index;
    // A newly created local archive was read back byte-for-byte between
    // these revision checks. Never rely on metadata for a rotation, for
    // settling an interrupted write, or for a provider without revisions.
    const sameFirst = firstRevision && !this.state.before && !this.state.history.length
      && await this.store.archiveRevision?.(next.key) === firstRevision;
    if (!sameFirst && !await this.intact(next)) {
      const prior = await this.restoreBefore();
      throw Error(prior ? 'The new server backup was lost or damaged. Restored the previous index. Check storage and retry.'
        : 'The new server backup was lost or damaged. Verify the archive storage before attempting recovery.');
    }
    this.settle(next);
    await this.save(); // Persist cleanup intent before retiring any old copy.
  }

  async reconcile(protectedCopy: () => Promise<boolean>, publishing = false) {
    const due = this.state.items.filter(i => i.retireAfter !== undefined && i.retireAfter <= Date.now());
    let changed = false;
    for (const item of due) {
      const { name } = item;
      if (this.state.history.includes(name) || this.state.pending?.history.includes(name)) throw Error(invalid);
      const actual = await this.inspect(name);
      if (actual) {
        if (actual.hash !== item.hash) {
          this.log?.('An old backup changed. Preserving it for operator review.');
          continue;
        }
        // Verify after inspecting the target. A reintroduced reference, lost
        // replacement, damaged file or read error leaves the intent durable.
        if (!await protectedCopy()) {
          if (publishing) throw Error('The new backup is no longer readable. Kept the previous archive. Check storage.');
          // On a first-ever publication outage there is no active index. An
          // older, expired attempt may yield to a later verified one, never
          // to an absent upload or a mere journal entry.
          const later = this.state.items.at(-1);
          if (this.pointer || !later || item === later || (await this.inspect(later.name))?.hash !== later.hash) continue;
        }
        await this.guard();
        try { await this.store.deleteObject(name); }
        catch { /* A missing acknowledgement is not proof of failure. Check below. */ }
        if (await this.inspect(name)) continue;
      }
      this.state.items = this.state.items.filter(i => i !== item);
      changed = true;
    }
    if (changed) await this.save();
    const bytes = this.state.items.reduce((n, i) => n + (i.retireAfter === undefined ? 0 : i.bytes), 0);
    if (bytes) this.log?.(`Backup cleanup pending (reserved: ${bytes} bytes). Check storage if this persists.`);
    return bytes;
  }

  /** Count actual storage separately from conservative reservations. Listing
   * never grants deletion authority. Providers without LIST can supply keys. */
  async inventory(additional: string[]) {
    const list = await this.store.listBackupArchives?.();
    const { history, items } = this.state;
    const known = new Set([...history, ...items.map(i => i.name)]);
    let archiveBytes = 0, untrackedBytes = 0, retainedBytes = 0, pendingBytes = 0;
    for (const name of new Set([...known, ...additional, ...(list ?? [])])) {
      if (!validName(name)) throw Error('Invalid inventory archive name');
      const bytes = (await this.inspect(name))?.bytes ?? 0;
      archiveBytes += bytes;
      if (!known.has(name)) untrackedBytes += bytes;
      if (history.includes(name)) retainedBytes += bytes;
      if (this.state.pending?.key === name) pendingBytes += bytes;
    }
    await this.guard();
    const cleanupBytes = archiveBytes - retainedBytes - pendingBytes - untrackedBytes;
    return { archiveBytes, retainedBytes, pendingBytes, cleanupBytes, untrackedBytes, listed: list !== undefined };
  }
}
