// Window-size day and night panoramas of the same voxel worlds as the card art (render-world-scenes.mjs).
// Adds what a full window needs: cast sun and moon shadows, soft corner occlusion, water that reflects, lanterns.
// Run: node tools/render-world-panoramas.mjs [scene…] [--size=1920x1200] [--samples=2] [--out=dir]   (needs ffmpeg for WebP)
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, volume, scenes, id, rgb, rand, noise, ground, leaves, stride, layer, sea, C, S, reed, sand, redSand, snow, silver, bark, pineLog, cherryLog, cactus, turf, olive, dirt } from './render-world-scenes.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const [W, H] = option('size', '1920x1200').split('x').map(Number);
const samples = Number(option('samples', 2));
const out = path.resolve(option('out', fileURLToPath(new URL('../apps/desktop/worlds', import.meta.url))));
const focal = W * 434 / 960;
const { abs, sin, floor, max, min, hypot, sqrt } = Math;
const clamp = x => min(1, max(0, x));
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const mul = (a, b) => [a[0] * b[0], a[1] * b[1], a[2] * b[2]];
const tint = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const unit = v => { const l = hypot(...v); return v.map(c => c / l); };
// Camera terms (right, up, forward) to world axes.
const world = ([r, u, f]) => unit([r * C + f * S, u, f * C - r * S]);
const LANTERN = 0xffcf59, POST = 0x5d4128;
const horizons = { grove: .47, alpine: .53, mesa: .5, lagoon: .46, birch: .48, canyon: .54, coast: .45, orchard: .47, fjord: .51, marsh: .47, highlands: .46, sunset: .49, rust: .49 };
const lanternSpots = [[-2.6, 10], [4.2, 13], [-8, 17], [9, 21], [1.5, 26], [-15, 27]];

function placeLanterns() {
  const lamps = [];
  for (const [u, d] of lanternSpots) {
    for (let step = 0; step < 6; step++) {
      const x = Math.round((u + step * .8) * C + d * S), z = Math.round(d * C - (u + step * .8) * S);
      let y = sea;
      while (volume[id(x, y, z)]) y++;
      const base = volume[id(x, y - 1, z)];
      if (y <= sea || leaves.has(base) || volume[id(x, y + 1, z)] || volume[id(x, y + 2, z)]) continue;
      volume[id(x, y, z)] = POST; volume[id(x, y + 1, z)] = LANTERN;
      lamps.push([x + .5, y + 1.5, z + .5]);
      break;
    }
  }
  return lamps;
}

