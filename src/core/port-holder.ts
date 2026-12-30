import { execFile } from 'node:child_process';
import { readFile, readdir, readlink } from 'node:fs/promises';
import { processImageName } from './process-image.js';

/** The program listening on a TCP port of this PC. `cwd` is known on Linux only. */
export interface PortHolder { pid: number; name: string; cwd: string | null }

/** `netstat -ano` prints the state in the system's language; a listening row is one whose foreign port is 0. */
export function windowsListenerPid(output: string, port: number): number | null {
  for (const line of output.split(/\r?\n/)) {
    const row = /^\s*TCP\s+\S+:(\d+)\s+\S+:0\s+.*?(\d+)\s*$/.exec(line);
    if (row && Number(row[1]) === port && Number(row[2]) > 0) return Number(row[2]);
  }
  return null;
}

/** Socket inodes listening on `port` in a /proc/net/tcp or tcp6 table (state 0A). */
export function linuxListenerInodes(table: string, port: number): string[] {
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  return table.split('\n').flatMap(line => {
    const columns = line.trim().split(/\s+/);
    return columns[1]?.endsWith(`:${hex}`) && columns[3] === '0A' && columns[9] ? [columns[9]] : [];
  });
}

/** The systemd service a process belongs to, or null for an ordinary program. */
export function serviceUnit(cgroup: string): string | null {
  const last = cgroup.trim().split('\n').at(-1)?.split('/').at(-1) ?? '';
  return last.endsWith('.service') && !last.startsWith('user@') ? last.slice(0, -'.service'.length) || null : null;
}

/** A program's file name as something to show a person. */
export function holderName(image: string): string {
  const name = image.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\.exe$/i, '').trim().slice(0, 60);
  if (/^javaw?$/i.test(name)) return 'another Java program';
  return name === 'System' ? 'Windows' : name;
}

async function linuxListenerPid(port: number): Promise<number | null> {
  const tables = await Promise.all(['tcp', 'tcp6'].map(name => readFile(`/proc/net/${name}`, 'utf8').catch(() => '')));
  const sockets = new Set(tables.flatMap(table => linuxListenerInodes(table, port)).map(inode => `socket:[${inode}]`));
  if (!sockets.size) return null;
  for (const pid of (await readdir('/proc')).filter(name => /^\d+$/.test(name))) {
    // Another user's process can't be read: it stays unnamed.
    for (const fd of await readdir(`/proc/${pid}/fd`).catch(() => [] as string[])) {
      if (sockets.has(await readlink(`/proc/${pid}/fd/${fd}`).catch(() => ''))) return Number(pid);
    }
  }
  return null;
}

/** Who listens on this TCP port, or null when nobody does or this PC won't say. Never throws. */
export async function findPortHolder(port: number): Promise<PortHolder | null> {
  try {
    if (process.platform === 'win32') {
      const output = await new Promise<string>(resolve => {
        execFile('netstat', ['-ano'], { windowsHide: true, timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => resolve(error ? '' : String(stdout)));
      });
      const pid = windowsListenerPid(output, port);
      const image = pid === null ? null : await processImageName(pid);
      return pid === null || !image ? null : { pid, name: holderName(image), cwd: null };
    }
    if (process.platform === 'linux') {
      const pid = await linuxListenerPid(port);
      if (pid === null) return null;
      const unit = serviceUnit(await readFile(`/proc/${pid}/cgroup`, 'utf8').catch(() => ''));
      const name = unit ? holderName(unit) : holderName(await processImageName(pid) ?? '');
      return name ? { pid, name, cwd: await readlink(`/proc/${pid}/cwd`).catch(() => null) } : null;
    }
  } catch { /* A name is a courtesy: the Start goes on without it. */ }
  return null;
}
