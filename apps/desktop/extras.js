// One switch each for voice chat (Simple Voice Chat) and far terrain (Distant Horizons + SeedGen), on Overview and in Server settings.
(() => {
  const make = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text != null) node.textContent = text; return node; };
  const KINDS = {
    voice: { title: 'Voice chat', label: 'Let players talk in game', mods: 'Simple Voice Chat', needs: 'Everyone who plays needs the Simple Voice Chat mod to talk and hear others. Friends without it can still join.', off: 'Off. Players hear others nearby.',
      hint: 'Adds Simple Voice Chat and gives it a public address, so friends outside your network can talk too. Everyone needs the mod.' },
    terrain: { title: 'Far terrain', label: 'Show terrain far away', mods: 'Distant Horizons + SeedGen', needs: 'The server uses Distant Horizons and SeedGen. Supported Fabric worlds automatically share the world seed for multiplayer SeedGen with Voxy + Photon. Joining players can keep the seed. Friends without them can still join.', off: 'Off. Shows land far past render distance.',
      hint: 'Distant Horizons draws far terrain. SeedGen works it out from the world’s seed, which is much faster than generating chunks. On supported Fabric worlds, players can keep the shared seed.' },
  };

  /** The change under way per kind, shared so both copies of a switch show it. */
  const pending = new Map();
  /** The switch whose warning is open: nothing is turned on before the person accepts it. */
  let asking = null;
  const PLUGIN_LOADERS = new Set(['paper', 'purpur']);

  function createCard(kind, place = 'settings') {
    const info = KINDS[kind], id = `${place}-${kind}`, overview = place !== 'settings';
    const card = make(overview ? 'div' : 'section', overview ? 'overview-extra' : 'card dashboard-card extra-card'); card.id = overview ? id : `server-${kind}-card`; card.dataset.extra = kind;
    const row = make('div', 'setting-row switch-row'), input = make('input'), label = make('label', 'setting-label', (overview ? info.title : info.label) + ' ');
    input.type = 'checkbox'; input.id = `${id}-switch`; input.setAttribute('role', 'switch'); input.dataset.hint = info.hint; input.setAttribute('aria-describedby', `${id}-help`);
    label.htmlFor = input.id; label.dataset.hint = info.hint; label.append(make('small', '', info.mods));
    row.append(label, input);
    const help = make('p', 'field-help'); help.id = `${id}-help`; help.setAttribute('role', 'status');
    const confirm = make('div', 'inline-confirm extra-confirm'); confirm.id = `${id}-confirm`; confirm.hidden = true;
    confirm.setAttribute('role', 'alertdialog'); confirm.setAttribute('aria-labelledby', `${id}-confirm-title`); confirm.setAttribute('aria-describedby', `${id}-confirm-text`);
    const title = make('strong', 'inline-confirm-title', `Turn on ${info.title.toLowerCase()}?`), text = make('p', 'field-help extra-confirm-text'), actions = make('div', 'inline-confirm-actions');
    title.id = `${id}-confirm-title`; text.id = `${id}-confirm-text`;
    const no = make('button', 'button button-small extra-confirm-no', 'Cancel'), yes = make('button', 'button button-small button-primary extra-confirm-yes', 'Turn on');
    no.type = yes.type = 'button'; no.id = `${id}-confirm-no`; yes.id = `${id}-confirm-yes`; actions.append(no, yes); confirm.append(title, text, actions);
    const missing = make('p', 'field-help extra-missing is-warning'); missing.id = `${id}-missing`; missing.hidden = true;
    const pack = make('button', 'button button-small extra-pack', 'Add to client pack'); pack.type = 'button'; pack.id = `${id}-pack`; pack.hidden = true;
    if (!overview) card.append(make('h2', '', info.title));
    card.append(row, help, confirm, missing, pack);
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
    else lines.push(kind === 'voice' ? voiceStatus(view.live) : view.seedSharing ? 'Voxy seed sharing is on. Update the launcher pack. Players need matching world generation mods.' : view.seedSharing === false ? 'Turn Far terrain off and back on to upgrade this world to multiplayer SeedGen.' : 'On. Players need both mods too, and the same world generation mods as the server.');
    if (!changing && !busy && (view.supported || view.enabled)) {
      if (blocker) lines.push(blocker);
      else if (!editable) lines.push('Stop the server to change this.');
    }
    help.textContent = lines.join(' ');
    if (asking?.card === card && (asking.id !== server.id || input.disabled || view.enabled)) asking = null;
    const confirm = card.querySelector('.extra-confirm'); confirm.hidden = asking?.card !== card;
    card.querySelector('.extra-confirm-text').textContent = `${KINDS[kind].needs} ${PLUGIN_LOADERS.has(server.mods?.loader) ? 'They install it themselves.' : 'Send them a new client pack afterwards.'}`;
    const lacking = !changing && view.enabled ? view.playersMissing ?? [] : [];
    const missing = card.querySelector('.extra-missing'), pack = card.querySelector('.extra-pack');
    missing.hidden = pack.hidden = !lacking.length;
    missing.textContent = lacking.length ? `Your client pack doesn’t have ${lacking.join(' and ')} yet.` : '';
    pack.disabled = busy || pending.has(kind) || !editable || Boolean(blocker);
    help.classList.toggle('is-warning', !changing && view.enabled && view.live?.state === 'problem');
  }

  function bind(card, { server, run, after }) {
    const input = card.querySelector('input');
    const change = async (enabled) => {
      const current = server(), extra = card.dataset.extra;
      asking = null;
      if (!current) return;
      pending.set(extra, { id: current.id, enabled }); after();
      try { await run('setServerExtra', { id: current.id, extra, enabled }); }
      finally { pending.delete(extra); after(); }
    };
    input.addEventListener('change', () => {
      if (input.disabled) return;
      if (!input.checked) { void change(false); return; }
      // Off until the warning is accepted.
      input.checked = false;
      const current = server(); if (!current) return;
      asking = { card, id: current.id }; after();
      card.querySelector('.extra-confirm-no').focus();
    });
    const cancel = () => { asking = null; after(); input.focus(); };
    card.querySelector('.extra-confirm-no').addEventListener('click', cancel);
    card.querySelector('.extra-confirm-yes').addEventListener('click', () => { if (asking?.card === card && !input.disabled) void change(true); });
    card.querySelector('.extra-confirm').addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); cancel(); } });
    // Turning on what is already on adds only what is missing: here, the players' copy.
    card.querySelector('.extra-pack').addEventListener('click', () => void change(true));
  }

  window.seedExtras = Object.freeze({ kinds: Object.keys(KINDS), createCard, render, bind });
})();
