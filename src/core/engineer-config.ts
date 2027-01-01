import type { SeedHostApplication } from './application.js';
import { rustEvidence } from './engineer-diagnostics.js';
import { diagnosticText, privateField } from './engineer-privacy.js';
import { diagnosticServerProperties } from './server-properties.js';

type World = NonNullable<Awaited<ReturnType<SeedHostApplication['getState']>>['server']>;

const MINECRAFT = new Set([
  'server.properties', 'ops.json', 'whitelist.json', 'bukkit.yml', 'spigot.yml', 'purpur.yml', 'paper.yml',
  'config/paper-global.yml', 'config/paper-world-defaults.yml', 'fabric-server-launcher.properties',
  'config/lithium.properties', 'config/ferritecore.mixin.properties', 'config/c2me.toml', 'config/fml.toml',
  'config/neoforge-common.toml', 'config/forge-common.toml', 'defaultconfigs/neoforge-server.toml',
  'defaultconfigs/forge-server.toml', 'world/serverconfig/neoforge-server.toml', 'world/serverconfig/forge-server.toml',
]);
export const CONFIG_HELP = `Inspect one bounded file. Minecraft: ${[...MINECRAFT].join(', ')}. Rust: server.cfg, seedhost-rust.json or oxide/config/<Plugin>.json. Player lists report counts only.`;

// Only small scalar tuning values. Never forward comments, arbitrary quoted strings, a
// continuation of a private value or contents of a multiline TOML string as a second option.
function tuningOptions(text: string) {
  const rows: string[] = [];
  let section = '', multiline = '', continuation = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (multiline) {
      if (line === multiline) multiline = '';
      continue;
    }
    const skip = continuation;
    continuation = line.endsWith('\\');
    if (skip || continuation || !line || /^[#!]/.test(line)) continue;
    const delimiter = /"{3}|'{3}/.exec(line)?.[0];
    if (delimiter) { multiline = delimiter; continue; }
    if (line.startsWith('[')) {
      section = /^\[([\w.-]{1,96})\]\s*(?:#.*)?$/.exec(line)?.[1] ?? 'private-key';
      continue;
    }
    const pair = /^([\w.-]{1,96})\s*[:=]\s*(true|false|-?\d{1,9}(?:\.\d{1,6})?|["']default["'])\s*(?:#.*)?$/i.exec(line);
    if (!pair || privateField(section) || privateField(pair[1]!)) continue;
    rows.push(`${section ? section + '.' : ''}${pair[1]} = ${pair[2]}`);
    if (rows.length === 160) break;
  }
  return rows.join('\n') || '(no shareable tuning values)';
}

export async function inspectConfig(app: SeedHostApplication, server: World, requested: unknown): Promise<string> {
  const file = String(requested ?? '').trim().replaceAll('\\', '/');
  if (!file || file.includes('..')) throw new Error('Invalid config filename');
  const denied = 'This file is not permitted by the safe config allowlist.';
  const read = async (relative: string) => {
    const result = await app.readServerFile(server.id, relative, { diagnostic: true }).catch(() => null);
    if (!result) throw new Error('Could not verify the config file. Check its name, links and size (256 KiB maximum).');
    return result.text;
  };
  if (server.game === 'rust') {
    if (file === 'seedhost-rust.json') return JSON.stringify(rustEvidence(server));
    if (file === 'server.cfg') {
      const identity = server.rust?.config?.identity;
      if (!identity || !/^[a-z\d_-]{1,32}$/i.test(identity)) throw new Error('Could not verify the Rust identity.');
      const text = await read(`server/${identity}/cfg/server.cfg`);
      return text.split(/\r?\n/).map(line => line.trim())
        .filter(line => /^server\.(?:maxplayers|worldsize|saveinterval|tickrate|pve|fps|stability)\s+"?(?:\d{1,9}|true|false)"?$/i.test(line))
        .slice(-80).join('\n') || '(no shareable server.cfg settings)';
    }
    if (!/^oxide\/config\/[a-z\d_-]{1,64}\.json$/i.test(file)) throw new Error(denied);
    const text = await read(file);
    try { JSON.parse(text); } catch { throw new Error('Invalid plugin JSON. Check it locally.'); }
    return diagnosticText(text).text.slice(0, 8000);
  }
  if (!MINECRAFT.has(file)) throw new Error(denied);
  const text = await read(file);
  if (file.endsWith('.json')) {
    const list: unknown = JSON.parse(text);
    if (!Array.isArray(list)) throw new Error('Invalid player list');
    return JSON.stringify({ entries: list.length });
  }
  if (file === 'server.properties') return diagnosticServerProperties(text).slice(0, 8000);
  if (file === 'fabric-server-launcher.properties') {
    const name = /^serverJar\s*=\s*([\w.-]{1,128}\.jar)\s*$/im.exec(text)?.[1];
    return name ? `serverJar=${name}` : '(no simple server jar name)';
  }
  if (file.endsWith('.properties') || file.endsWith('.toml')) return tuningOptions(text).slice(0, 8000);
  return diagnosticText(text).text.slice(0, 8000);
}
