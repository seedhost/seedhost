import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { durableWriteFile, durableWriteJson } from './atomic-fs.js';
import { streamDownloadToFile } from './download-stream.js';
import { readZip } from './zip.js';
import { rustExecutableName } from './rust-config.js';

export const RUST_STEAM_APP_ID = '258550';
export const STEAMCMD_WIN_URL = 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd.zip';
export const STEAMCMD_LINUX_URL = 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd_linux.tar.gz';
export const OXIDE_LATEST_RELEASE_URL = 'https://api.github.com/repos/OxideMod/Oxide.Rust/releases/latest';

const ALLOWED_STEAM_HOSTS = new Set(['steamcdn-a.akamaihd.net', 'media.steampowered.com']);
const ALLOWED_GITHUB_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export interface RustInstallProgress {
  phase: 'steamcmd-download' | 'steamcmd-extract' | 'rust-download' | 'rust-validate' | 'oxide-download' | 'oxide-extract' | 'done';
  percent: number | null;
  detail: string;
}

export interface RustRuntimeMetadata {
  appId: string;
  installedAt: number;
  platform: string;
  executable: string;
}

export interface OxideMetadata {
  version: string;
  installedAt: number;
  assetName: string;
}

export interface RustInstallerTestOnly {
  origin?: string;
  steamCmdExecutable?: string;
  platform?: 'win32' | 'linux';
}

export function parseSteamCmdProgressLine(line: string): { phase: 'rust-download' | 'rust-validate'; percent: number | null; detail: string } | null {
  const m = /Update state\s*\(0x[0-9a-f]+\)\s*([a-z\s]+?),\s*progress:\s*(\d+(?:\.\d+)?)/i.exec(line);
  if (!m) return null;
  const label = m[1]!.trim().toLowerCase();
  const pct = Math.max(0, Math.min(100, Math.round(Number(m[2]))));
  const phase = label.includes('verif') || label.includes('valid') ? 'rust-validate' : 'rust-download';
  return {
    phase,
    percent: Number.isFinite(pct) ? pct : null,
    detail: `SteamCMD ${label}: ${pct}%`,
  };
}

function validateAllowedUrl(rawUrl: string, allowedHosts: Set<string>, testOrigin?: string): string {
  const url = new URL(rawUrl);
  if (testOrigin) {
    const expected = new URL(testOrigin);
    if (url.origin !== expected.origin) throw new Error(`Unexpected test download origin: ${url.origin}`);
    return url.href;
  }
  if (url.protocol !== 'https:' || !allowedHosts.has(url.hostname)) {
    throw new Error(`Refused untrusted download host: ${url.hostname}`);
  }
  return url.href;
}

async function safeExtractZipInto(archivePath: string, destinationDir: string): Promise<string[]> {
  const entries = await readZip(archivePath, {
    maxEntries: 4096,
    maxEntryBytes: 128 * 1024 * 1024,
    maxTotalBytes: 256 * 1024 * 1024,
    maxArchiveBytes: 256 * 1024 * 1024,
  });
  const baseResolved = path.resolve(destinationDir);
  await mkdir(baseResolved, { recursive: true });
  const written: string[] = [];
  for (const entry of entries) {
    const target = path.resolve(baseResolved, entry.name);
    if (!target.startsWith(baseResolved + path.sep) && target !== baseResolved) {
      throw new Error(`Zip entry escapes destination directory: ${entry.name}`);
    }
    await mkdir(path.dirname(target), { recursive: true });
    await durableWriteFile(target, entry.data, { ensureDir: true });
    written.push(entry.name);
  }
  return written;
}

export function steamCmdExecutablePath(steamCmdDir: string, platform: string = process.platform): string {
  return path.join(steamCmdDir, platform === 'win32' ? 'steamcmd.exe' : 'steamcmd.sh');
}

