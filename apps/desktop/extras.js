// Server settings: one switch each for voice chat (Simple Voice Chat) and far terrain (Distant Horizons + SeedGen).
(() => {
  const make = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text != null) node.textContent = text; return node; };
  const KINDS = {
    voice: { title: 'Voice chat', label: 'Let players talk in game', mods: 'Simple Voice Chat', off: 'Off. Players hear others nearby.',
      hint: 'Adds Simple Voice Chat and gives it a public address, so friends outside your network can talk too. Everyone needs the mod.' },
    terrain: { title: 'Far terrain', label: 'Show terrain far away', mods: 'Distant Horizons + SeedGen', off: 'Off. Shows land far past render distance.',
      hint: 'Distant Horizons draws far terrain. SeedGen works it out from the world’s seed, which is much faster than generating chunks. Everyone needs both mods, plus any world generation mods this server uses.' },
  };

  function createCard(kind) {
    const info = KINDS[kind], id = `settings-${kind}`;
    const card = make('section', 'card dashboard-card extra-card'); card.id = `server-${kind}-card`; card.dataset.extra = kind;
    const row = make('div', 'setting-row switch-row'), input = make('input'), label = make('label', 'setting-label', info.label + ' ');
    input.type = 'checkbox'; input.id = `${id}-switch`; input.setAttribute('role', 'switch'); input.dataset.hint = info.hint; input.setAttribute('aria-describedby', `${id}-help`);
    label.htmlFor = input.id; label.dataset.hint = info.hint; label.append(make('small', '', info.mods));
    row.append(label, input);
    const help = make('p', 'field-help'); help.id = `${id}-help`; help.setAttribute('role', 'status');
    card.append(make('h2', '', info.title), row, help);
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
    const pending = card.dataset.pending === 'true';
    card.hidden = !view;
    if (!view) return;
    if (!pending) input.checked = view.enabled === true;
    input.disabled = busy || pending || !editable || Boolean(blocker) || (!view.supported && !view.enabled);
    const lines = [];
    if (pending) lines.push(input.checked ? `Adding ${KINDS[kind].mods}…` : `Removing ${KINDS[kind].mods}…`);
    else if (!view.supported && !view.enabled) lines.push(view.reason);
    else if (!view.enabled) lines.push(KINDS[kind].off);
    else lines.push(kind === 'voice' ? voiceStatus(view.live) : 'On. Players need both mods too.');
    if (!pending && !busy && (view.supported || view.enabled)) {
      if (blocker) lines.push(blocker);
      else if (!editable) lines.push('Stop the server to change this.');
    }
    help.textContent = lines.join(' ');
  }

  function bind(card, { server, run, after }) {
    const input = card.querySelector('input');
    input.addEventListener('change', async () => {
      const current = server();
      if (!current || input.disabled) return;
      card.dataset.pending = 'true'; after();
      try { await run('setServerExtra', { id: current.id, extra: card.dataset.extra, enabled: input.checked }); }
      finally { delete card.dataset.pending; after(); }
    });
  }

  window.seedExtras = Object.freeze({ kinds: Object.keys(KINDS), createCard, render, bind });
})();
