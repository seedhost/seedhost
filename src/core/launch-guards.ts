import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { durableWriteFile } from './atomic-fs.js';
import { centralDirectory, entryData, withFileSource } from './fabric-loader.js';

/** The logging setup SeedHost writes for old servers; rewritten on each launch and kept out of backups. */
export const LOG_CONFIG_FILE = 'seedhost-log4j2.xml';

/**
 * Mojang's published fix for Log4Shell (CVE-2021-44228) on dedicated servers, which never reached the old server jars:
 * a logging config for 1.7–1.16.5, a flag for 1.17–1.18. The Log4j of Minecraft 1.7–1.11.2 cannot switch lookups off,
 * so lines holding one are dropped; later versions print them as plain text. CraftBukkit, Spigot and old Paper remove
 * the ordinary console output and print only what reaches the queue named TerminalConsole, so it has to be here.
 * https://www.minecraft.net/en-us/article/important-message--security-vulnerability-java-edition
 */
function logConfig(dropLookups: boolean): string {
  const msg = dropLookups ? '%msg' : '%msg{nolookups}';
  return `<?xml version="1.0" encoding="UTF-8"?>
<Configuration status="WARN" packages="com.mojang.util">
    <Appenders>
        <Console name="SysOut" target="SYSTEM_OUT">
            <PatternLayout pattern="[%d{HH:mm:ss}] [%t/%level]: ${msg}%n" />
        </Console>
        <Queue name="TerminalConsole">
            <PatternLayout pattern="[%d{HH:mm:ss} %level]: ${msg}%n" />
        </Queue>
        <RollingRandomAccessFile name="File" fileName="logs/latest.log" filePattern="logs/%d{yyyy-MM-dd}-%i.log.gz">
            <PatternLayout pattern="[%d{HH:mm:ss}] [%t/%level]: ${msg}%n" />
            <Policies>
                <TimeBasedTriggeringPolicy />
                <OnStartupTriggeringPolicy />
            </Policies>
        </RollingRandomAccessFile>
    </Appenders>
    <Loggers>
        <Root level="info">
            <filters>
                <MarkerFilter marker="NETWORK_PACKETS" onMatch="DENY" onMismatch="NEUTRAL" />${dropLookups ? `
                <RegexFilter regex=".*\\$\\{[^}]*\\}.*" onMatch="DENY" onMismatch="NEUTRAL"/>` : ''}
            </filters>
            <AppenderRef ref="SysOut"/>
            <AppenderRef ref="File"/>
            <AppenderRef ref="TerminalConsole" level="info"/>
        </Root>
    </Loggers>
</Configuration>
`;
}

type LogGuard = 'drop-lookups' | 'plain-messages' | 'flag' | null;
const minorOf = (gameVersion: string | null | undefined): number | null => {
  const match = /^1\.(\d+)(?:\.|$)/.exec(gameVersion ?? '');
  return match ? Number(match[1]) : null;
};

/** Log4j 2.15 stopped expanding lookups, 2.10 has the switch, 2.7 the `{nolookups}` pattern; older ones need the filter. */
function guardForLog4j(version: string | undefined): LogGuard {
  const minor = Number(/^2\.(\d+)/.exec(version ?? '')?.[1] ?? 0);
  return minor >= 15 ? null : minor >= 10 ? 'flag' : minor >= 7 ? 'plain-messages' : 'drop-lookups';
}
const guardForMinecraft = (minor: number): LogGuard => minor >= 17 ? 'flag' : minor >= 12 ? 'plain-messages' : 'drop-lookups';
const LOG4J_PATH = /log4j-core[/\\](2\.[\w.-]+?)[/\\]/;

