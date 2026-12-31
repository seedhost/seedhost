import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { readServerProperties } from './server-properties.js';

function bindScope(text: string): string {
  const lines = text.split(/\r\n|\r|\n/);
  let scope = '';
  for (let i = 0; i < lines.length; i++) {
    let row = lines[i]!;
    if (/^[ \t\f]*[#!]/.test(row)) continue;
    while ((row.match(/\\+$/)?.[0].length ?? 0) % 2) {
      row = row.slice(0, -1);
      if (++i >= lines.length) break;
      row += lines[i]!.replace(/^[ \t\f]+/, '');
    }
    let start = 0; while (/[ \t\f]/.test(row[start] ?? '\0')) start++;
    let end = start;
    while (end < row.length) {
      if (row[end] === '\\') { end += 2; continue; }
      if (/[=: \t\f]/.test(row[end]!)) break;
      end++;
    }
    const key = readServerProperties('motd=' + row.slice(start, end)).motd;
    if (key === 'server-ip') scope = readServerProperties('motd' + row.slice(end)).motd ?? '';
  }
  return scope;
}

/** Preserve interface scope for discovered link-local addresses; explicit server-ip stays exact. */
export function deriveMinecraftProbeHosts(
  scope: string,
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  const addresses = Object.entries(interfaces).flatMap(([name, entries]) => (entries ?? []).map(entry => {
    const address = entry.address;
    // fe80::/10 needs a zone. Linux/libuv requires the interface name, not the numeric index.
    // Windows uses the reported numeric scope ID when available. Never duplicate an existing zone.
    if (!address.includes('%') && /^fe[89ab][0-9a-f]:/i.test(address)) {
      const zone = platform === 'win32' && typeof entry.scopeid === 'number' && entry.scopeid > 0 ? entry.scopeid : name;
      return `${address}%${zone}`;
    }
    return address;
  }));
  // Windows can permit wildcard binds beside an existing specific listener; retain every covered interface.
  return !scope || scope === '::' ? ['0.0.0.0', ...addresses]
    : scope === '0.0.0.0' ? ['0.0.0.0', ...addresses.filter(host => !host.includes(':'))] : [scope];
}

/** Something else on this PC has the world's port. Another port fixes it, unlike the other preflight errors. */
export class MinecraftPortBusy extends Error {
  constructor(readonly port: number, cause: unknown) {
    super(`Minecraft port ${port} is unavailable: another program on this PC has it. Press Start and Seed Hosting moves this world to a free port.`, { cause });
    this.name = 'MinecraftPortBusy';
  }
}

/** Whether this world could listen on `port` instead of its own. */
export async function minecraftPortFree(serverDir: string, port: number): Promise<boolean> {
  try { await preflightMinecraftPort(serverDir, port); return true; }
  catch (error) { if (error instanceof MinecraftPortBusy) return false; throw error; }
}

/** A bounded bind probe, never a service stop or a port reassignment. The child still handles races. */
export async function preflightMinecraftPort(serverDir: string, candidate?: number, approvedPort?: number): Promise<string> {
  const settings = () => readFile(path.join(serverDir, 'server.properties'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const text = await settings();
  const raw = candidate === undefined ? readServerProperties(text)['server-port'] ?? '25565' : String(candidate);
  if (!/^\d{1,5}$/.test(raw) || Number(raw) > 65535) throw new Error('Minecraft port configuration is invalid');
  // Parse bind scope with the same Java-properties decoder as the ordinary property editor.
  const scope = bindScope(text);
  const uniqueHosts = [...new Set(deriveMinecraftProbeHosts(scope))];
  const port = Number(raw);
  // Start checked tunnel reservations for this exact port. A different port being free is not enough.
  if (approvedPort !== undefined && (port || 25565) !== approvedPort) {
    throw new Error('The Minecraft port changed during startup. Check server.properties, then press Start again.');
  }
  const probeHost = (host: string): Promise<void> => new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', (error: NodeJS.ErrnoException) => {
      // Only a collision or reserved port (EACCES on Windows) can be fixed by moving this world.
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') return reject(new MinecraftPortBusy(port, error));
      if (error.code === 'EADDRNOTAVAIL' && host === scope) {
        return reject(new Error(`This PC doesn’t have the address ${host} any more, so the server can’t start on it. Clear “server-ip” in this world’s server.properties (Settings → Storage → Open folder), then press Start again.`, { cause: error }));
      }
      if (error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN') {
        return reject(new Error('Couldn’t look up this world’s “server-ip”. Check server.properties, then press Start again.', { cause: error }));
      }
      reject(new Error(`Couldn’t check Minecraft port ${port} (${error.code ?? 'network error'}). Check this PC’s network and try again.`, { cause: error }));
    });
    probe.listen({ port, host, exclusive: true }, () => {
      probe.close(error => error ? reject(error) : resolve());
    });
  });
  // Probe wildcard addresses sequentially first so they never collide with our own specific-interface probes,
  // then probe all distinct interface addresses in parallel.
  const wildcards = uniqueHosts.filter(host => host === '0.0.0.0' || host === '::');
  const specifics = uniqueHosts.filter(host => host !== '0.0.0.0' && host !== '::');
  for (const host of wildcards) await probeHost(host);
  // Finish every probe before reusing the port. Don't let one collision hide a different failure.
  const results = await Promise.allSettled(specifics.map(probeHost));
  const failures = results.filter(result => result.status === 'rejected');
  if (failures.length) throw (failures.find(f => !(f.reason instanceof MinecraftPortBusy)) ?? failures[0]!).reason;
  // The last probe may have waited on name resolution. Don't approve a route
  // that the JVM would no longer bind; unrelated properties can still change.
  if (approvedPort !== undefined) {
    const current = await settings();
    if ((readServerProperties(current)['server-port'] ?? '25565') !== raw || bindScope(current) !== scope) {
      throw new Error('The Minecraft port or address changed during startup. Check server.properties, then press Start again.');
    }
  }
  return scope;
}
