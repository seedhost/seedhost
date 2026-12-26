// One switch each for voice chat (Simple Voice Chat) and far terrain (Distant Horizons + SeedGen), on Overview and in Server settings.
(() => {
  const make = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text != null) node.textContent = text; return node; };
  const KINDS = {
    voice: { title: 'Voice chat', label: 'Let players talk in game', mods: 'Simple Voice Chat', off: 'Off. Players hear others nearby.',
      hint: 'Adds Simple Voice Chat and gives it a public address, so friends outside your network can talk too. Everyone needs the mod.' },
    terrain: { title: 'Far terrain', label: 'Show terrain far away', mods: 'Distant Horizons + SeedGen', off: 'Off. Shows land far past render distance.',
      hint: 'Distant Horizons draws far terrain. SeedGen works it out from the world’s seed, which is much faster than generating chunks. Everyone needs both mods, plus any world generation mods this server uses.' },
  };

  /** The change under way per kind, shared so both copies of a switch show it. */
  const pending = new Map();

  function createCard(kind, place = 'settings') {
    const info = KINDS[kind], id = `${place}-${kind}`, overview = place === 'overview';
    const card = make(overview ? 'div' : 'section', overview ? 'overview-extra' : 'card dashboard-card extra-card'); card.id = overview ? `overview-${kind}` : `server-${kind}-card`; card.dataset.extra = kind;
    const row = make('div', 'setting-row switch-row'), input = make('input'), label = make('label', 'setting-label', (overview ? info.title : info.label) + ' ');
    input.type = 'checkbox'; input.id = `${id}-switch`; input.setAttribute('role', 'switch'); input.dataset.hint = info.hint; input.setAttribute('aria-describedby', `${id}-help`);
    label.htmlFor = input.id; label.dataset.hint = info.hint; label.append(make('small', '', info.mods));
    row.append(label, input);
    const help = make('p', 'field-help'); help.id = `${id}-help`; help.setAttribute('role', 'status');
    if (!overview) card.append(make('h2', '', info.title));
    card.append(row, help);
    return card;
  }

  function voiceStatus(live) {
    if (!live) return 'On. Works from the next start.';
    if (live.state === 'ready') return 'On. Friends can talk from anywhere.';
    if (live.state === 'checking') return 'On. Checking the public voice address…';
    if (live.state === 'own') return `On. Using your voice address ${live.address}.`;
    if (live.state === 'local') return 'On, for this network only. Set up a public address for friends elsewhere.';
    return `On, but friends elsewhere may not hear each other. ${live.detail ?? ''}`.trim();
  }

  function render(card, server, { editable, blocker = null, busy = false } = {}) {
    const kind = card.dataset.extra, view = server?.[kind], input = card.querySelector('input'), help = card.querySelector('.field-help');
    const change = pending.get(kind), changing = Boolean(change) && change.id === server?.id;
    card.hidden = !view;
    if (!view) return;
    input.checked = changing ? change.enabled : view.enabled === true;
    input.disabled = busy || pending.has(kind) || !editable || Boolean(blocker) || (!view.supported && !view.enabled);
    const lines = [];
    if (changing) lines.push(change.enabled ? `Adding ${KINDS[kind].mods}…` : `Removing ${KINDS[kind].mods}…`);
    else if (!view.supported && !view.enabled) lines.push(view.reason);
    else if (!view.enabled) lines.push(KINDS[kind].off);
    else lines.push(kind === 'voice' ? voiceStatus(view.live) : 'On. Players need both mods too, and the same world generation mods as the server.');
    if (!changing && !busy && (view.supported || view.enabled)) {
      if (blocker) lines.push(blocker);
      else if (!editable) lines.push('Stop the server to change this.');
    }
    help.textContent = lines.join(' ');
    help.classList.toggle('is-warning', !changing && view.enabled && view.live?.state === 'problem');
  }

  function bind(card, { server, run, after }) {
    const input = card.querySelector('input');
    input.addEventListener('change', async () => {
      const current = server();
      if (!current || input.disabled) return;
      const extra = card.dataset.extra, enabled = input.checked;
      pending.set(extra, { id: current.id, enabled }); after();
      try { await run('setServerExtra', { id: current.id, extra, enabled }); }
      finally { pending.delete(extra); after(); }
    });
  }

  window.seedExtras = Object.freeze({ kinds: Object.keys(KINDS), createCard, render, bind });
})();
