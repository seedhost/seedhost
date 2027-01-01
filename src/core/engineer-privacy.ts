import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { hasNoLinks } from './atomic-fs.js';

const HIDDEN = '[private]';
// Discard whole credential values, including spaces, comments and quoted values. Diagnostics are
// for the model, never the source of truth for writes. Filter before taking any excerpts.
const field = /(?:pass(?:word|phrase|wd)|secret|token|api[\s_-]*key|auth(?:orization)?|bearer|private[\s_-]*key|webhook|cookie|credential|level[\s_-]*seed|access[\s_-]*key|connection[\s_-]*string)/i;
const assignment = /((?:pass(?:word|phrase|wd)|secret|token|api[\s_-]*key|authorization|private[\s_-]*key|webhook|cookie|credential|level[\s_-]*seed|access[\s_-]*key|connection[\s_-]*string)[\w .-]{0,30}["']?\s*[:=]|\b(?:rcon\.password|bearer|password is|passphrase is|\/?login|\/?register)\s+).*/i;

export function privateField(name: string): boolean { return field.test(name); }

export function redactEngineerText(text: string): string {
  const safe = text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi, HIDDEN)
    .replace(/https?:\/\/\S+/gi, url => /[?@]|\/webhooks?\//i.test(url) ? HIDDEN : url)
    .replace(/\b(?:[sr]k_(?:test|live)_|sk-|gh[pousr]_|github_pat_)[\w-]{10,}/gi, HIDDEN)
    .replace(/(?:\b[a-z]:[\\/]|\/(?:home|Users)\/)[^\r\n"']+/gi, '[local path]');
  const lines = safe.split(/\r?\n/);
  let hiddenIndent: number | null = null;
  let continuation = false;
  return lines.map(line => {
    const indent = line.length - line.trimStart().length;
    if (continuation || (hiddenIndent !== null && (!line.trim() || indent > hiddenIndent))) {
      continuation = line.endsWith('\\');
      return HIDDEN;
    }
    hiddenIndent = null;
    if (!assignment.test(line)) return line;
    if (/:\s*[>|+-]*\s*$/.test(line)) hiddenIndent = indent;
    continuation = line.endsWith('\\');
    return line.replace(assignment, `$1${HIDDEN}`);
  }).join('\n');
}

/** Keep JSON structured so a hidden value cannot swallow another setting on the same line. */
export function diagnosticText(text: string, nested = false): { text: string; redacted: boolean } {
  if (/^\s*[{[]/.test(text)) {
    try {
      let redacted = false;
      const safe = JSON.stringify(JSON.parse(text), (key, value: unknown) => {
        if (field.test(key)) { redacted = true; return HIDDEN; }
        if (typeof value !== 'string') return value;
        const next = !nested && key === 'jsonContent' ? diagnosticText(value, true).text : redactEngineerText(value);
        if (next !== value) redacted = true;
        return next;
      });
      return { text: safe, redacted };
    } catch { /* console lines also begin with [ and are not JSON */ }
  }
  const safe = redactEngineerText(text);
  return { text: safe, redacted: safe !== text };
}

/** Read at most 64 KiB, even on servers that have been running for weeks. Skip a partial first line. */
export async function latestEngineerLog(serverDir: string, limit: number): Promise<string> {
  const file = path.join(serverDir, 'logs', 'latest.log');
  if (!await hasNoLinks(file)) return '';
  const before = await lstat(file);
  if (!before.isFile() || before.nlink !== 1) return '';
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || before.ino !== stat.ino || before.dev !== stat.dev) return '';
    const size = Math.min(64 * 1024, stat.size);
    const data = Buffer.alloc(size);
    const { bytesRead } = await handle.read(data, 0, size, stat.size - size);
    if (!await hasNoLinks(file)) return '';
    const lines = data.toString('utf8', 0, bytesRead).split(/\r?\n/);
    if (size !== stat.size) lines.shift();
    return redactEngineerText(lines.join('\n')).split('\n').slice(-limit).join('\n').slice(-8000);
  } finally { await handle.close(); }
}
