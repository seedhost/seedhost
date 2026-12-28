import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

const desktop = new URL('../apps/desktop/', import.meta.url);
const scenes = ['orchard', 'desert', 'coast', 'mushroom', 'autumn', 'vista', 'canyon', 'icespikes', 'jungle', 'mangrove', 'icebergs', 'redwood', 'palegarden', 'alpine', 'rust'];

function webpSize(name) {
  const file = readFileSync(new URL('worlds/' + name, desktop));
  assert.equal(file.toString('latin1', 0, 4) + file.toString('latin1', 8, 12), 'RIFFWEBP', name);
  const kind = file.toString('latin1', 12, 16);
  if (kind === 'VP8X') return { file, width: file.readUIntLE(24, 3) + 1, height: file.readUIntLE(27, 3) + 1 };
  assert.equal(kind, 'VP8 ', name);
  return { file, width: file.readUInt16LE(26) & 0x3fff, height: file.readUInt16LE(28) & 0x3fff };
}

test('every landscape ships a day and night view, small copies of both, and moving footage', () => {
  const seen = new Set();
  for (const scene of scenes) {
    for (const light of ['day', 'night']) {
      const full = webpSize(`${scene}-${light}.webp`), small = webpSize(`thumb-${scene}-${light}.webp`);
      assert.ok(full.width >= 1600, `${scene}-${light} fills a window: ${full.width}`);
      assert.ok(Math.abs(full.width / full.height - 16 / 9) < .02, `${scene}-${light} is 16:9`);
      assert.ok(small.width < full.width && small.file.length < 150 * 1024, `${scene}-${light} small copy is small`);
      const hash = createHash('sha256').update(full.file).digest('hex');
      assert.ok(!seen.has(hash), `${scene}-${light}: duplicate scene`); seen.add(hash);
    }
    const film = readFileSync(new URL(`worlds/${scene}.webm`, desktop));
    assert.equal(film.subarray(0, 4).toString('hex'), '1a45dfa3', `${scene}: WebM`);
    assert.ok(film.length < 4 * 1024 * 1024, `${scene}: footage stays under 4 MB`);
  }
});

test('every picture the styles and page name is in the app', () => {
  const sources = [...readdirSync(desktop).filter(name => name.endsWith('.css')), 'index.html'];
  let checked = 0;
  for (const source of sources) {
    const text = readFileSync(new URL(source, desktop), 'utf8');
    for (const [, name] of text.matchAll(/(?:url\(\s*|src=)['"]([\w./-]+\.(?:png|webp|webm|jpg))['"]/g)) {
      assert.ok(existsSync(new URL(name, desktop)), `${source} uses ${name}`); checked++;
    }
  }
  assert.ok(checked > 50, `checked ${checked}`);
});
