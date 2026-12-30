import { EventEmitter } from 'node:events';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { isJvmHousekeepingLine, isPlayerChatLine } from './crash-reports.js';
import { sanitizeRustLogLine } from './rust-config.js';
import { RustWebRconClient, type RustRconSocketLike } from './rust-rcon.js';

const MAX_LINE_BYTES = 32 * 1024;
// Recognise the logger once, at the start. Text inside chat may itself contain a complete log line.
// Vanilla, Forge's extra category, Paper's terminal and old java.util.logging all use different headers.
const SERVER_HEADERS = [
  /^(?:\[\d\d:\d\d:\d\d\]\s*)?\[(?:Server thread|IO-Worker-\d+)\/(INFO|WARN|ERROR|FATAL)\](?:\s*\[[^\]]+\])?:\s*/,
  /^\[\d\d:\d\d:\d\d (INFO|WARN|ERROR)\](?:\s*\[[^\]]+\])?:\s*/,
  /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \[(INFO|WARNING|SEVERE)\]\s*/,
];
function minecraftMessage(line: string): { text: string; warning: boolean } | null {
  const plain = line.replace(/\x1b\[[\d;]*m/g, '').trimStart();
  for (const format of SERVER_HEADERS) {
    const header = format.exec(plain);
    if (header) return { text: plain.slice(header[0].length), warning: header[1] !== 'INFO' };
  }
  // Preserve imported wrappers' existing literal matching when the logger isn't recognised.
  return null;
}

/** Minecraft 1.6 and older write their whole log, "Done" included, to stderr in this format. */
const LEGACY_STDERR_READY = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \[INFO\] Done \(/;

/**
 * Streaming line splitter that splits on `\r\n`, `\n`, and standalone `\r` while strictly capping
 * buffered/emitted line length at 32 KiB UTF-8 bytes so runaway output can never OOM the app.
 */
function attachBoundedLineReader(stream: Readable, onLine: (line: string) => void): void {
  const chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let lastWasCr = false;

  const flushLine = () => {
    if (bufferedBytes === 0) {
      chunks.length = 0;
      return;
    }
    const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bufferedBytes);
    // At the cap discard a partial final character rather than inventing a replacement symbol.
    let line = bufferedBytes === MAX_LINE_BYTES ? new StringDecoder('utf8').write(bytes) : bytes.toString('utf8');
    // Invalid bytes can expand to three-byte replacement symbols when re-encoded for the renderer.
    if (bufferedBytes * 3 > MAX_LINE_BYTES && Buffer.byteLength(line) > MAX_LINE_BYTES) {
      line = new StringDecoder('utf8').write(Buffer.from(line).subarray(0, MAX_LINE_BYTES));
    }
    chunks.length = 0;
    bufferedBytes = 0;
    onLine(line);
  };

  const pushSlice = (buf: Buffer, start: number, end: number) => {
    if (end <= start || bufferedBytes >= MAX_LINE_BYTES) return;
    const take = Math.min(end - start, MAX_LINE_BYTES - bufferedBytes);
    chunks.push(Buffer.from(buf.subarray(start, start + take)));
    bufferedBytes += take;
  };

  stream.on('data', (raw: Buffer | string) => {
    const buf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;
    let start = 0;
    for (let i = 0; i < buf.length; i++) {
      const byte = buf[i]!;
      if (lastWasCr) {
        lastWasCr = false;
        if (byte === 0x0a) { // second byte of \r\n
          start = i + 1;
          continue;
        }
      }
      if (byte === 0x0a || byte === 0x0d) {
        pushSlice(buf, start, i);
        flushLine();
        start = i + 1;
        lastWasCr = byte === 0x0d;
      }
    }
    if (start < buf.length) pushSlice(buf, start, buf.length);
  });

  stream.on('end', () => {
    lastWasCr = false;
    flushLine();
  });
}

/** Terminate a process and any child/detached grandchild processes it spawned. */
async function killProcessTree(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, timeout: 5_000 }, () => resolve());
    });
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    return;
  }
  // On POSIX, collect descendants via /proc (Linux) or pgrep (macOS/BSD) so detached grandchildren are killed too.
  const targets = new Set<number>([pid]);
  if (process.platform === 'linux') {
    const entries = await readdir('/proc').catch(() => [] as string[]);
    const children = new Map<number, number[]>();
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const p = Number(name);
      try {
        const { readFile } = await import('node:fs/promises');
        const stat = await readFile(`/proc/${p}/stat`, 'utf8');
        const end = stat.lastIndexOf(')');
        const ppid = Number(stat.slice(end + 1).trim().split(/\s+/)[1]);
        if (Number.isInteger(ppid) && ppid > 0) {
          const list = children.get(ppid) ?? [];
          list.push(p);
          children.set(ppid, list);
        }
      } catch { /* process exited */ }
    }
    const queue = [pid];
    while (queue.length) {
      const cur = queue.pop()!;
      for (const childPid of children.get(cur) ?? []) {
        if (!targets.has(childPid)) { targets.add(childPid); queue.push(childPid); }
      }
    }
  } else {
    const findChildren = (parentPid: number) => new Promise<number[]>((resolve) => {
      execFile('pgrep', ['-P', String(parentPid)], { shell: false, timeout: 2_000 }, (_err, stdout) => {
        resolve((stdout ?? '').split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0));
      });
    });
    const queue = [pid];
    while (queue.length) {
      const cur = queue.pop()!;
      for (const childPid of await findChildren(cur)) {
        if (!targets.has(childPid)) { targets.add(childPid); queue.push(childPid); }
      }
    }
  }
  for (const target of [...targets].reverse()) {
    try { process.kill(target, 'SIGKILL'); } catch { /* already gone */ }
  }
}

