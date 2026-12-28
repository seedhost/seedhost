/* Mod drop: a mod that was just added turns into a block, flies off its card and lands in the Server chest, the
   Client pack chest, or splits into both. It only shows what already happened; no feature waits for it. */
'use strict';
(() => {
  const root = document.documentElement;
  const calm = () => root.dataset.motion === 'reduced' || root.dataset.motion === 'none' || matchMedia('(prefers-reduced-motion: reduce)').matches;
  const make = (tag, name, text) => { const node = document.createElement(tag); if (name) node.className = name; if (text !== undefined) node.textContent = text; return node; };
  const SIDES = { server: 'Server', client: 'Client pack' }, MAX_BLOCKS = 3, FLIGHT = 720;
  let layer = null, tray = null, trayBox = null, sides = null, leaveTimer = 0, flying = 0;

  function chest() {
    const box = make('div', 'chest'), body = make('div', 'chest-body'), lid = make('div', 'chest-lid');
    for (const face of ['back', 'far', 'floor', 'side', 'front']) body.append(make('i', face));
    for (const face of ['back', 'under', 'side', 'top', 'front', 'latch']) lid.append(make('i', face));
    body.append(lid); box.append(body); return box;
  }
  function open(totals) {
    clearTimeout(leaveTimer);
    if (tray) return;
    layer = make('div'); layer.id = 'mod-drop'; layer.setAttribute('aria-hidden', 'true');
    tray = make('div', 'drop-tray'); sides = {};
    for (const [side, label] of Object.entries(SIDES)) {
      const node = make('div', 'drop-side'); node.dataset.side = side;
      const name = make('span', 'drop-label', label), count = make('span', 'drop-count', String(totals[side]));
      name.append(count); node.append(chest(), name); tray.append(node);
      sides[side] = { node, count, incoming: 0, shown: totals[side] };
    }
    layer.append(tray); document.body.append(layer);
    // Measured before the tray slides in, so blocks aim at where the chests will be.
    trayBox = tray.getBoundingClientRect();
    for (const side of Object.values(sides)) { const box = side.node.querySelector('.chest-body').getBoundingClientRect(); side.end = { x: box.left + box.width / 2, y: box.top + box.height * .3 }; }
    if (!calm()) tray.animate([{ opacity: 0, transform: 'translate(-50%, 46px) scale(.94)' }, { opacity: 1, transform: 'translate(-50%, 0)' }], { duration: 260, easing: 'cubic-bezier(.16,1,.3,1)' });
  }
  function leaveSoon() {
    clearTimeout(leaveTimer);
    leaveTimer = setTimeout(async () => {
      if (flying || !layer) return;
      const old = layer, oldTray = tray; layer = tray = sides = null;
      if (!calm()) await oldTray.animate([{ opacity: 1, transform: 'translate(-50%, 0)' }, { opacity: 0, transform: 'translate(-50%, 34px) scale(.96)' }], { duration: 200, easing: 'ease-in', fill: 'forwards' }).finished.catch(() => {});
      old.remove();
    }, 1700);
  }

  // A name without a picture still gets its own steady colour.
  const tint = name => `hsl(${Array.from(name).reduce((sum, ch) => (sum * 31 + ch.codePointAt(0)) % 360, 7)} 46% 42%)`;
  function block(name, picture) {
    const node = make('div', 'drop-block'), cube = make('div', 'drop-cube');
    node.style.setProperty('--tint', tint(name));
    for (let i = 0; i < 6; i++) {
      const face = make('i');
      if (picture) { const image = make('img'); image.referrerPolicy = 'no-referrer'; image.alt = ''; image.src = picture; image.addEventListener('error', () => { face.textContent = name.slice(0, 1).toUpperCase(); }, { once: true }); face.append(image); }
      else face.textContent = name.slice(0, 1).toUpperCase();
      cube.append(face);
    }
    node.append(cube); return node;
  }
  function bit(x, y, color, dx, dy, duration, size = 6) {
    if (!layer) return;
    const node = make('div', 'drop-bit'); node.style.setProperty('--bit', color); node.style.width = node.style.height = size + 'px';
    layer.append(node);
    node.animate([{ transform: `translate(${x}px, ${y}px)`, opacity: 1 }, { transform: `translate(${x + dx * .7}px, ${y + dy}px)`, opacity: 1, offset: .45, easing: 'ease-in' }, { transform: `translate(${x + dx}px, ${y + dy + 46}px) scale(.3)`, opacity: 0 }], { duration, easing: 'ease-out' })
      .finished.catch(() => {}).finally(() => node.remove());
  }

  async function fly(name, picture, from, side, delay, lean) {
    const target = sides[side], host = layer; target.incoming++; flying++;
    target.node.classList.add('is-target');
    const end = target.end;
    const node = block(name, picture), glow = side === 'server' ? '#ffcf5c' : '#63f0c0';
    host.append(node);
    // Up off the card, over in an arc, and down into the chest from above.
    const peak = Math.max(40, Math.min(from.y, end.y - 70) - 70), points = 24, frames = [];
    const middle = { x: (from.x + end.x) / 2 + lean * 70, y: peak };
    for (let i = 0; i <= points; i++) {
      const t = i / points, u = 1 - t;
      const x = u * u * from.x + 2 * u * t * middle.x + t * t * end.x, y = u * u * from.y + 2 * u * t * middle.y + t * t * end.y;
      const size = t < .12 ? .8 + t * 3.4 : t > .8 ? 1.2 - (t - .8) * 4 : 1.2;
      frames.push({ transform: `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) scale(${size.toFixed(3)})`, offset: t });
    }
    const options = { duration: FLIGHT, delay, easing: 'cubic-bezier(.45,.05,.55,.95)', fill: 'both' };
    node.firstChild.animate([{ transform: 'rotateX(0) rotateY(0)' }, { transform: `rotateX(-24deg) rotateY(${lean < 0 ? -500 : 500}deg)` }], options);
    const path = node.animate(frames, options);
    const trail = setInterval(() => { const at = node.getBoundingClientRect(); if (path.playState === 'running' && Number(path.currentTime) > delay + 60) bit(at.left + at.width / 2, at.top + at.height / 2, glow, (Math.random() - .5) * 22, 6, 420, 5); }, 48);
    const lid = setTimeout(() => target.node.classList.add('is-open'), delay + FLIGHT * .42);
    try { await path.finished; } catch { /* The window is closing. */ }
    clearInterval(trail); clearTimeout(lid); node.remove();
    if (layer !== host) return; // Another world is open now.
    target.incoming--; flying--;
    target.count.textContent = String(++target.shown); target.count.classList.add('has-landed');
    if (!target.incoming) target.node.classList.remove('is-open');
    target.node.querySelector('.chest').animate([{ transform: 'none' }, { transform: 'translateY(4px) scale(1.12, .84)', offset: .28 }, { transform: 'translateY(-3px) scale(.95, 1.08)', offset: .6 }, { transform: 'none' }], { duration: 340, easing: 'ease-out' });
    target.count.animate([{ transform: 'scale(1.7)' }, { transform: 'none' }], { duration: 300, easing: 'cubic-bezier(.16,1,.3,1)' });
    for (let i = 0; i < 12; i++) { const a = -Math.PI * (i + .5) / 12; bit(end.x, end.y, i % 3 ? glow : '#fff', Math.cos(a) * (34 + Math.random() * 34), Math.sin(a) * (30 + Math.random() * 30), 520 + Math.random() * 180, 4 + Math.round(Math.random() * 4)); }
  }
  function say(side, text, still) {
    const label = make('div', 'drop-name', text); sides[side].node.querySelector('.drop-name')?.remove(); sides[side].node.append(label);
    label.style.transform = 'translateX(-50%)';
    if (!still) label.animate([{ opacity: 0, transform: 'translate(-50%, 14px) scale(.8)' }, { opacity: 1, transform: 'translate(-50%, 0)' }], { duration: 240, easing: 'cubic-bezier(.16,1,.3,1)' });
  }

  /** added: { server: [names], client: [names] } from the app's own read-back; totals: how many each side has now.
   *  from: the element the mod came from (may be gone or off screen). */
  async function play({ world = null, title, picture = null, from = null, added, totals }) {
    const used = Object.keys(SIDES).filter(side => added[side]?.length);
    if (!used.length || document.hidden) return false;
    const before = Object.fromEntries(Object.keys(SIDES).map(side => [side, Math.max(0, totals[side] - (added[side]?.length ?? 0))]));
    if (layer && layer.dataset.world !== String(world)) { layer.remove(); layer = tray = sides = null; flying = 0; }
    open(before); layer.dataset.world = String(world);
    const mine = layer;
    const extra = names => names.length > 1 ? `${title} +${names.length - 1}` : title;
    if (calm()) {
      for (const side of used) { const it = sides[side]; it.node.classList.add('is-target'); it.shown = totals[side]; it.count.textContent = String(totals[side]); it.count.classList.add('has-landed'); say(side, extra(added[side]), true); }
      leaveSoon(); return true;
    }
    const box = from?.isConnected ? from.getBoundingClientRect() : null;
    const seen = box && box.width && box.bottom > 0 && box.top < innerHeight;
    const start = seen ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : { x: trayBox.left + trayBox.width / 2, y: trayBox.top - 150 };
    if (seen) from.animate([{ transform: 'none' }, { transform: 'scale(.8)' }, { transform: 'scale(1.08)' }, { transform: 'none' }], { duration: 360, easing: 'ease-out' });
    await Promise.all(used.map(async side => {
      const names = added[side], blocks = names.slice(0, MAX_BLOCKS), lean = used.length > 1 ? (side === 'server' ? -1 : 1) : 0;
      // The mod itself leads; anything it brought along follows it in.
      await Promise.all(blocks.map((name, i) => fly(i ? name : title, i ? null : picture, start, side, 120 + i * 130, lean)));
      if (layer !== mine) return;
      sides[side].shown = Math.max(sides[side].shown, totals[side]); sides[side].count.textContent = String(sides[side].shown);
      say(side, extra(names));
    }));
    if (!flying && layer === mine) leaveSoon();
    return true;
  }
  window.seedModDrop = { play };
})();