/** Which protection a server needs, from the Log4j it will really load; file names prove nothing. Null: already safe. */
async function logGuardFor(serverDir: string, jar: string): Promise<LogGuard> {
  const name = path.basename(jar).toLowerCase();
  const found = await withFileSource(path.resolve(serverDir, jar), async (source): Promise<LogGuard | 'elsewhere'> => {
    const entries = await centralDirectory(source);
    const text = async (entry: string, max = 1024 * 1024) => {
      const ref = entries.get(entry);
      return ref ? (await entryData(source, ref, max)).toString('utf8') : null;
    };
    const bundled = await text('META-INF/libraries.list'); // Mojang's and Paper's launcher jars since 1.18.
    if (bundled !== null) {
      const version = /log4j-core:(2\.[\w.-]+)/.exec(bundled)?.[1];
      return version ? guardForLog4j(version) : null;
    }
    const pom = await text('META-INF/maven/org.apache.logging.log4j/log4j-core/pom.properties');
    if (pom !== null) return guardForLog4j(/^version=(\S+)/m.exec(pom)?.[1]);
    const core = 'org/apache/logging/log4j/core/';
    if (entries.has(core + 'LoggerContext.class')) { // Mojang jars up to 1.17.1 carry no version for it.
      if (entries.has(core + 'helpers/Loader.class')) return 'drop-lookups';
      const json = await text('version.json');
      const id = json === null ? null : (JSON.parse(json) as { id?: unknown }).id;
      return guardForMinecraft(Math.max(12, minorOf(typeof id === 'string' ? id : null) ?? 0));
    }
    const patch = await text('patch.properties') ?? await text('patch.json'); // Paper and Purpur up to 1.17.1.
    if (patch !== null) {
      const version = /(?:^|")version"?\s*[=:]\s*"?([\d.]+)/m.exec(patch)?.[1];
      for (const file of await readdir(path.join(serverDir, 'cache')).catch(() => [] as string[])) {
        if (version && file === `patched_${version}.jar`) return logGuardFor(serverDir, path.join('cache', file));
      }
      return guardForMinecraft(minorOf(version) ?? 16);
    }
    const listed = LOG4J_PATH.exec((await text('META-INF/MANIFEST.MF'))?.replace(/\r?\n /g, '') ?? '')?.[1];
    return listed ? guardForLog4j(listed) : 'elsewhere';
  });
  if (found !== 'elsewhere') return found;
  // Fabric, Quilt and Forge before 1.12.2 start the Mojang jar beside them.
  let beside: string | undefined;
  if (/^(?:fabric|quilt)/.test(name)) {
    const launcher = await readFile(path.join(serverDir, 'fabric-server-launcher.properties'), 'utf8').catch(() => '');
    beside = /^serverJar=(.+)$/m.exec(launcher)?.[1]?.trim() || 'server.jar';
  } else if (/^forge/.test(name)) beside = (await readdir(serverDir)).find((file) => /^minecraft_server[.\w-]*\.jar$/i.test(file));
  if (beside && path.resolve(serverDir, beside) !== path.resolve(serverDir, jar) && await stat(path.resolve(serverDir, beside)).then((info) => info.isFile(), () => false)) return logGuardFor(serverDir, beside);
  return /^forge-1\.(?:7|8|9|10|11)[.-]/.test(name) ? 'drop-lookups' : null;
}

/** Forge and NeoForge since 1.17 start from an argument file that lists every library. */
async function logGuardForArgsFile(serverDir: string, argument: string): Promise<LogGuard> {
  const version = LOG4J_PATH.exec(await readFile(path.resolve(serverDir, argument.slice(1)), 'utf8'))?.[1];
  return version ? guardForLog4j(version) : null;
}

/**
 * JVM options every start of a Minecraft server needs, whatever its saved launch settings say (which stay untouched):
 * - Paper, Purpur, Forge and NeoForge look for a terminal on stdin. SeedHost always gives them a pipe, and on Windows
 *   asking a pipe that is being read never returns, so Paper 1.18–1.20.4 hung forever on Stop.
 * - Old server jars get Mojang's Log4Shell fix, or any player's chat message could run code on this PC.
 */
export async function withLaunchGuards(serverDir: string, args: readonly string[]): Promise<string[]> {
  const has = (property: string) => args.some(arg => arg.startsWith(`-D${property}=`));
  const at = args.indexOf('-jar'), jar = at >= 0 ? args[at + 1] : undefined;
  const guards: string[] = [];
  const console_ = jar !== undefined ? /^(?:paper|purpur|folia|spigot|craftbukkit|forge|neoforge)/i.test(path.basename(jar))
    : args.some(arg => /^@libraries\/net\/(?:minecraftforge|neoforged)\//.test(arg));
  if (console_ && !has('terminal.jline')) guards.push('-Dterminal.jline=false');
  const argsFile = jar === undefined ? args.find(arg => /^@libraries\/net\/(?:minecraftforge|neoforged)\//.test(arg)) : undefined;
  if ((jar || argsFile) && !has('log4j.configurationFile') && !has('log4j2.configurationFile') && !has('log4j2.formatMsgNoLookups')) {
    // An unreadable jar fails the launch itself with a better message than this check could give.
    const guard = await (jar ? logGuardFor(serverDir, jar) : logGuardForArgsFile(serverDir, argsFile!)).catch(() => null);
    if (guard === 'flag') guards.push('-Dlog4j2.formatMsgNoLookups=true');
    else if (guard) {
      const file = path.join(serverDir, LOG_CONFIG_FILE), text = logConfig(guard === 'drop-lookups');
      if (await readFile(file, 'utf8').catch(() => null) !== text) await durableWriteFile(file, text, { mode: 0o644 });
      // Relative to the server folder, so a user name Java 8 can't decode never matters.
      guards.push(`-Dlog4j.configurationFile=${LOG_CONFIG_FILE}`);
    }
  }
  return [...guards, ...args];
}