/** What the usual Steam failures mean for the person; Steam only prints a number. The number stays on `cause`. */
function steamCmdFailure({ code, tail }: { code: number | null; tail: string }): Error {
  const raw = `SteamCMD exited with code ${code}${tail ? `: ${tail}` : ''}`;
  const state = /state is (0x[0-9a-f]+) after update job/i.exec(tail)?.[1]?.toLowerCase();
  // SteamCMD is a 32-bit program. The shell says this when Linux has no 32-bit loader to start it with.
  if (code === 127 && /linux32\/steamcmd: .*(?:required file not found|No such file or directory)/i.test(tail)) {
    return new Error('Steam’s downloader needs 32-bit libraries that this PC doesn’t have. Install them in a terminal, then try again. Ubuntu, Debian or Mint: sudo apt install lib32gcc-s1. Fedora: sudo dnf install glibc.i686 libgcc.i686. Arch: sudo pacman -S lib32-gcc-libs.', { cause: new Error(raw) });
  }
  const why = state === '0x202' || /not enough disk space|disk space/i.test(tail) ? 'There is not enough free space on this drive. Rust needs about 10 GB to download and more while it unpacks. Free up some space, then try again.'
    : state === '0x602' || /disk write failure/i.test(tail) ? 'Steam couldn’t write the Rust files to this drive. The drive may be nearly full or in a format Steam can’t install to (it needs NTFS on Windows, not exFAT or FAT32). Use another drive, then try again.'
      : state || /timed? ?out|no connection|failed to (?:connect|install)/i.test(tail) ? 'Steam couldn’t finish downloading Rust. Check your internet connection and try again: the download continues where it stopped.' : null;
  return why ? new Error(why, { cause: new Error(raw) }) : new Error(raw);
}

export async function ensureSteamCmd(options: {
  steamCmdDir: string;
  onProgress?: (progress: RustInstallProgress) => void;
  testOnly?: RustInstallerTestOnly;
  signal?: AbortSignal;
}): Promise<string> {
  if (options.testOnly?.steamCmdExecutable) {
    return options.testOnly.steamCmdExecutable;
  }
  const platform = options.testOnly?.platform ?? process.platform;
  if (platform !== 'win32' && platform !== 'linux') {
    throw new Error('Rust Dedicated Server via SteamCMD is supported on Windows and Linux hosts');
  }
  const exe = steamCmdExecutablePath(options.steamCmdDir, platform);
  const existing = await lstat(exe).catch(() => null);
  if (existing && existing.isFile() && !existing.isSymbolicLink()) {
    return exe;
  }

  await mkdir(options.steamCmdDir, { recursive: true });
  const testOrigin = options.testOnly?.origin;
  const archiveUrl = testOrigin
    ? `${testOrigin}/${platform === 'win32' ? 'steamcmd.zip' : 'steamcmd_linux.tar.gz'}`
    : (platform === 'win32' ? STEAMCMD_WIN_URL : STEAMCMD_LINUX_URL);
  const safeUrl = validateAllowedUrl(archiveUrl, ALLOWED_STEAM_HOSTS, testOrigin);

  const tmpArchive = path.join(
    options.steamCmdDir,
    `.steamcmd-${randomUUID()}.${platform === 'win32' ? 'zip' : 'tar.gz'}`,
  );
  options.onProgress?.({ phase: 'steamcmd-download', percent: 0, detail: 'Downloading SteamCMD…' });
  try {
    await streamDownloadToFile(safeUrl, tmpArchive, {
      maxBytes: 64 * 1024 * 1024,
      signal: options.signal,
      validateUrl: (u) => { validateAllowedUrl(u.href, ALLOWED_STEAM_HOSTS, testOrigin); },
    });
    options.onProgress?.({ phase: 'steamcmd-extract', percent: 50, detail: 'Extracting SteamCMD…' });
    if (platform === 'win32') {
      await safeExtractZipInto(tmpArchive, options.steamCmdDir);
    } else {
      await new Promise<void>((resolve, reject) => {
        execFile('tar', ['-xzf', tmpArchive, '-C', options.steamCmdDir], { shell: false, timeout: 60_000 }, (err) => {
          if (err) reject(new Error(`Failed to extract SteamCMD tarball: ${err.message}`));
          else resolve();
        });
      });
      await chmod(exe, 0o755).catch(() => undefined);
    }
    const verified = await lstat(exe).catch(() => null);
    if (!verified || !verified.isFile()) {
      throw new Error(`SteamCMD archive did not contain ${path.basename(exe)}`);
    }
    return exe;
  } finally {
    await rm(tmpArchive, { force: true }).catch(() => undefined);
  }
}

