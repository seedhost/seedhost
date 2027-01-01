import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';

const desktop = 'apps/desktop/';
const files = (await readdir(desktop)).filter(p => p.endsWith('.js'));
const sources = await Promise.all(files.map(file => readFile(desktop + file, 'utf8')));

test('All desktop scripts use native DOM creation, with no runtime markup or privileged imports', () => {
  const forbidden = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|DOMParser|createContextualFragment)\b|\bdocument\.write(?:ln)?\s*\(|\brequire\s*\(|(?:from\s*|import\s*\(?)['"](?:electron|node:)|\b(?:process\.env|Buffer\.from|__dirname)\b/;
  const hits = files.flatMap((file, i) => sources[i].split('\n').flatMap((line, n) => forbidden.test(line) ? [`${file}:${n + 1}`] : []));
  assert.deepEqual(hits, []);
});

test('Every desktop fragment is an inert, unique HTML template, used once by the corresponding view', async () => {
  const html = await readFile(desktop + 'index.html', 'utf8');
  const ids = Array.from(html.matchAll(/<template id="([^"]+)">/g), match => match[1]);
  const used = Array.from(sources.join('\n').matchAll(/seedDom\.fragment\('([^']+)'\)/g), match => match[1]);
  assert.ok(used.length > 0);
  assert.equal(ids.length, new Set(ids).size);
  assert.deepEqual(used.sort(), ids.sort());
  for (const match of html.matchAll(/<template [^>]+>([\s\S]*?)<\/template>/g)) {
    assert.doesNotMatch(match[1], /<script\b|\son\w+\s*=/i);
  }
});