function painter(name, night, lamps) {
  const [eye, , skyHex, mistHex, waterHex] = scenes[name];
  const low = name === 'sunset' || name === 'rust', dusk = name === 'marsh';
  const oy = sea + eye, horizon = H * horizons[name];
  let zenith = rgb(skyHex), haze = rgb(mistHex), lake = rgb(waterHex);
  let sun = world(low ? [-.62, .34, .55] : [-.66, .62, -.3]);
  let sunCol = low ? [1.02, .66, .42] : dusk ? [.62, .6, .78] : [.8, .74, .6];
  let ambient = low ? [.5, .43, .5] : dusk ? [.42, .46, .66] : [.44, .5, .62];
  if (name === 'alpine') { sunCol = tint(sunCol, .8); ambient = tint(ambient, .86); }
  if (night) {
    zenith = [9, 14, 34]; haze = low ? [48, 42, 70] : dusk ? [44, 46, 82] : [34, 50, 88]; lake = tint(lake, .2).map((c, n) => c + [4, 8, 20][n]);
    sun = world([.46, .6, .62]); sunCol = [.17, .23, .36]; ambient = [.1, .135, .235];
  }
  const cloudOffset = Object.keys(scenes).indexOf(name) * 37;
  const moonU = .43, moonV = .335;
  function skyColor(dx, dy, dz) {
    const f = dx * S + dz * C, u = f > .05 ? (dx * C - dz * S) / f : 9, v = f > .05 ? dy / f : dy * 4;
    let color = mix(haze, zenith, sqrt(clamp(v * (night ? 1.9 : 2.1))));
    if (night) {
      const a = floor(u * 210), b = floor(v * 210), star = rand(a, 52, b);
      if (v > .03 && star < .0034) color = mix(color, star < .0008 ? [255, 236, 205] : [205, 220, 255], .3 + 140 * star);
      if (v > .0 ) color = mix(color, [92, 112, 176], .34 * clamp(1 - hypot(u - moonU, v - moonV) / .42) ** 2);
      const mu = (u - moonU) * 24, mv = (v - moonV) * 24;
      if (max(abs(mu), abs(mv)) < 1) return rand(floor(mu * 4), 7, floor(mv * 4)) < .24 ? [205, 212, 228] : [238, 241, 250];
    } else if (low) {
      const cu = -.42, cv = .16;
      color = mix(color, [255, 176, 74], .9 * clamp(1 - hypot(u - cu, (v - cv) * 1.25) / .85));
      if (max(abs(u - cu), abs(v - cv)) < .05) return [255, 252, 214];
    }
    if (v > .04) {
      const cloud = h => { const i = floor((u * C + S) * h), k = floor((C - u * S) * h); return noise(i / 3 + cloudOffset, k / 3) + rand(i, 12, k) * .47 > .8; };
      const bottom = cloud(4.6 / v);
      if (bottom || cloud(4.81 / v)) {
        const base = night ? [38, 50, 84] : low ? [255, 184, 132] : dusk ? [118, 114, 152] : [250, 252, 255];
        return mix(color, tint(base, bottom ? .88 : 1), (night ? .6 : .88) * clamp((v - .04) * 14));
      }
    }
    return color;
  }
  const solid = (x, y, z) => { const c = volume[id(x, y, z)]; return c && c !== reed && y < 70; };
  // Anything between a point and the light. Leaves let a little through, so canopies dapple.
  function blocked(px, py, pz, d, limit) {
    let x = floor(px), y = floor(py), z = floor(pz), light = 1;
    const ix = d[0] > 0 ? 1 : -1, iy = d[1] > 0 ? 1 : -1, iz = d[2] > 0 ? 1 : -1;
    const tx = abs(1 / d[0]), ty = abs(1 / d[1]), tz = abs(1 / d[2]);
    let a = (ix > 0 ? x + 1 - px : px - x) * tx, b = (iy > 0 ? y + 1 - py : py - y) * ty, c = (iz > 0 ? z + 1 - pz : pz - z) * tz, t = 0;
    for (let n = 0; n < 90; n++) {
      if (a < b && a < c) { t = a; a += tx; x += ix; } else if (b < c) { t = b; b += ty; y += iy; } else { t = c; c += tz; z += iz; }
      if (t > limit || y >= 70 || y < sea) return light;
      if (x < -238 || x > 268 || z < -30 || z > 476) return light;
      const cell = volume[id(x, y, z)];
      if (!cell || cell === reed || cell === LANTERN) continue;
      if (leaves.has(cell)) { light *= .55; if (light < .12) return .08; } else return 0;
    }
    return light;
  }
  function sprig(i, j, seed, soil) {
    const dry = soil === redSand;
    const bloom = name === 'highlands' ? .18 : name === 'grove' ? .09 : name === 'orchard' ? .085 : dusk || low ? 0 : .026;
    if (!dry && seed < bloom) {
      const center = 9 + floor(seed * 117) % 4, row = abs(j - center), col = abs(i);
      if (row < 3 && row + col < 4 && !(j > center && !i && seed < bloom * .51)) {
        if (j === center && col <= 1) return [255, 182, 23];
        const petal = name === 'orchard' ? 0xffc6dc : seed < bloom * .51 ? 0xf23527 : seed < bloom * .82 ? 0xffd820 : 0xfffeef;
        return tint(rgb(petal), j < center ? .87 : 1);
      }
      if (j < center && (i === 0 || abs(i) === j - 2 && j < 6 || i === -1 && j < 4)) return [58, 116, 29];
      return null;
    }
    const blade = i - Math.sign(i) * floor(j * (dry ? .43 : .12 + seed * .26));
    const length = floor(4 + rand(blade, 32, floor(seed * 41)) * 9) - abs(blade);
    if (abs(blade) > 5 || j >= length || (dry && blade % 3)) return null;
    const tuft = dry ? 0xa4733b : soil === turf ? 0x498b43 : soil === olive ? 0x99953d : 0x71a638;
    return tint(rgb(tuft), .52 + rand(blade, 13, j) * .37 + j * .046);
  }
  // Warm light from the lanterns: strong at night, barely there by day.
  function lampLight(p, n) {
    let k = 0;
    for (const lamp of lamps) {
      const v = [lamp[0] - p[0], lamp[1] - p[1], lamp[2] - p[2]], dist = hypot(...v);
      if (dist > 21) continue;
      const d = v.map(c => c / dist + 1e-6), facing = n ? max(0, d[0] * n[0] + d[1] * n[1] + d[2] * n[2]) * .85 + .15 : .7;
      const seen = dist < 1.1 ? 1 : blocked(p[0] + d[0] * .02, p[1] + d[1] * .02, p[2] + d[2] * .02, d, dist - .9);
      k += facing * seen * 5.2 / (1 + dist * dist * .2) * (1 - dist / 21);
    }
    return tint([1, .66, .3], min(1.7, k) * (night ? 1.05 : .06));
  }
  const lit = (albedo, p, n, ao, shade = 1) => {
    const facing = n ? max(0, sun[0] * n[0] + sun[1] * n[1] + sun[2] * n[2]) : .62;
    const seen = facing > 0 ? blocked(p[0] + (n ? n[0] : 0) * .01 + sun[0] * .01, p[1] + (n ? n[1] : 0) * .01 + sun[1] * .01, p[2] + (n ? n[2] : 0) * .01 + sun[2] * .01, sun, 90) : 0;
    const up = n ? .74 + .26 * n[1] + .07 * abs(n[0]) : .9, lamp = lampLight(p, n);
    return [0, 1, 2].map(c => albedo[c] * shade * (sunCol[c] * facing * seen * 1.18 + ambient[c] * up * ao + lamp[c] * (.55 + .45 * ao)));
  };
  const fogged = (color, t) => mix(color, haze, clamp((t - 24) / 128) ** (night ? 1.5 : 1.9));

  function trace(px, py, pz, dx, dy, dz, bounce) {
    dx ||= 1e-7; dy ||= 1e-7; dz ||= 1e-7;
    const ix = Math.sign(dx), iy = Math.sign(dy), iz = Math.sign(dz), tx = abs(1 / dx), ty = abs(1 / dy), tz = abs(1 / dz);
    let x = floor(px), y = floor(py), z = floor(pz);
    let a = (ix > 0 ? x + 1 - px : px - x) * tx, b = (iy > 0 ? y + 1 - py : py - y) * ty, c = (iz > 0 ? z + 1 - pz : pz - z) * tz, t = 0, face = 1;
    const depth0 = px * S + pz * C;
    while (y < 70 && y >= sea && t < 165) {
      const cell = volume[id(x, y, z)];
      if (!cell && !bounce && t < 46) {
        const soil = volume[id(x, y - 1, z)];
        if (ground.has(soil) || soil === redSand) {
          const seed = rand(x, 56 + cloudOffset, z), plane = (x + .5) * S + (z + .5) * C - depth0;
          const density = soil === redSand ? .12 : name === 'highlands' ? .68 : .39;
          if (seed < density && plane >= t && plane < min(a, b, c)) {
            const lx = (px + dx * plane - x - .5) * C - (pz + dz * plane - z - .5) * S, blade = sprig(floor(lx * 16), floor((py + dy * plane - y) * 16), seed, soil);
            if (blade) return fogged(lit(blade, [px + dx * plane, py + dy * plane, pz + dz * plane], null, .95, 1.12), plane);
          }
        }
      }
      if (cell === reed) {
        const plane = (x + .5) * S + (z + .5) * C - depth0;
        if (plane >= t && plane < min(a, b, c)) {
          const col = floor(((px + dx * plane - x - .5) * C - (pz + dz * plane - z - .5) * S) * 16), row = floor((py + plane * dy - y) * 16);
          if (abs(col) < 7 && col % 4 && (row < 13 || !(col % 2))) return fogged(lit(tint(rgb(cell), row % 7 ? .69 + .47 * rand(col, 31, x) : .54), [px + dx * plane, py + dy * plane, pz + dz * plane], null, 1), plane);
        }
      } else if (cell) {
        const X = px + t * dx, Y = py + t * dy, Z = pz + t * dz;
        const n = face === 0 ? [-ix, 0, 0] : face === 1 ? [0, -iy, 0] : [0, 0, -iz];
        let color = cell;
        const scale = t > 74 ? 4 : t > 44 ? 8 : 16, i = floor((n[0] ? Z : X) * scale), j = floor((n[1] ? Z : Y) * scale), grain = rand(i, face, j);
        if (color === LANTERN) {
          const fx = ((n[0] ? Z : X) % 1 + 1) % 1, fy = (((n[1] ? Z : Y) % 1) + 1) % 1, frame = min(fx, fy, 1 - fx, 1 - fy) < .125;
          if (frame) return fogged(tint([92, 66, 40], night ? .8 : .95), t);
          return fogged(tint(grain < .4 ? [255, 214, 120] : [255, 234, 168], night ? 1 : .93), t * .7);
        }
        let texture = .79 + floor(grain * 6) * .08;
        if (ground.has(color) && !n[1] && Y - y < .73 + rand(i, y, z) * .14) color = dirt;
        if (color === silver && rand(floor(i / 4), 5, j) < .16) color = 0x39302a;
        if (leaves.has(color)) texture = grain < .17 ? .42 : .72 + floor(grain * 6) * .1;
        if (color === bark || color === pineLog || color === cherryLog || color === POST) texture *= .72 + rand(i, 11, floor(j / 6)) * .55;
        if (color === cactus) texture *= i % 3 === 0 ? .65 : 1.14;
        if (t > 30) texture = .4 + .6 * texture;
        if (color === snow || color === sand || color === redSand) texture = .7 + texture * .3;
        // Corner occlusion, blended across the face.
        const cx = x + n[0], cy = y + n[1], cz = z + n[2];
        const p = n[0] ? [0, 1, 0] : [1, 0, 0], q = n[2] ? [0, 1, 0] : [0, 0, 1];
        const fp = n[0] ? Y - y : X - x, fq = n[2] ? Y - y : Z - z;
        const corner = (g, h) => { const s1 = solid(cx + p[0] * g, cy + p[1] * g, cz + p[2] * g), s2 = solid(cx + q[0] * h, cy + q[1] * h, cz + q[2] * h);
          return s1 && s2 ? .42 : 1 - .2 * (Boolean(s1) + Boolean(s2) + Boolean(solid(cx + p[0] * g + q[0] * h, cy + p[1] * g + q[1] * h, cz + p[2] * g + q[2] * h))); };
        const ao = t > 90 ? .92 : (corner(-1, -1) * (1 - fp) + corner(1, -1) * fp) * (1 - fq) + (corner(-1, 1) * (1 - fp) + corner(1, 1) * fp) * fq;
        return fogged(lit(rgb(color), [X, Y, Z], n, ao, texture), t);
      }
      if (a < b && a < c) { t = a; a += tx; x += ix; face = 0; } else if (b < c) { t = b; b += ty; y += iy; face = 1; } else { t = c; c += tz; z += iz; face = 2; }
      if (x < -238 || x > 268 || z < -30 || z > 476) break;
    }
    if (y >= sea) return skyColor(dx, dy, dz);
    t = (sea - py) / dy;
    const X = px + t * dx, Z = pz + t * dz;
    if (dusk && t < 48 && noise(X / 6, Z / 6) > .1 && rand(floor(X), 17, floor(Z)) < .39) {
      const i = X - floor(X) - .5, k = Z - floor(Z) - .5;
      if (abs(i) + abs(k) < .23 && rand(floor(X), 47, floor(Z)) < .25) return lit([255, 193, 215], [X, sea + .02, Z], [0, 1, 0], 1);
      if (abs(i) + abs(k) < .72 && (i < .14 || k > -.08)) return lit([73, 167, 128], [X, sea + .02, Z], [0, 1, 0], 1);
    }
    const wave = noise(floor(X * 8) / 5, floor(Z * 8) / 2), pool = noise(X / 5, Z / 6);
    let color = tint(lake, .9 + floor(wave * 3) * .05 + pool * .14);
    if (!bounce) {
      const ripple = noise(floor(X * 6) / 3, floor(Z * 6) / 1.6) * .035, length = hypot(dx, dy, dz);
      const mirror = trace(X, sea + .01, Z, dx + ripple * length, abs(dy) + abs(ripple) * .4, dz, true);
      const grazing = (1 - abs(dy) / length) ** 4;
      color = mix(color, mirror, .16 + .62 * grazing);
      const lamp = lampLight([X, sea + .02, Z], [0, 1, 0]); color = color.map((v, k) => v + lamp[k] * 60);
      if (blocked(X, sea + .02, Z, sun, 90) < .5) color = tint(color, .84);
    }
    return mix(color, haze, .74 * clamp((t - 34) / 105));
  }
  const pixels = Buffer.alloc(W * H * 3);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const sum = [0, 0, 0];
    for (let k = 0; k < samples * samples; k++) {
      const u = (i + ((k % samples) + .5) / samples - W / 2) / focal, v = (horizon - j - (floor(k / samples) + .5) / samples) / focal;
      const color = trace(.5, oy, .5, C * u + S, v, C - u * S, false);
      for (let n = 0; n < 3; n++) sum[n] += min(255, color[n]);
    }
    for (let n = 0; n < 3; n++) {
      // Roll highlights off instead of clipping them.
      const c = sum[n] / (samples * samples) / 255, soft = c < .82 ? c : .82 + (c - .82) * .82;
      pixels[(j * W + i) * 3 + n] = Math.round(clamp(soft) * 255);
    }
  }
  return pixels;
}

mkdirSync(out, { recursive: true });
const asked = args.filter(a => !a.startsWith('--')), times = option('time', 'day,night').split(',');
for (const name of asked.length ? asked : Object.keys(scenes)) {
  build(name);
  const lamps = placeLanterns();
  for (const time of times) {
    const started = Date.now(), pixels = painter(name, time === 'night', lamps), file = path.join(out, `${name}-${time}.webp`);
    const run = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${W}x${H}`, '-i', '-', '-c:v', 'libwebp', '-quality', option('quality', '82'), '-compression_level', '6', file], { input: pixels, maxBuffer: 1 << 28 });
    if (run.status !== 0) throw new Error(run.stderr?.toString() || run.error?.message || 'ffmpeg failed');
    console.log(`${name}-${time}.webp ${lamps.length} lanterns ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
}
