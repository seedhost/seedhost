import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { durableWriteFile, hasNoLinks, isOrdinaryFolder, syncDirectory } from './atomic-fs.js';
import type { AgentActionProposal, AgentUiMessage } from './agentic-helper.js';
import type { IdentityVault } from './identity-store.js';
import { redactEngineerText } from './engineer-privacy.js';

interface HistoryScope { owner: string; serverId: string; game: 'minecraft' | 'rust' }
type Guard = () => Promise<void>;
const MAX_TURNS = 24;
const MAX_PLAINTEXT = 176 * 1024;
const MAX_FILE = 256 * 1024;
const MAX_FILES = 128;
const LIMIT = 'Local conversation history is full. Clear another conversation on this PC first.';
const CHANGED = 'Conversation history changed or could not be verified. The existing file was kept.';
const digest = (input: string | Buffer) => createHash('sha256').update(input).digest('hex');
const validId = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);

function text(s: string, limit: number): string {
  if (typeof s !== 'string') throw new Error(CHANGED);
  const clean = redactEngineerText(s);
  return clean.length <= limit ? clean : clean.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, '') + '…';
}

/** Never store a command, plugin body, approval arguments, local path, edit target or Undo capability. */
function audit(p: AgentActionProposal, serverId: string): AgentActionProposal {
  if (p.serverId !== serverId || !validId(p.id) || !Number.isSafeInteger(p.createdAt) ||
      !['pending', 'expired', 'applied', 'undone', 'rejected', 'failed'].includes(p.status) ||
      !['safe', 'moderate', 'destructive'].includes(p.risk)) throw new Error(CHANGED);
  const privateChange = ['run_console_command', 'edit_rust_plugin_config'].includes(p.tool);
  return {
    id: p.id, serverId, serverName: text(p.serverName, 120), createdAt: p.createdAt,
    tool: text(p.tool, 64), title: text(p.title, 200), risk: p.risk, archived: true,
    status: p.status === 'pending' ? 'expired' : p.status,
    reason: privateChange ? '' : text(p.reason, 300), summary: privateChange ? '' : text(p.summary, 500),
    diffPreview: privateChange ? '' : text(p.diffPreview, 1400), args: {}, requiresStoppedServer: !!p.requiresStoppedServer,
    resultMessage: p.resultMessage && !privateChange ? text(p.resultMessage, 320) : null,
    ...(p.backupId && /^[0-9a-f]{64}$/.test(p.backupId) ? { backupId: p.backupId } : {}),
  };
}

function transcript(messages: AgentUiMessage[], serverId: string): AgentUiMessage[] {
  if (!Array.isArray(messages) || messages.length % 2) throw new Error(CHANGED);
  const saved: AgentUiMessage[] = [];
  let bytes = 2;
  for (let i = messages.length - 2; i >= 0 && saved.length < MAX_TURNS * 2; i -= 2) {
    const user = messages[i], reply = messages[i + 1];
    if (user?.role !== 'user' || reply?.role !== 'assistant' || !validId(user.id) || !validId(reply.id) ||
        !Number.isSafeInteger(user.timestamp) || !Number.isSafeInteger(reply.timestamp)) throw new Error(CHANGED);
    const pair: AgentUiMessage[] = [
      { id: user.id, timestamp: user.timestamp, role: 'user', content: text(user.content, 4000) },
      { id: reply.id, timestamp: reply.timestamp, role: 'assistant', content: text(reply.content, 6400),
        ...(reply.triage?.length ? { triage: reply.triage.slice(0, 4).map(row => ({
          label: text(row.label, 32), value: text(row.value, 180), attention: row.attention === true,
        })) } : {}),
        ...(reply.proposals?.length ? { proposals: reply.proposals.slice(-16).map(p => audit(p, serverId)) } : {}),
      },
    ];
    // Do not keep raw diagnostic tool output or shared conversation objects, even in a new record.
    bytes += Buffer.byteLength(JSON.stringify(pair));
    if (bytes > MAX_PLAINTEXT) {
      if (!saved.length) throw new Error(LIMIT);
      break;
    }
    saved.unshift(...pair);
  }
  return saved;
}

/** One local, authenticated envelope per account, game and server. The OS vault wraps a fresh data key;
 * the authenticated scope prevents a valid record for another account or world being substituted here. */
export class EngineerHistory {
  private readonly directory: string;
  private readonly file: string;
  private readonly binding: Buffer;
  private revision: string | null | undefined;