export async function installOrUpdateRustServer(options: {
  serverDir: string;
  steamCmdDir: string;
  validate?: boolean;
  onProgress?: (progress: RustInstallProgress) => void;
  testOnly?: RustInstallerTestOnly;
  signal?: AbortSignal;
}): Promise<RustRuntimeMetadata> {
  const platform = options.testOnly?.platform ?? process.platform;
  const steamCmd = await ensureSteamCmd({
    steamCmdDir: options.steamCmdDir,
    onProgress: options.onProgress,
    testOnly: options.testOnly,
    signal: options.signal,
  });

  await mkdir(options.steamCmdDir, { recursive: true });
  await mkdir(options.serverDir, { recursive: true });
  const validate = options.validate !== false;
  const args = [
    '+force_install_dir', options.serverDir,
    '+login', 'anonymous',
    '+app_update', RUST_STEAM_APP_ID,
    ...(validate ? ['validate'] : []),
    '+quit',
  ];

  options.onProgress?.({
    phase: 'rust-download',
    percent: 0,
    detail: validate ? 'Installing / verifying Rust Dedicated Server (Steam AppID 258550)…' : 'Updating Rust Dedicated Server…',
  });

  // In test mode with a JS script shim, invoke via process.execPath if the executable ends in .mjs/.js.
  const isNodeScript = /\.(?:m?js|cjs)$/i.test(steamCmd);
  const spawnCmd = isNodeScript ? process.execPath : steamCmd;
  const spawnArgs = isNodeScript ? [steamCmd, ...args] : args;

  // A freshly downloaded SteamCMD updates itself on its first run, prints "Update complete, launching..." and exits
  // with code 7 without installing anything; run it again (bounded).
  const MAX_SELF_UPDATE_RUNS = 3;
  for (let run = 1; ; run++) {
    const outcome = await runSteamCmdOnce();
    if (outcome.code === 0) break;
    if (outcome.code === 7 && run < MAX_SELF_UPDATE_RUNS) {
      options.onProgress?.({ phase: 'rust-download', percent: 0, detail: 'SteamCMD updated itself; starting the Rust download…' });
      continue;
    }
    if (outcome.code === 7) throw new Error(`SteamCMD kept updating itself and never installed Rust (${MAX_SELF_UPDATE_RUNS} tries). Check your internet connection and try again.${outcome.tail ? ` Last output: ${outcome.tail}` : ''}`);
    throw steamCmdFailure(outcome);
  }

  function runSteamCmdOnce(): Promise<{ code: number | null; tail: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: options.steamCmdDir,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const tailLines: string[] = [];
    const onChunk = (buf: Buffer | string) => {
      for (const rawLine of buf.toString('utf8').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        tailLines.push(line.slice(0, 300));
        if (tailLines.length > 20) tailLines.shift();
        const parsed = parseSteamCmdProgressLine(line);
        if (parsed) options.onProgress?.(parsed);
      }
    };

    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);

    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error('Rust server installation cancelled'));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      options.signal?.removeEventListener('abort', onAbort);
      reject(new Error(`Failed to launch SteamCMD: ${err.message}`));
    });
    child.on('close', (code) => {
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ code, tail: tailLines.slice(-6).join(' | ') });
    });
  });
  }

  const exeName = rustExecutableName(platform);
  const exePath = path.join(options.serverDir, exeName);
  const exeStat = await lstat(exePath).catch(() => null);
  if (!exeStat || !exeStat.isFile()) {
    throw new Error(`SteamCMD completed, but ${exeName} was not found in ${options.serverDir}`);
  }
  if (platform !== 'win32') {
    await chmod(exePath, 0o755).catch(() => undefined);
  }

  const meta: RustRuntimeMetadata = {
    appId: RUST_STEAM_APP_ID,
    installedAt: Date.now(),
    platform,
    executable: exePath,
  };
  await durableWriteJson(path.join(options.serverDir, '.seedhost-rust-runtime.json'), meta, { ensureDir: true });
  options.onProgress?.({ phase: 'done', percent: 100, detail: 'Rust Dedicated Server is up to date.' });
  return meta;
}

export async function readRustRuntimeMetadata(serverDir: string): Promise<RustRuntimeMetadata | null> {
  const file = path.join(serverDir, '.seedhost-rust-runtime.json');
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    if (raw && typeof raw.executable === 'string' && raw.appId === RUST_STEAM_APP_ID) {
      return raw as RustRuntimeMetadata;
    }
    return null;
  } catch {
    return null;
  }
}

