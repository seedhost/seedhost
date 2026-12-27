// Decides which tests a change needs in CI. Prints "full", or "light:<changed test files>" when no app code changed.
//   node tools/ci-scope.mjs <commit to compare HEAD with>
// Light still builds, and runs the changed tests plus every test that reads docs, packaging or workflow files.
// Anything not listed here, and any doubt, means full. Releases never ask: release.yml always runs everything.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NOT_APP_CODE = [/^[\w.-]+\.md$/, /^docs\//, /^packaging\//, /^\.github\/(?!workflows\/(?:ci|tests)\.yml$)/, /^tools\/package-installer\.mjs$/];
const TEST = /^tests\/([\w.-]+\.test\.(?:mjs|ts))$/;

export function scopeOf(files) {
  if (!files.length) return 'full';
  const tests = [];
  for (const file of files) {
    const name = file.match(TEST)?.[1];
    if (name) tests.push(name);
    else if (!NOT_APP_CODE.some((pattern) => pattern.test(file))) return 'full';
  }
  return 'light:' + tests.join(',');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Without --no-renames, moving an app file into docs/ would list only its new name.
  const base = process.argv[2] ?? '';
  const diff = /^[0-9a-f]{40}$|^HEAD\^1$/.test(base) ? spawnSync('git', ['diff', '--name-only', '--no-renames', base, 'HEAD'], { encoding: 'utf8' }) : null;
  const files = diff?.status === 0 ? diff.stdout.split('\n').filter(Boolean) : [];
  console.error(files.length ? 'Changed:\n' + files.join('\n') : 'Could not tell what changed');
  console.log(scopeOf(files));
}