  constructor(root: string, private readonly vault: IdentityVault, private readonly scope: HistoryScope) {
    if (!/^[a-f0-9]{64}$/.test(scope.owner) || !/^[a-f0-9]{32}$/.test(scope.serverId) ||
        !['minecraft', 'rust'].includes(scope.game)) throw new Error(CHANGED);
    this.directory = path.join(root, 'engineer-history');
    this.binding = Buffer.from(JSON.stringify(['engineer-history-v1', scope.owner, scope.game, scope.serverId]));
    this.file = path.join(this.directory, digest(this.binding) + '.enc');
  }

  private seal(content: Buffer): Buffer {
    const key = randomBytes(32), nonce = randomBytes(12);
    try {
      const sealed = this.vault.encrypt(key.toString('hex'));
      if (!sealed.length || sealed.length > 65535) throw new Error(CHANGED);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(this.binding);
      const ciphertext = Buffer.concat([cipher.update(content), cipher.final()]);
      const header = Buffer.from('SEH1\0\0');
      header.writeUInt16BE(sealed.length, 4);
      return Buffer.concat([header, sealed, nonce, cipher.getAuthTag(), ciphertext]);
    } finally { key.fill(0); }
  }

  private unseal(bytes: Buffer): Buffer {
    if (bytes.length < 35 || bytes.length > MAX_FILE || bytes.toString('utf8', 0, 4) !== 'SEH1') throw new Error(CHANGED);
    const offset = 6 + bytes.readUInt16BE(4);
    if (offset <= 6 || offset + 28 >= bytes.length) throw new Error(CHANGED);
    const raw = this.vault.decrypt(bytes.subarray(6, offset));
    if (!/^[0-9a-f]{64}$/.test(raw)) throw new Error(CHANGED);
    const key = Buffer.from(raw, 'hex');
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(offset, offset + 12));
      decipher.setAAD(this.binding);
      decipher.setAuthTag(bytes.subarray(offset + 12, offset + 28));
      return Buffer.concat([decipher.update(bytes.subarray(offset + 28)), decipher.final()]);
    } finally { key.fill(0); }
  }

  private async current(): Promise<Buffer | null> {
    if (!await isOrdinaryFolder(this.directory)) throw new Error(CHANGED);
    const before = await lstat(this.file).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!before) return null;
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_FILE) throw new Error(CHANGED);
    const file = await open(this.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await file.stat();
      if (stat.ino !== before.ino || stat.dev !== before.dev || stat.nlink !== 1 || stat.size !== before.size ||
          !await hasNoLinks(this.file)) throw new Error(CHANGED);
      const bytes = Buffer.alloc(stat.size);
      if ((await file.read(bytes)).bytesRead !== stat.size || (await file.stat()).size !== stat.size) throw new Error(CHANGED);
      return bytes;
    } finally { await file.close(); }
  }

  async read(): Promise<AgentUiMessage[]> {
    this.revision = undefined;
    try {
      if (!await isOrdinaryFolder(path.dirname(this.directory))) throw new Error(CHANGED);
      await mkdir(this.directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      const bytes = await this.current();
      const saved = bytes ? transcript(JSON.parse(this.unseal(bytes).toString('utf8')), this.scope.serverId) : [];
      this.revision = bytes ? digest(bytes) : null;
      return saved;
    } catch { throw new Error(CHANGED); }
  }

  private async checkRevision(): Promise<void> {
    if (this.revision === undefined) throw new Error(CHANGED);
    const bytes = await this.current();
    if ((bytes ? digest(bytes) : null) !== this.revision) throw new Error(CHANGED);
  }

  async replace(messages: AgentUiMessage[], guard?: Guard): Promise<void> {
    await this.checkRevision();
    if (this.revision === null && (await readdir(this.directory)).filter(f => f.endsWith('.enc')).length >= MAX_FILES) {
      throw new Error(LIMIT);
    }
    const plain = Buffer.from(JSON.stringify(transcript(messages, this.scope.serverId)));
    const sealed = this.seal(plain);
    if (!this.unseal(sealed).equals(plain)) throw new Error(CHANGED);
    await durableWriteFile(this.file, sealed, { verify: true, beforeRename: async () => {
      await this.checkRevision();
      await guard?.();
    } });
    this.revision = digest(sealed);
  }

  async clear(guard?: Guard): Promise<void> {
    await this.checkRevision();
    await guard?.();
    if (this.revision === null) return;
    await unlink(this.file);
    await syncDirectory(this.directory);
    this.revision = null;
  }
}
