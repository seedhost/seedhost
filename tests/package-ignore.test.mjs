import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PACKAGE_IGNORE, PACKAGE_MUST_NOT_CONTAIN } from '../tools/package-ignore.mjs';

const ignored = (p) => PACKAGE_IGNORE.some((re) => re.test(p));

test('release packages leave out developer material and source maps', () => {
  for (const p of ['/docs', '/docs/accounts.md', '/docs/redesign/design-system.md', '/tsconfig.json', '/CONTRIBUTING.md', '/CODE_OF_CONDUCT.md',
    '/dist/apps/desktop/main.js.map', '/dist/src/core/updater.js.map', '/AGENTS.md', '/src', '/tests/a.test.mjs', '/tools/x.mjs', '/.git', '/.github/workflows/ci.yml']) {
    assert.equal(ignored(p), true, p + ' should be left out');
  }
});

test('desktop installers never include local Premium credentials', () => {
  for (const file of ['.env', '.premium.test.env', 'premium.env', '.env.local', '.premium.live.env', 'config/premium.env']) {
    assert.equal(ignored('/' + file), true, file);
  }
  assert.ok(PACKAGE_MUST_NOT_CONTAIN.includes('.premium.test.env'));
});

test('release packages keep what the app runs on', () => {
  for (const p of ['/package.json', '/LICENSE', '/README.md', '/CHANGELOG.md', '/SECURITY.md', '/dist/apps/desktop/main.js', '/dist/src/core/updater.js',
    '/apps/desktop/index.html', '/apps/desktop/renderer.js', '/apps/desktop/public-account-service.json', '/node_modules/selfsigned/index.js',
    '/node_modules/some-dep/index.js.map']) {
    assert.equal(ignored(p), false, p + ' must stay in the package');
  }
});

test('the post-package checks cover each new exclusion', () => {
  for (const p of ['docs', 'tsconfig.json', 'dist/apps/desktop/main.js.map']) assert.ok(PACKAGE_MUST_NOT_CONTAIN.includes(p), p);
});

test('nothing the app loads at runtime lives under docs/', async () => {
  for (const file of ['apps/desktop/index.html', 'apps/desktop/main.ts', 'apps/desktop/renderer.js']) {
    const source = await readFile(file, 'utf8');
    const codeOnly = source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->/g, '');
    // Links to docs on GitHub are fine; local paths into docs/ are not.
    assert.doesNotMatch(codeOnly.replace(/https:\/\/github\.com\/[^'"\s)]+/g, ''), /['"(]\.{0,2}\/?docs\//, file);
  }
});

test('Local work notes stay out of both desktop packages, and all referenced scripts ship', async () => {
  for (const name of ['SEEDHOST_LOCAL_NOTES.md', 'release-checks.md', 'private handoff.md']) assert.ok(ignored('/' + name), name);
  const index = await readFile('apps/desktop/index.html', 'utf8');
  const scripts = [...index.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map(m => 'apps/desktop/' + m[1]);
  assert.ok(scripts.includes('apps/desktop/premium.js'));
  for (const script of scripts) {
    assert.equal(ignored('/' + script), false, script);
    assert.ok((await readFile(script, 'utf8')).length > 0, script);
  }
});