export async function readOxideMetadata(serverDir: string): Promise<OxideMetadata | null> {
  const file = path.join(serverDir, '.seedhost-oxide.json');
  try {
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const raw = JSON.parse((await handle.readFile()).toString('utf8'));
      if (raw && typeof raw.version === 'string') return raw as OxideMetadata;
      return null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export async function installOrUpdateOxide(options: {
  serverDir: string;
  onProgress?: (progress: RustInstallProgress) => void;
  testOnly?: RustInstallerTestOnly;
  signal?: AbortSignal;
}): Promise<OxideMetadata> {
  const platform = options.testOnly?.platform ?? process.platform;
  const testOrigin = options.testOnly?.origin;
  const releaseUrl = validateAllowedUrl(
    testOrigin ? `${testOrigin}/oxide/releases/latest` : OXIDE_LATEST_RELEASE_URL,
    ALLOWED_GITHUB_HOSTS,
    testOrigin,
  );

  options.onProgress?.({ phase: 'oxide-download', percent: 10, detail: 'Fetching latest Oxide (uMod) release…' });
  const metaRes = await fetch(releaseUrl, {
    headers: { 'user-agent': 'SeedHost/1.0 (github.com/seedhost/seedhost)', accept: 'application/vnd.github+json' },
    signal: options.signal,
  });
  if (!metaRes.ok) {
    throw new Error(`Failed to fetch Oxide.Rust release metadata (HTTP ${metaRes.status})`);
  }
  const release = (await metaRes.json()) as {
    tag_name?: string;
    assets?: Array<{ name?: string; browser_download_url?: string }>;
  };
  const version = typeof release.tag_name === 'string' && release.tag_name.trim() ? release.tag_name.trim() : 'latest';
  const wantAsset = platform === 'win32' ? 'Oxide.Rust.zip' : 'Oxide.Rust-linux.zip';
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const asset = assets.find((a) => a.name?.toLowerCase() === wantAsset.toLowerCase())
    ?? assets.find((a) => platform === 'win32' ? /^oxide\.rust\.zip$/i.test(a.name ?? '') : /oxide\.rust.*linux.*\.zip$/i.test(a.name ?? ''));
  if (!asset?.browser_download_url || !asset.name) {
    throw new Error(`Oxide release ${version} did not include ${wantAsset}`);
  }

  const downloadUrl = validateAllowedUrl(asset.browser_download_url, ALLOWED_GITHUB_HOSTS, testOrigin);
  const tmpArchive = path.join(options.serverDir, `.oxide-${randomUUID()}.zip`);
  await mkdir(options.serverDir, { recursive: true });
  try {
    options.onProgress?.({ phase: 'oxide-download', percent: 35, detail: `Downloading ${asset.name} (${version})…` });
    await streamDownloadToFile(downloadUrl, tmpArchive, {
      maxBytes: 64 * 1024 * 1024,
      signal: options.signal,
      headers: { 'user-agent': 'SeedHost/1.0 (github.com/seedhost/seedhost)' },
      validateUrl: (u) => { validateAllowedUrl(u.href, ALLOWED_GITHUB_HOSTS, testOrigin); },
    });

    options.onProgress?.({ phase: 'oxide-extract', percent: 75, detail: 'Installing Oxide/uMod into Rust server…' });
    await safeExtractZipInto(tmpArchive, options.serverDir);
    await mkdir(path.join(options.serverDir, 'oxide', 'plugins'), { recursive: true });
    await mkdir(path.join(options.serverDir, 'oxide', 'config'), { recursive: true });
    await mkdir(path.join(options.serverDir, 'oxide', 'data'), { recursive: true });

    const oxideMeta: OxideMetadata = {
      version,
      installedAt: Date.now(),
      assetName: asset.name,
    };
    await durableWriteJson(path.join(options.serverDir, '.seedhost-oxide.json'), oxideMeta, { ensureDir: true });
    options.onProgress?.({ phase: 'done', percent: 100, detail: `Oxide ${version} installed.` });
    return oxideMeta;
  } finally {
    await rm(tmpArchive, { force: true }).catch(() => undefined);
  }
}

export async function removeOxideToVanilla(options: {
  serverDir: string;
  steamCmdDir: string;
  onProgress?: (progress: RustInstallProgress) => void;
  testOnly?: RustInstallerTestOnly;
  signal?: AbortSignal;
}): Promise<void> {
  // Validating Steam AppID 258550 restores official vanilla managed DLLs while leaving oxide/plugins intact.
  await installOrUpdateRustServer({
    serverDir: options.serverDir,
    steamCmdDir: options.steamCmdDir,
    validate: true,
    onProgress: options.onProgress,
    testOnly: options.testOnly,
    signal: options.signal,
  });
  await rm(path.join(options.serverDir, '.seedhost-oxide.json'), { force: true }).catch(() => undefined);
}
