/* Stage: puts the open world's landscape behind the app and moves its light.
   Night = stopped, dawn = starting, day = running, dusk = stopping. It only reads the page; nothing depends on it. */
'use strict';
(() => {
  const root = document.documentElement, body = document.body, $ = id => document.getElementById(id);
  const calm = () => root.dataset.motion === 'reduced' || root.dataset.motion === 'none' || matchMedia('(prefers-reduced-motion: reduce)').matches;
  const SCENES = ['alpine', 'mesa', 'grove', 'lagoon', 'birch', 'canyon', 'coast', 'orchard', 'fjord', 'marsh', 'highlands', 'sunset'];
  // Same rule as the cards in dashboard.js: a world keeps its landscape through renames and reordering.
  const card = id => document.querySelector(`#server-list .server-row[data-server-id="${CSS.escape(id)}"]`);
  const sceneOf = id => card(id)?.dataset.scene || SCENES[Array.from(id).reduce((sum, ch, i) => sum + (i + 1) * ch.charCodeAt(0), 0) % SCENES.length];
  const div = name => { const node = document.createElement('div'); node.className = name; return node; };

  const stage = div(''); stage.id = 'stage'; stage.setAttribute('aria-hidden', 'true');
  const drift = div('stage-drift'), canvas = document.createElement('canvas');
  stage.append(drift, canvas, div('stage-shade'), div('stage-dim'));
  body.prepend(stage);

  // ---- which world, which light
  let view = null, preview = null;
  function show(scene, light) {
    if (view?.dataset.scene === scene) { if (view.dataset.light !== light) view.dataset.light = light; return; }
    const old = view;
    view = div('stage-view'); view.dataset.scene = scene; view.dataset.light = light;
    view.append(div('stage-night'), div('stage-day'), div('stage-dawn'));
    if (old && !calm()) view.classList.add('is-coming');
    if (!old) { const day = view.children[1]; day.style.transition = 'none'; setTimeout(() => { day.style.transition = ''; }, 1500); }
    drift.append(view);
    if (old) { void view.offsetWidth; view.classList.remove('is-coming'); setTimeout(() => old.remove(), calm() ? 0 : 750); }
    seed(scene);
  }
  function lightOf(id, open) {
    if (open) { const phase = document.querySelector('.server-workspace-header')?.dataset.phase; if (phase === 'starting') return 'dawn'; if (phase === 'stopping') return 'dusk'; if (phase === 'running') return 'day'; }
    const led = document.querySelector(`.rail-server[data-server-id="${CSS.escape(id)}"] .led`)?.classList;
    return led?.contains('is-on') || card(id)?.classList.contains('is-hosted-elsewhere') ? 'day' : led?.contains('is-busy') ? 'dawn' : 'night';
  }
  function sync() {
    const page = document.querySelector('.page:not([hidden])')?.id, world = body.classList.contains('in-workspace');
    body.dataset.stage = world && page === 'operate-panel' ? 'world' : page === 'home-panel' ? 'home' : 'tool';
    const rail = [...document.querySelectorAll('.rail-server')];
    for (const item of rail) if (!item.dataset.scene) item.dataset.scene = sceneOf(item.dataset.serverId);
    const id = (page === 'home-panel' && preview && card(preview) ? preview : null)
      ?? document.querySelector('.rail-server[aria-current="page"]')?.dataset.serverId
      ?? document.querySelector('#server-list .server-row.is-current')?.dataset.serverId ?? rail[0]?.dataset.serverId;
    if (id) show(sceneOf(id), lightOf(id, world)); else show('grove', 'day');
  }
  let queued = 0;
  const later = () => { cancelAnimationFrame(queued); queued = requestAnimationFrame(sync); };
  const watch = new MutationObserver(later);
  for (const node of [$('rail-servers'), $('server-list')]) if (node) watch.observe(node, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'aria-current', 'data-scene'] });
  const header = document.querySelector('.server-workspace-header');
  if (header) watch.observe(header, { attributes: true, attributeFilter: ['data-phase', 'hidden'] });
  // Reaching for a world on Home shows you that place.
  let hoverTimer = 0;
  const reach = event => { const row = event.target.closest?.('.server-row'); if (!row || row.dataset.serverId === preview) return; clearTimeout(hoverTimer); hoverTimer = setTimeout(() => { preview = row.dataset.serverId; sync(); }, 110); };
  $('server-list')?.addEventListener('pointerover', reach);
  $('server-list')?.addEventListener('focusin', reach);
  $('server-list')?.addEventListener('pointerleave', () => clearTimeout(hoverTimer));

  // ---- air: a few block-shaped motes that belong to the place, and a slight parallax
  const ctx = canvas.getContext('2d'), AIR = { alpine: 'snow', fjord: 'snow', orchard: 'petal', mesa: 'dust', canyon: 'dust', sunset: 'ember', rust: 'ember' };
  let motes = [], air = 'fly', aimX = 0, aimY = 0, x = 0, y = 0, frame = 0, last = 0;
  function seed(scene) {
    air = AIR[scene] || 'fly';
    motes = Array.from({ length: air === 'snow' ? 60 : air === 'petal' ? 26 : 22 }, () => ({ x: Math.random(), y: Math.random(), z: .4 + Math.random() * .6, p: Math.random() * 6.28 }));
  }
  function draw(now) {
    frame = requestAnimationFrame(draw);
    if (now - last < 32) return;
    const dt = Math.min(.1, (now - last) / 1000); last = now;
    x += (aimX - x) * .07; y += (aimY - y) * .07;
    drift.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`;
    const w = canvas.width, h = canvas.height, night = view?.dataset.light !== 'day', t = now / 1000;
    ctx.clearRect(0, 0, w, h);
    if (body.dataset.stage === 'tool') return;
    for (const m of motes) {
      const top = air === 'fly' ? .4 : 0;
      let alpha = .5, color = '255,255,255', size = Math.round(2 + m.z * 3);
      if (air === 'snow') { m.y += dt * .055 * m.z; m.x += Math.sin(t * .6 + m.p) * dt * .012; alpha = .35 + m.z * .5; }
      else if (air === 'petal') { m.y += dt * .04 * m.z; m.x += dt * (.018 + Math.sin(t + m.p) * .02); color = '255,190,214'; alpha = .8; size += 1; }
      else if (air === 'ember') { m.y -= dt * .035 * m.z; m.x += Math.sin(t + m.p) * dt * .02; color = '255,168,84'; alpha = .3 + .5 * Math.abs(Math.sin(t * 1.3 + m.p)); }
      else if (air === 'dust') { m.x += dt * .03 * m.z; m.y += Math.sin(t * .5 + m.p) * dt * .008; color = '255,214,160'; alpha = .3; }
      else { m.x += Math.sin(t * .5 + m.p) * dt * .016; m.y += Math.cos(t * .4 + m.p * 2) * dt * .014; color = night ? '255,220,120' : '255,255,235'; alpha = night ? Math.max(0, Math.sin(t * .9 + m.p * 3)) * .95 : .28; }
      m.x = (m.x + 1) % 1; m.y = (m.y + 1) % 1;
      ctx.fillStyle = `rgba(${color},${alpha.toFixed(3)})`;
      ctx.fillRect(Math.round(m.x * w), Math.round((top + m.y * (.82 - top)) * h), size, size);
    }
  }
  const fit = () => { canvas.width = innerWidth; canvas.height = innerHeight; };
  // Nothing animates while you are in another window: this PC may be busy running the world.
  function pace() {
    cancelAnimationFrame(frame); frame = 0;
    if (!calm() && !document.hidden && document.hasFocus()) { last = performance.now(); frame = requestAnimationFrame(draw); } else if (calm()) { ctx.clearRect(0, 0, canvas.width, canvas.height); drift.style.transform = ''; }
  }
  addEventListener('pointermove', event => { aimX = (.5 - event.clientX / innerWidth) * 26; aimY = (.5 - event.clientY / innerHeight) * 14; }, { passive: true });
  addEventListener('resize', fit); addEventListener('focus', pace); addEventListener('blur', pace); document.addEventListener('visibilitychange', pace);
  new MutationObserver(pace).observe(root, { attributes: true, attributeFilter: ['data-motion'] });

  // ---- the world's name, power button and address travel between their large and small places
  const travellers = ['server-name', 'server-toolbar', 'header-address-bubble'].map($).filter(Boolean);
  let places = new Map(), wasWorld = false;
  const note = () => { places = new Map(travellers.map(node => [node, node.getClientRects().length ? node.getBoundingClientRect() : null])); };
  const arrive = host => {
    if (!host || calm()) return;
    [...host.children].slice(0, 12).forEach((child, index) => child.style.setProperty('--i', index));
    host.classList.add('is-arriving'); clearTimeout(host.arriveTimer);
    host.arriveTimer = setTimeout(() => host.classList.remove('is-arriving'), 1400);
  };
  function changed() {
    const before = places, world = body.classList.contains('in-workspace');
    sync();
    if (world && !wasWorld) { const dock = document.querySelector('.server-tabs-row'); dock?.classList.add('is-rising'); setTimeout(() => dock?.classList.remove('is-rising'), 800); preview = null; }
    if (!calm()) for (const node of travellers) {
      const from = before.get(node), to = node.getClientRects().length ? node.getBoundingClientRect() : null;
      if (!to) continue;
      if (!from || !wasWorld) { node.animate([{ opacity: 0, transform: 'translateY(30px)' }, { opacity: 1, transform: 'none' }], { duration: 460, easing: 'cubic-bezier(.16,1,.3,1)', delay: 45 * travellers.indexOf(node), fill: 'backwards' }); continue; }
      const scale = node.id === 'server-name' ? from.height / to.height : 1;
      if (Math.abs(from.top - to.top) + Math.abs(from.left - to.left) < 2) continue;
      node.animate([{ transformOrigin: '0 0', transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${scale})` }, { transformOrigin: '0 0', transform: 'none' }], { duration: 480, easing: 'cubic-bezier(.16,1,.3,1)' });
    }
    if (body.dataset.stage === 'home') arrive($('server-list'));
    if (body.dataset.stage === 'world' && !wasWorld) arrive(document.querySelector('#operate-panel .page-inner'));
    wasWorld = world; note();
  }
  addEventListener('seedhost-page-changed', changed);
  addEventListener('resize', () => requestAnimationFrame(note));
  addEventListener('pointerdown', note, { capture: true, passive: true });
  addEventListener('keydown', note, { capture: true, passive: true });

  // ---- a readout that changes rolls to its new value
  const roll = node => {
    const text = node.textContent; if (node.lastValue === text) return;
    const known = node.lastValue !== undefined; node.lastValue = text;
    if (known && !calm() && node.getClientRects().length) node.animate([{ transform: 'translateY(9px)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 300, easing: 'cubic-bezier(.16,1,.3,1)' });
  };
  const values = new MutationObserver(records => { for (const node of new Set(records.map(r => (r.target.nodeType === 3 ? r.target.parentElement : r.target)?.closest('dd')))) if (node) roll(node); });
  for (const node of document.querySelectorAll('#operate-panel dd')) { node.lastValue = node.textContent; values.observe(node, { childList: true, characterData: true, subtree: true }); }

  // Icon-only places in the bar keep their names as tooltips.
  for (const node of document.querySelectorAll('.footer-nav > button')) { const name = node.querySelector('.nav-text')?.textContent.trim(); if (name && !node.title && !node.dataset.hint) node.title = name; }

  fit(); sync(); pace(); requestAnimationFrame(() => { sync(); note(); if (body.dataset.stage === 'home') arrive($('server-list')); });
})();
