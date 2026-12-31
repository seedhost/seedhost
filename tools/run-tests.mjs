import { mkdir, readdir, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { testRunnerArgs } from './test-runner-args.mjs';

const coreOnly = process.argv.includes('--core');
const option = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
// CI only. --shard=2/4 runs every fourth file; --scope is what tools/ci-scope.mjs printed.
const shard = option('shard'), scope = option('scope') || 'full';
if (shard !== undefined && !/^[1-9]\d*\/[1-9]\d*$/.test(shard)) throw new Error('Use --shard=<number>/<count>');
if (scope !== 'full' && !/^light:[\w.,-]*$/.test(scope)) throw new Error('Unknown --scope');
const changedTests = scope === 'full' ? [] : scope.slice('light:'.length).split(',').filter(Boolean).map((name) => name.replace(/\.(?:mjs|ts)$/, ''));
const READS_NON_APP_FILES = /\.md\b|\bdocs\b|\bpackaging\b|\.github\b|package-installer/;
// A test file can import another one, so a changed test also selects the tests that name it.
const inScope = (filePath, source) => scope === 'full' || READS_NON_APP_FILES.test(source)
  || changedTests.some((name) => path.basename(filePath).replace(/\.m?js$/, '') === name || source.includes(name));
const GUI_TEST_PATTERN = /\bplaywright\b|from\s+['"]electron['"]|require\(\s*['"]electron['"]\s*\)|dashboard-fixture|ui-renderer-fixture|desktop-test-setup|tools\/desktop-[a-z-]+-check\.mjs/;

async function selectFiles(dirUrl, suffix) {
  const entries = (await readdir(dirUrl)).filter((f) => f.endsWith(suffix)).sort();
  const paths = entries.map((f) => fileURLToPath(new URL(f, dirUrl)));
  if (!coreOnly && scope === 'full') return paths;
  const headless = [];
  for (const filePath of paths) {
    const source = await readFile(filePath, 'utf8');
    if ((!coreOnly || !GUI_TEST_PATTERN.test(source)) && inScope(filePath, source)) headless.push(filePath);
  }
  return headless;
}

const files = await selectFiles(new URL('../dist/tests/', import.meta.url), '.test.js');
const extraFiles = await selectFiles(new URL('../tests/', import.meta.url), '.test.mjs');
if (scope === 'full' ? !files.length : !files.length && !extraFiles.length) throw new Error('No test files found');
console.log(`Test files: ${files.length + extraFiles.length}${shard ? `, part ${shard}` : ''}${scope === 'full' ? '' : ', no app code changed'}`);

// Ensure tests always have an isolated disposable scratch directory even when TMPDIR is unset (e.g. Windows/CI).
// Canonicalize via realpath so Windows 8.3 short paths (such as C:\Users\RUNNER~1\... on GitHub Actions) match realpath() checks.
const env = { ...process.env };
if (!env.TMPDIR) {
  const fallbackScratch = path.join(os.tmpdir(), 'seedhost-test-scratch');
  await mkdir(fallbackScratch, { recursive: true });
  env.TMPDIR = await realpath(fallbackScratch);
} else if (process.platform === 'win32' && /~\d+(?:[\\/]|$)/.test(env.TMPDIR)) {
  env.TMPDIR = await realpath(env.TMPDIR).catch(() => env.TMPDIR);
}
// os.tmpdir() reads these two on Windows.
if (process.platform === 'win32') env.TEMP = env.TMP = await realpath(os.tmpdir()).catch(() => os.tmpdir());

// Headed Electron and real TLS/process fixtures share one host; leave CPU/I/O headroom.
// Bound worker count rather than relaxing product deadlines or skipping expensive suites.
// Paths relative to the repository: hundreds of full paths exceed Windows' command-line limit in a deep folder.
const root = fileURLToPath(new URL('../', import.meta.url));
const child = spawn(
  process.execPath,
  [...testRunnerArgs(), ...(shard ? [`--test-shard=${shard}`] : []), ...[...files, ...extraFiles].map((file) => path.relative(root, file))],
  { stdio: 'inherit', env, cwd: root },
);
child.on('error', (e) => {
  console.error(e);
  process.exitCode = 1;
});
child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});