export type ServerProcessState = 'offline' | 'starting' | 'running' | 'stopping' | 'failed';

export interface RustRconLaunchConfig {
  port: number;
  password: string;
  pollMs?: number;
  socketFactory?: (url: string) => RustRconSocketLike;
}

export interface ServerProcessProfile {
  executable: string;
  args: string[];
  cwd: string;
  readyPattern?: string;
  readyPatterns?: string[];
  startTimeoutMs?: number;
  stopTimeoutMs?: number;
  /** When configured, console commands and graceful stop use Rust WebRCON instead of stdin. */
  rustRcon?: RustRconLaunchConfig;
}

/** On Linux Rust needs Steam's library. It ships with one, but looks only where an installed Steam would have put it. */
function rustEnvironment(cwd: string): NodeJS.ProcessEnv {
  if (process.platform !== 'linux') return process.env;
  return { ...process.env, LD_LIBRARY_PATH: [`${cwd}/RustDedicated_Data/Plugins/x86_64`, cwd, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') };
}

/** Rust's log confirmed the save after our quit. It then exits with -1 on Windows and kills itself on Linux. */
const rustEndedCleanly = (launch: LaunchContext, signal: NodeJS.Signals | null): boolean =>
  Boolean(launch.rustQuitSaved && !launch.forceRequested && (signal === null || signal === 'SIGKILL'));

interface LaunchContext {
  child?: ChildProcessWithoutNullStreams;
  closed: Promise<void>;
  stopSent?: boolean;
  stopWait?: Promise<void>;
  /** Rust confirmed its final save after our quit ("Saving complete" then "Server Shutting Down (quit)"). */
  rustQuitSaved?: boolean;
  rustSaveSeen?: boolean;
  /** Rust finished starting, so there is a running world to save. */
  ready?: boolean;
  /** Our quit went out to Rust's console at least once. */
  rustQuitSent?: boolean;
  rustQuitting?: Promise<void>;
  shutdownError?: string;
  lastSaveProgress?: number;
  stopAcknowledged?: boolean;
  stopRetryScheduled?: boolean;
  forceRequested: boolean;
  consoleError?: Error;
  rcon?: RustWebRconClient;
  rconPollTimer?: ReturnType<typeof setInterval>;
}

async function waitForClose(closed: Promise<void>, timeoutMs: number, timeoutMessage: () => string, extend?: () => number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([closed, new Promise<never>((_, reject) => {
      const expire = () => reject(new Error(timeoutMessage()));
      timer = setTimeout(() => {
        const extra = extend?.() ?? 0;
        if (extra > 0) timer = setTimeout(expire, extra);
        else expire();
      }, timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

export class ServerProcess extends EventEmitter {
  private currentState: ServerProcessState = 'offline';
  private launch?: LaunchContext;
  private readonly profile: ServerProcessProfile;

  private get child(): ChildProcessWithoutNullStreams | undefined {
    return this.launch?.child;
  }

  constructor(profile: ServerProcessProfile) {
    super();
    for (const key of ['startTimeoutMs', 'stopTimeoutMs'] as const) {
      const value = profile[key];
      if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > 2_147_483_647)) {
        throw new Error(`${key} must be an integer between 1 and 2147483647 ms`);
      }
    }
    if (profile.readyPattern !== undefined && (typeof profile.readyPattern !== 'string' || profile.readyPattern.length === 0)) {
      throw new Error('readyPattern must be a nonempty literal string');
    }
    if (profile.readyPatterns !== undefined && (!Array.isArray(profile.readyPatterns)
      || profile.readyPatterns.some(value => typeof value !== 'string' || value.length === 0))) {
      throw new Error('readyPatterns must contain nonempty literal strings');
    }
    this.profile = { ...profile, args: [...profile.args], readyPatterns: profile.readyPatterns?.slice() };
  }

  get state(): ServerProcessState {
    return this.currentState;
  }

  get pid(): number | undefined {
    const child = this.child;
    return child && child.exitCode === null && child.signalCode === null ? child.pid : undefined;
  }

  get rcon(): RustWebRconClient | undefined {
    return this.launch?.rcon;
  }

  /** Resolves once the current launch's process has exited and its output has closed (at once when nothing ran). */
  whenClosed(): Promise<void> {
    return this.launch?.closed ?? Promise.resolve();
  }

  private setState(state: ServerProcessState, launch: LaunchContext): void {
    if (this.launch !== launch || this.currentState === state) return;
    this.currentState = state;
    this.emit('state', state);
  }

  sendCommand(command: string): void {
    if (typeof command !== 'string' || /[\r\n]/.test(command)) {
      throw new Error('Console command must be a single line without newline characters');
    }
    if (Buffer.byteLength(command, 'utf8') > 1024) {
      throw new Error('Console command is too long (maximum 1024 UTF-8 bytes)');
    }
    const child = this.child;
    if (this.currentState !== 'running' || !child) {
      throw new Error('Server is not running with a writable console');
    }
    if (this.profile.rustRcon) {
      const rcon = this.launch?.rcon;
      if (!rcon?.isConnected) {
        throw new Error('Rust WebRCON console is not connected yet');
      }
      void rcon.command(command).then((reply) => {
        if (reply && reply.trim()) {
          for (const outLine of reply.split(/\r?\n/)) {
            if (outLine.trim()) this.emit('line', sanitizeRustLogLine(outLine, this.profile.rustRcon?.password));
          }
        }
      }).catch((err: Error) => {
        this.emit('line', `[RCON error] ${err.message}`);
      });
      return;
    }
    if (!child.stdin.writable) {
      throw new Error('Server is not running with a writable console');
    }
    child.stdin.write(`${command}\n`);
  }

  async stop(): Promise<void> {
    const launch = this.launch;
    const child = launch?.child;
    if (!launch || !child) return;
    if (launch.stopWait) return launch.stopWait;
    this.setState('stopping', launch);
    // A duplicate Minecraft Stop joins the original deadline and outcome, not a new grace period.
    if (this.profile.rustRcon) return this.stopLaunch(launch, child);
    return launch.stopWait ??= this.stopLaunch(launch, child);
  }

  private async stopLaunch(launch: LaunchContext, child: ChildProcessWithoutNullStreams): Promise<void> {
    if (!launch.stopSent && !launch.forceRequested) {
      launch.stopSent = true;
      if (this.profile.rustRcon) {
        if (launch.rcon?.isConnected) await this.quitRust(launch);
        // Windows has no gentle signal: this ends the process at once. Only a server that never came up may get it.
        else if (!launch.ready) { try { child.kill('SIGINT'); } catch { /* fallback below */ } }
        else this.emit('line', 'Rust’s console isn’t connected, so the server can’t be told to save yet. Trying to reconnect. It keeps running until it has saved.');
      } else {
        child.stdin.write('stop\n');
      }
    }
    const timeout = this.profile.stopTimeoutMs ?? 30_000;
    // A stalled console may miss the first command. Never send again once shutdown is acknowledged.
    const scheduleRetry = !this.profile.rustRcon && timeout >= 15000 && !launch.stopRetryScheduled;
    if (scheduleRetry) launch.stopRetryScheduled = true;
    const retry = scheduleRetry ? setTimeout(() => {
      if (this.launch === launch && !launch.stopAcknowledged && !launch.lastSaveProgress && !launch.shutdownError && !launch.forceRequested && child.stdin.writable && child.exitCode === null) child.stdin.write('stop\n');
    }, 10000) : undefined;
    try { await waitForClose(launch.closed, timeout, () => this.profile.rustRcon && !launch.rustQuitSent
      ? 'The Rust server is still running: its console can’t be reached, so it can’t be told to save. SeedHost keeps trying and stops it once it has saved. Force stop loses everything since its last save.'
      : `${launch.shutdownError ? 'Minecraft reported an error during shutdown. ' : ''}Graceful stop timed out; child is still owned. Explicit force-stop risks data loss.`, () => {
      if (!launch.lastSaveProgress || launch.shutdownError || launch.forceRequested || Date.now() - launch.lastSaveProgress > 30000) return 0;
      this.emit('line', 'Minecraft is still saving. Waiting for it to close safely…');
      return Math.min(timeout, 60000);
    }); } finally { clearTimeout(retry); }
    if (launch.consoleError) {
      this.setState('failed', launch);
      throw new Error(`Server console write failed during graceful stop: ${launch.consoleError.message}; save completion is unconfirmed.`, {
        cause: launch.consoleError,
      });
    }
    const rustCleanQuit = rustEndedCleanly(launch, child.signalCode);
    if (rustCleanQuit && this.currentState === 'failed') this.setState('offline', launch);
    if (!rustCleanQuit && (child.exitCode !== 0 || child.signalCode !== null)) {
      this.setState('failed', launch);
      throw new Error(`Server exited abnormally during graceful stop (code ${child.exitCode}, signal ${child.signalCode}); save completion is unconfirmed.`);
    }
    if (launch.forceRequested || launch.shutdownError) {
      this.setState('failed', launch);
      throw new Error(`${launch.shutdownError ?? 'Server was force-stopped'}; save completion is unconfirmed.`);
    }
  }

  /** Tell Rust to save and quit. A connection can be lost on the way, so every new one during Stop calls this again. */
  private quitRust(launch: LaunchContext): Promise<void> {
    return launch.rustQuitting ??= (async () => {
      if (launch.rcon && await launch.rcon.quit()) launch.rustQuitSent = true;
    })().catch(() => undefined).finally(() => { launch.rustQuitting = undefined; });
  }

  async forceStop(): Promise<void> {
    const launch = this.launch;
    const child = launch?.child;
    if (!launch || !child) return;
    if (!launch.forceRequested) {
      launch.forceRequested = true;
      this.setState('stopping', launch);
      if (child.exitCode === null && child.signalCode === null && !child.kill('SIGKILL')) {
        // On Windows, a child that just exited in the kernel closes its pipes (triggering stdin EOF)
        // before libuv posts the 'exit' event, making TerminateProcess return false for an already-exiting
        // process. Treat ESRCH or an immediately arriving close as already exited; fail if still alive.
        let stillAlive = true;
        if (child.pid !== undefined) {
          try { process.kill(child.pid, 0); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') stillAlive = false; }
        }
        if (stillAlive) {
          const closed = await Promise.race([
            launch.closed.then(() => true),
            new Promise<false>((resolve) => setTimeout(() => resolve(false), 250)),
          ]);
          if (!closed) {
            launch.forceRequested = false;
            throw new Error('Could not terminate the owned Java process; save completion is unconfirmed.');
          }
        }
      }
    }
    await waitForClose(launch.closed, 10_000, () => 'Force-stop did not confirm the process and its output closed; save completion is unconfirmed.');
  }

  async start(): Promise<void> {
    if (this.child || this.currentState === 'starting' || this.currentState === 'running' || this.currentState === 'stopping') {
      throw new Error(`Server already has an active launch (${this.currentState})`);
    }
    let resolveClosed!: () => void;
    const launch: LaunchContext = {
      closed: new Promise<void>((resolve) => { resolveClosed = resolve; }),
      forceRequested: false,
    };
    this.launch = launch;
    return new Promise<void>((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(this.profile.executable, this.profile.args, {
          cwd: this.profile.cwd,
          shell: false,
          windowsHide: true,
          stdio: 'pipe',
          env: this.profile.rustRcon ? rustEnvironment(this.profile.cwd) : process.env,
        });
      } catch (error) {
        this.setState('failed', launch);
        reject(error);
        resolveClosed();
        return;
      }
      launch.child = child;
      let ready = false;
      let startupError: Error | undefined;
      let bindReason: string | undefined;
      const startupLines: string[] = [];
      const captureStartupLine = (line: string): void => {
        if (ready) return;
        // The JVM's own AOT/CDS housekeeping (hundreds of lines at exit after a failed start) must not push the
        // server's real error out of the few lines kept for the failure message.
        if (isJvmHousekeepingLine(line) || (!this.profile.rustRcon && isPlayerChatLine(line))) return;
        const bounded = line.slice(0, 512);
        startupLines.push(bounded);
        if (startupLines.length > 16) startupLines.shift();
        if (/FAILED TO BIND TO PORT|Address already in use|EADDRINUSE/i.test(line)) bindReason = bounded;
      };
      const rconPassword = this.profile.rustRcon?.password;
      const defaultMinecraftMarker = !this.profile.rustRcon && !this.profile.readyPattern && !this.profile.readyPatterns?.length;
      const readyMatchers = this.profile.readyPatterns?.length
        ? this.profile.readyPatterns
        : [this.profile.readyPattern ?? 'Done ('];
      const captureLine = (rawLine: string): void => {
        const line = rconPassword ? sanitizeRustLogLine(rawLine, rconPassword) : rawLine;
        captureStartupLine(line);
        // A real server never exits normally after a clean quit (see rustEndedCleanly); only its log proves the save.
        if (this.profile.rustRcon && launch.stopSent) {
          if (/^Saving complete\s*$/.test(line.trim())) launch.rustSaveSeen = true;
          if (launch.rustSaveSeen && /\[Raknet\] Server Shutting Down \(quit\)/.test(line)) launch.rustQuitSaved = true;
        }
        if (launch.stopSent && !this.profile.rustRcon && !isPlayerChatLine(line)) {
          const body = minecraftMessage(line);
          const message = body?.text ?? line;
          if (/^(?:Saving (?:players|worlds|chunks for level)|ThreadedAnvilChunkStorage .*All chunks are saved|All dimensions are saved)/i.test(message)) launch.lastSaveProgress = Date.now();
          if (/^Stopping (?:the )?server\b/i.test(message)) launch.stopAcknowledged = true;
          // Minecraft may log a failed shutdown but still exit with status zero.
          if (body === null ? /(?:^|:\s*)Exception stopping the server[.!]?\s*$/.test(line)
            : /^Exception stopping the server[.!]?\s*$/.test(message)) {
            launch.shutdownError = 'Minecraft reported “Exception stopping the server”';
          } else if (body?.warning && /^Failed to save (?:player data for |(?:data for )?chunk \[?-?\d+,\s*-?\d+)/i.test(message)) {
            launch.shutdownError ??= 'Minecraft couldn’t save player or chunk data during shutdown';
          }
        }
        this.emit('line', line);
      };
      const markReady = (): void => {
        if (this.launch !== launch || ready || startupError || this.currentState !== 'starting') return;
        ready = true;
        launch.ready = true;
        clearTimeout(readinessTimer);
        this.setState('running', launch);
        resolve();
      };
      const stopRcon = (): void => {
        if (launch.rconPollTimer) {
          clearInterval(launch.rconPollTimer);
          launch.rconPollTimer = undefined;
        }
        launch.rcon?.close();
        launch.rcon = undefined;
      };
      let readinessTimer: ReturnType<typeof setTimeout> | undefined;
      let closeGuardTimer: ReturnType<typeof setTimeout> | undefined;
      let startupRejected = false;
      const settleFailedStartup = () => {
        if (startupRejected || !startupError) return;
        startupRejected = true;
        clearTimeout(readinessTimer);
        clearTimeout(closeGuardTimer);
        if (this.launch === launch) {
          launch.child = undefined;
          this.setState('failed', launch);
        }
        const detail = bindReason
          ? `Configured Minecraft port is unavailable. Stop the conflicting process or change the server/gateway port, then retry. Startup log:\n${bindReason}`
          : startupLines.length ? `Startup log:\n${startupLines.join('\n')}` : '';
        reject(detail ? new Error(`${startupError.message}. ${detail}`, { cause: startupError }) : startupError);
        resolveClosed();
      };
      const failStartup = (error: Error, terminate: boolean): void => {
        if (ready || startupError) return;
        startupError = error;
        clearTimeout(readinessTimer);
        this.setState('failed', launch);
        if (terminate && this.launch === launch && child.pid !== undefined) {
          const targetPid = child.pid;
          void killProcessTree(targetPid).finally(() => {
            child.stdout.destroy();
            child.stderr.destroy();
            child.stdin.destroy();
          });
          // Bounded fallback in case an inherited pipe keeps 'close' from firing promptly.
          closeGuardTimer = setTimeout(() => {
            child.stdout.destroy();
            child.stderr.destroy();
            child.stdin.destroy();
            settleFailedStartup();
          }, 3_000);
          closeGuardTimer.unref?.();
        }
      };
      child.once('close', () => {
        clearTimeout(readinessTimer);
        clearTimeout(closeGuardTimer);
        stopRcon();
        if (!ready) failStartup(new Error('Server exited before stdout readiness'), false);
        if (this.launch === launch) {
          launch.child = undefined;
          if (startupError || launch.shutdownError || launch.consoleError) {
            this.setState('failed', launch);
          } else if (this.currentState !== 'failed') {
            this.setState('offline', launch);
          }
        }
        // close, unlike exit, guarantees both output streams have drained their diagnostics.
        if (startupError) {
          settleFailedStartup();
          return;
        }
        resolveClosed();
      });
      const onProcessError = (error: Error): void => {
        if (this.launch !== launch) return;
        if (!ready) failStartup(new Error(`Server process error: ${error.message}`, { cause: error }), true);
        else this.setState('failed', launch);
      };
      child.on('error', onProcessError);
      child.stdin.on('error', (error: Error) => {
        launch.consoleError ??= error;
        onProcessError(error);
      });
      child.once('exit', (code, signal) => {
        if (this.launch !== launch) return;
        if (!ready) failStartup(new Error(`Server exited before stdout readiness (code ${code}, signal ${signal})`), false);
        else if (!launch.forceRequested && (code !== 0 || signal !== null) && !rustEndedCleanly(launch, signal)) this.setState('failed', launch);
      });
      // Publish 'starting' only after the child and its lifecycle handlers exist, so a synchronous
      // listener can deliver stop/force-stop to the real child instead of racing an empty context.
      this.setState('starting', launch);
      readinessTimer = setTimeout(() => {
        // A cancelled launch can already be saving. Stop owns its deadline now; never auto-kill it.
        if (launch.stopSent && !this.profile.rustRcon) {
          reject(new Error('Startup cancelled while stopping. Wait for the server to finish saving.'));
          return;
        }
        failStartup(new Error(`Server stdout readiness timed out after ${this.profile.startTimeoutMs ?? 60_000} ms`), true);
      }, this.profile.startTimeoutMs ?? 60_000);
      attachBoundedLineReader(child.stdout, (line: string) => {
        if (this.launch !== launch) return;
        captureLine(line);
        if (ready) return;
        if (!defaultMinecraftMarker) {
          if (readyMatchers.some(pattern => line.includes(pattern))) markReady();
        } else if (line.includes('Done (') && !isPlayerChatLine(line)) {
          const message = minecraftMessage(line);
          if (!message || message.text.startsWith('Done (')) markReady();
        }
      });
      attachBoundedLineReader(child.stderr, (line: string) => {
        if (this.launch !== launch) return;
        captureLine(line);
        if (defaultMinecraftMarker && LEGACY_STDERR_READY.test(line)) markReady();
      });
      if (this.profile.rustRcon) {
        const rconCfg = this.profile.rustRcon;
        const rconClient = new RustWebRconClient({
          port: rconCfg.port,
          password: rconCfg.password,
          connectTimeoutMs: 2_000,
          socketFactory: rconCfg.socketFactory,
        });
        launch.rcon = rconClient;
        rconClient.on('log', (entry: { type: string; message: string }) => {
          if (this.launch !== launch) return;
          for (const ln of String(entry.message ?? '').split(/\r?\n/)) {
            if (!ln) continue;
            captureLine(ln);
            if (readyMatchers.some((pattern) => ln.includes(pattern))) markReady();
          }
        });
        rconClient.on('error', () => undefined);
        let connecting = false;
        const tryConnectRcon = () => {
          if (this.launch !== launch || connecting || rconClient.isConnected || this.currentState === 'offline' || this.currentState === 'failed') return;
          connecting = true;
          void rconClient.connect().then(async () => {
            if (!ready && this.launch === launch && this.currentState === 'starting') {
              await rconClient.status().then(() => markReady()).catch(() => undefined);
            }
            if (launch.stopSent && !launch.rustQuitSaved) await this.quitRust(launch);
          }).catch(() => undefined).finally(() => { connecting = false; });
        };
        tryConnectRcon();
        launch.rconPollTimer = setInterval(tryConnectRcon, rconCfg.pollMs ?? 1_500);
        launch.rconPollTimer.unref?.();
      }
    });
  }
}
