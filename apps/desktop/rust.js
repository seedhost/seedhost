/* First-class Rust Dedicated Server UI controller (SteamCMD, Oxide/uMod, WebRCON, Wipe, UDP Playit). */
'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const errorText = (error) => String(error?.message || error).replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '');
  const api = () => window.seedhost;
  const toast = (msg, kind = 'info') => window.seedToast?.(msg, kind, 3600);

  const RUST_ISLAND_NAMES = [
    'Iron Pines',
    'Salt & Sulfur',
    'Beacon Ridge',
    'Scrapyard Cove',
    'Redwood Outpost',
    'Rusty Harbor',
    'Ember Coast',
    'Cinder Bay',
    'Wreckage Point',
    'Outpost Seven',
    'Sulfur Reach',
    'Copper Shoals',
  ];

  const RUST_PRESETS = {
    small: { label: 'Cozy Friends', worldSize: 2500, maxPlayers: 16, summary: 'Small island' },
    medium: { label: 'Standard Squad', worldSize: 3500, maxPlayers: 50, summary: 'Medium island' },
    large: { label: 'Large Island', worldSize: 4250, maxPlayers: 100, summary: 'Large island' },
  };

  let currentState = null;
  let currentRustInfo = null;
  let currentRustPublic = null;
  let detailsRequest = 0;
  /** Which server the settings form shows, and the values it was filled with: anything else in it was typed. */
  let formServerId = null;
  let formSaved = new Map();
  let busy = false;
  let editingPlugin = null, runtimeError = '', downloadError = null;
  const progressTimers = new Map();

  function activeRustServer() {
    const srv = currentState?.server;
    return srv && srv.game === 'rust' ? srv : null;
  }

  function isServerStopped() {
    const st = currentState?.server?.state;
    return !st || st === 'offline' || st === 'failed';
  }

  function setRustStatusText(id, text, isError = false) {
    const node = $(id);
    if (!node) return;
    node.textContent = text || '';
    node.classList.toggle('is-error', Boolean(isError));
  }

  function updateRustSetupPreview() {
    const nameEl = $('setup-rust-preview-name');
    const metaEl = $('setup-rust-preview-meta');
    const readyEl = $('setup-rust-preview-ready');
    const name = $('setup-rust-name')?.value?.trim() || 'My Rust Island';
    const fw = $('setup-rust-framework')?.value === 'oxide' ? 'Modded (Oxide)' : 'Standard (Vanilla)';
    const worldSize = Number($('setup-rust-worldsize')?.value || 3500);
    const maxPlayers = Number($('setup-rust-maxplayers')?.value || 50);
    const pve = Boolean($('setup-rust-pve')?.checked);
    const installNow = Boolean($('setup-rust-install-now')?.checked);

    const sizeTag = worldSize <= 2750 ? 'Small island' : worldSize >= 4000 ? 'Large island' : 'Medium island';
    if (nameEl) nameEl.textContent = name;
    if (metaEl) {
      metaEl.textContent = `${fw} · ${sizeTag} (${worldSize}) · Up to ${maxPlayers} players${pve ? ' · PvE' : ''}`;
    }
    if (readyEl) {
      readyEl.textContent = installNow ? 'Auto-installs (~10 GB)' : 'Config only (download later)';
    }
  }

  function syncRustPresetFromInputs() {
    const ws = Number($('setup-rust-worldsize')?.value || 3500);
    const mp = Number($('setup-rust-maxplayers')?.value || 50);
    for (const input of document.querySelectorAll('input[name="setup-rust-preset"]')) {
      const p = RUST_PRESETS[input.value];
      input.checked = Boolean(p && p.worldSize === ws && p.maxPlayers === mp);
    }
  }

  function showProgress(progress, serverId) {
    const barWrap = $('rust-install-progress');
    const setupWrap = $('setup-rust-progress');
    const apply = (wrap, labelId, pctId, progId) => {
      if (!wrap) return;
      clearTimeout(progressTimers.get(wrap));
      progressTimers.delete(wrap);
      if (!progress) { wrap.hidden = true; return; }
      wrap.hidden = false;
      const lbl = $(labelId);
      const pct = $(pctId);
      const bar = $(progId);
      if (lbl) lbl.textContent = progress.detail || 'Working…';
      if (pct) pct.textContent = progress.percent != null ? `${progress.percent}%` : '';
      if (bar) {
        if (progress.percent != null) bar.value = progress.percent;
        else bar.removeAttribute('value');
      }
      if (progress.phase === 'done') {
        progressTimers.set(wrap, setTimeout(() => { wrap.hidden = true; progressTimers.delete(wrap); }, 2200));
      }
    };
    if (!serverId) apply(setupWrap, 'setup-rust-progress-label', 'setup-rust-progress-pct', 'setup-rust-progress-bar');
    else if (serverId === activeRustServer()?.id) apply(barWrap, 'rust-progress-label', 'rust-progress-pct', 'rust-progress-bar');
  }

  function paintRustBadgesInLibrary() {
    const servers = currentState?.servers || [];
    const rustIds = new Set(servers.filter((s) => s.game === 'rust').map((s) => s.id));
    for (const el of document.querySelectorAll('#rail-servers .rail-server, #server-list .server-row')) {
      const id = el.dataset.serverId;
      const isRust = Boolean(id && rustIds.has(id));
      let badge = el.querySelector('.rust-badge');
      if (isRust && !badge) {
        badge = document.createElement('span');
        badge.className = 'rust-badge';
        badge.textContent = 'Rust';
        const anchor = el.querySelector('.rail-server-name, .server-row-name') || el;
        anchor.after(badge);
      } else if (!isRust && badge) {
        badge.remove();
      }
    }
  }

  async function refreshRustDetails() {
    const srv = activeRustServer();
    const workspace = $('rust-workspace');
    const loading = $('rust-workspace-status');
    const heading = $('server-heading');
    const mcPublicCard = $('public-card');
    const mcMods = $('mods-details');
    const mcProfile = $('profile-details');

    paintRustBadgesInLibrary();
    // Settings that only exist for Minecraft are hidden by this (dashboard.css).
    document.body.dataset.game = srv ? 'rust' : 'minecraft';
    const request = ++detailsRequest;
    if (srv?.id !== formServerId) { currentRustInfo = null; currentRustPublic = null; formServerId = srv?.id ?? null; formSaved = new Map(); }
    if (srv && window.seedNav?.current?.() === 'mods') window.seedNav.select('operate');

    if (!srv) {
      if (loading) loading.hidden = true;
      if (workspace) workspace.hidden = true;
      if (mcPublicCard) mcPublicCard.hidden = false;
      if (mcMods) mcMods.hidden = false;
      if (mcProfile) mcProfile.hidden = false;
      return;
    }

    if (heading) heading.textContent = srv.rust?.config?.modFramework === 'oxide' ? 'Rust server · Oxide / uMod' : 'Rust server · Vanilla';
    // Do not leave the previous world's controls on screen while the next one's data is pending.
    if (workspace) workspace.hidden = !currentRustInfo;
    if (!currentRustInfo && loading) { loading.hidden = false; loading.textContent = 'Loading Rust settings…'; }
    if (mcPublicCard) mcPublicCard.hidden = true;
    if (mcMods) mcMods.hidden = true;
    if (mcProfile) mcProfile.hidden = true;

    try {
      const [info, pub] = await Promise.all([
        api().call('getRustInfo', { id: srv.id }),
        api().call('rustPublicAddressStatus', { id: srv.id }).catch(() => null),
      ]);
      if (request !== detailsRequest) return; // Another server was selected, or a newer answer is on its way.
      if (!info || (info.serverId && info.serverId !== srv.id)) throw new Error('Rust settings are unavailable.');
      currentRustInfo = info;
      if (workspace) workspace.hidden = false;
      if (loading) loading.hidden = true;
      currentRustPublic = pub;
      renderRustWorkspace();
    } catch (err) {
      if (request === detailsRequest) setRustStatusText(!currentRustInfo && loading ? 'rust-workspace-status' : 'rust-runtime-status', errorText(err), true);
    }
  }

  function renderRustWorkspace() {
    const srv = activeRustServer();
    const info = currentRustInfo;
    if (!srv || !info) return;
    const cfg = info.config;
    const stopped = isServerStopped();

    // Runtime & Oxide status
    const repair = !info.runtimeInstalled && Boolean(info.runtimeIssue?.includes('Repair Rust files'));
    const runtimePill = $('rust-runtime-pill');
    if (runtimePill) {
      runtimePill.textContent = info.runtimeInstalled ? 'Ready to start' : repair ? 'Repair needed' : 'Download needed';
      runtimePill.className = `badge ${info.runtimeInstalled ? 'is-ok' : 'is-warn'}`;
    }
    setRustStatusText(
      'rust-runtime-status',
      info.runtimeInstalled
        ? `${info.oxide ? `Modded with Oxide ${info.oxide.version}.` : 'Standard Vanilla Rust installed.'} Backups and Hosting Groups sync only your saves and plugins.`
        : 'Your server settings are saved. Download the official Rust files (~10 GB, one-time) before pressing Start.',
      !info.runtimeInstalled,
    );
    if (repair || runtimeError) setRustStatusText('rust-runtime-status', runtimeError || info.runtimeIssue, true);

    const btnUpdate = $('rust-update-btn');
    if (btnUpdate) {
      btnUpdate.disabled = busy || !stopped;
      btnUpdate.textContent = info.runtimeInstalled ? 'Check for Rust update' : repair ? 'Repair Rust files' : 'Download Rust files (~10 GB)';
      btnUpdate.classList.toggle('button-primary', !info.runtimeInstalled);
    }

    const btnVanilla = $('rust-fw-vanilla');
    const btnOxide = $('rust-fw-oxide');
    if (btnVanilla) {
      btnVanilla.classList.toggle('is-selected', cfg.modFramework === 'vanilla');
      btnVanilla.disabled = busy || !stopped || cfg.modFramework === 'vanilla';
    }
    if (btnOxide) {
      btnOxide.classList.toggle('is-selected', cfg.modFramework === 'oxide');
      btnOxide.disabled = busy || !stopped || cfg.modFramework === 'oxide';
    }

    // Public Join Address (playit.gg UDP)
    const pub = currentRustPublic;
    const pubBadge = $('rust-public-badge');
    const connectBox = $('rust-connect-box');
    const connectCmd = $('rust-connect-cmd');
    const connectHowto = $('rust-connect-howto');
    const pubDetail = $('rust-public-detail');
    const pubEnable = $('rust-public-enable');
    const pubDisable = $('rust-public-disable');
    if (pub?.state === 'ready' && pub.connectCommand) {
      if (pubBadge) { pubBadge.textContent = 'Public address ready'; pubBadge.className = 'badge is-ok'; }
      if (connectBox) connectBox.hidden = false;
      if (connectHowto) connectHowto.hidden = false;
      if (connectCmd) connectCmd.textContent = pub.connectCommand;
      if (pubDetail) pubDetail.textContent = pub.detail || 'Share this join command with your friends.';
      if (pubEnable) pubEnable.hidden = true;
      if (pubDisable) pubDisable.hidden = false;
    } else {
      if (pubBadge) { pubBadge.textContent = 'Local only'; pubBadge.className = 'badge'; }
      if (connectBox) connectBox.hidden = true;
      if (connectHowto) connectHowto.hidden = true;
      if (pubDetail) pubDetail.textContent = pub?.detail || `On this PC, join with: client.connect 127.0.0.1:${cfg.port}. Get a free playit.gg join address so friends can connect from anywhere.`;
      if (pubEnable) { pubEnable.hidden = false; pubEnable.disabled = busy; }
      if (pubDisable) pubDisable.hidden = !pub || pub.state === 'off';
    }

    // Config inputs: a field the person changed keeps what they typed until it is saved.
    const fill = (id, val) => {
      const node = $(id);
      if (!node) return;
      const key = node.type === 'checkbox' ? 'checked' : 'value', first = !formSaved.has(id);
      if (first || (document.activeElement !== node && node[key] === formSaved.get(id))) {
        node[key] = key === 'checked' ? Boolean(val) : val == null ? '' : String(val);
        formSaved.set(id, node[key]);
      }
      node.disabled = busy || !stopped;
    };
    fill('rust-cfg-hostname', cfg.hostname);
    fill('rust-cfg-level', cfg.level);
    fill('rust-cfg-worldsize', cfg.worldSize);
    fill('rust-cfg-seed', cfg.seed);
    fill('rust-cfg-maxplayers', cfg.maxPlayers);
    fill('rust-cfg-port', cfg.port);
    fill('rust-cfg-saveinterval', cfg.saveInterval);
    fill('rust-cfg-tickrate', cfg.tickrate);
    fill('rust-cfg-tags', cfg.tags);
    fill('rust-cfg-description', cfg.description);
    fill('rust-cfg-pve', cfg.pve);
    const saveBtn = $('rust-cfg-save');
    if (saveBtn) saveBtn.disabled = busy || !stopped;

    // Wipe controls
    for (const id of ['rust-wipe-map-btn', 'rust-wipe-full-btn', 'rust-wipe-seed', 'rust-wipe-worldsize']) {
      const el = $(id);
      if (el) el.disabled = busy || !stopped;
    }

    // Oxide Plugins
    const pluginList = $('rust-plugin-list');
    const pluginAdd = $('rust-plugin-pick');
    if (pluginAdd) pluginAdd.disabled = busy || cfg.modFramework !== 'oxide';
    if (pluginList) {
      pluginList.replaceChildren();
      const plugins = info.plugins || [];
      if (cfg.modFramework !== 'oxide' && !plugins.length) {
        const li = document.createElement('li');
        li.className = 'rust-empty-cta';
        const copy = document.createElement('span');
        copy.className = 'field-help';
        copy.textContent = 'Running Standard (Vanilla). Switch to Modded (Oxide) to install custom .cs plugins.';
        const swBtn = document.createElement('button');
        swBtn.type = 'button';
        swBtn.className = 'button button-small';
        swBtn.textContent = 'Switch to Modded (Oxide)';
        swBtn.disabled = busy || !stopped;
        swBtn.addEventListener('click', () => void runRustAction(async () => {
          await api().call('setRustModFramework', { id: srv.id, framework: 'oxide' });
          toast('Switched to Modded (Oxide)! You can now install .cs plugins.', 'success');
        }));
        li.append(copy, swBtn);
        pluginList.append(li);
      } else if (!plugins.length) {
        const empty = document.createElement('li');
        empty.className = 'field-help';
        empty.textContent = 'No plugins installed yet. Click "Add .cs plugin…" to install a plugin file.';
        pluginList.append(empty);
      } else {
        for (const plugin of plugins) {
          const li = document.createElement('li');
          li.className = 'rust-plugin-row';
          const meta = document.createElement('div');
          meta.className = 'rust-plugin-meta';
          const title = document.createElement('strong');
          title.textContent = plugin.name;
          const sub = document.createElement('span');
          sub.className = 'field-help';
          sub.textContent = `${plugin.filename} · ${(plugin.sizeBytes / 1024).toFixed(1)} KB · ${plugin.enabled ? 'Enabled' : 'Disabled'}${plugin.hasConfig ? ' · has config' : ''}`;
          meta.append(title, sub);

          const actions = document.createElement('div');
          actions.className = 'rust-plugin-actions';

          const toggleBtn = document.createElement('button');
          toggleBtn.type = 'button';
          toggleBtn.className = 'button button-small';
          toggleBtn.textContent = plugin.enabled ? 'Disable' : 'Enable';
          toggleBtn.disabled = busy;
          toggleBtn.addEventListener('click', () => runRustAction(async () => {
            await api().call('setRustPluginEnabled', { id: srv.id, pluginName: plugin.name, enabled: !plugin.enabled });
            toast(`${plugin.enabled ? 'Disabled' : 'Enabled'} ${plugin.name}.`, 'success');
          }));

          const cfgBtn = document.createElement('button');
          cfgBtn.type = 'button';
          cfgBtn.className = 'button button-small';
          cfgBtn.textContent = 'Settings';
          cfgBtn.disabled = busy;
          cfgBtn.addEventListener('click', () => openPluginConfigEditor(srv.id, plugin.name));

          const reloadBtn = document.createElement('button');
          reloadBtn.type = 'button';
          reloadBtn.className = 'button button-small';
          reloadBtn.textContent = 'Reload';
          reloadBtn.disabled = busy || !info.rconConnected || !plugin.enabled;
          reloadBtn.addEventListener('click', () => runRustAction(async () => {
            await api().call('reloadRustPlugin', { id: srv.id, pluginName: plugin.name });
            toast(`Reloaded ${plugin.name}.`, 'success');
          }));

          const removeBtn = document.createElement('button');
          removeBtn.type = 'button';
          removeBtn.className = 'button button-small button-stop';
          removeBtn.textContent = 'Remove';
          removeBtn.disabled = busy;
          removeBtn.addEventListener('click', () => runRustAction(async () => {
            await api().call('removeRustPlugin', { id: srv.id, pluginName: plugin.name, ...(info.revision ? { revision: info.revision } : {}) });
            toast(`Removed ${plugin.name}.`, 'info');
          }));

          actions.append(toggleBtn, cfgBtn, reloadBtn, removeBtn);
          li.append(meta, actions);
          pluginList.append(li);
        }
      }
    }

    // Live Server Status & Online Players
    const rconBadge = $('rust-rcon-badge');
    if (rconBadge) {
      rconBadge.textContent = info.rconConnected ? 'Live' : 'Offline';
      rconBadge.className = `badge ${info.rconConnected ? 'is-ok' : ''}`;
    }
    const statsStrip = $('rust-live-stats');
    if (statsStrip) {
      if (info.rconConnected && info.liveStatus) {
        const st = info.liveStatus;
        const metric = (label, value) => {
          const item = document.createElement('span');
          const data = document.createElement('strong');
          item.textContent = label + ': ';
          data.textContent = String(value);
          item.append(data);
          return item;
        };
        statsStrip.replaceChildren(
          metric('Players', `${st.playersOnline ?? 0}/${st.maxPlayers ?? cfg.maxPlayers}`),
          metric('Server FPS', st.fps ?? '—'),
          metric('Objects', st.entities != null ? st.entities.toLocaleString() : '—'),
        );
      } else {
        statsStrip.textContent = 'Start your Rust server to view live FPS, chat with players, and kick/ban or grant admin.';
      }
    }
    for (const id of ['rust-rcon-save-btn', 'rust-rcon-broadcast-input', 'rust-rcon-broadcast-btn', 'rust-rcon-refresh-btn']) {
      const node = $(id);
      if (node) node.disabled = busy || !info.rconConnected;
    }

    const playerList = $('rust-player-list');
    if (playerList) {
      playerList.replaceChildren();
      const players = info.livePlayers || [];
      if (!info.rconConnected) {
        const li = document.createElement('li');
        li.className = 'field-help';
        li.textContent = 'Server is stopped.';
        playerList.append(li);
      } else if (!players.length) {
        const li = document.createElement('li');
        li.className = 'field-help';
        li.textContent = 'Server is online — 0 players connected right now.';
        playerList.append(li);
      } else {
        for (const p of players) {
          const li = document.createElement('li');
          li.className = 'rust-player-row';
          const meta = document.createElement('div');
          meta.className = 'rust-player-meta';
          const nm = document.createElement('strong');
          nm.textContent = p.displayName;
          const sub = document.createElement('span');
          sub.className = 'field-help mono';
          sub.textContent = `${p.steamId} · ${p.ping}ms · HP ${Math.round(p.health)}`;
          meta.append(nm, sub);

          const actions = document.createElement('div');
          actions.className = 'rust-player-actions';
          const mkBtn = (label, cls, kind) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = `button button-small ${cls}`;
            b.textContent = label;
            b.addEventListener('click', () => runRustAction(async () => {
              await api().call('rustAdminAction', { id: srv.id, kind, target: p.steamId, name: p.displayName });
              toast(`${label} sent for ${p.displayName}.`, 'info');
            }));
            return b;
          };
          actions.append(
            mkBtn('Make Owner', '', 'owner'),
            mkBtn('Kick', '', 'kick'),
            mkBtn('Ban', 'button-stop', 'ban'),
          );
          li.append(meta, actions);
          playerList.append(li);
        }
      }
    }
  }

  async function runRustAction(fn, updating = false) {
    if (busy) return;
    busy = true;
    const target = activeRustServer()?.id;
    if (updating) { downloadError?.dismiss?.(); downloadError = null; }
    runtimeError = '';
    renderRustWorkspace();
    try {
      await fn();
      await refreshRustDetails();
      window.dispatchEvent(new CustomEvent('seedhost-request-refresh'));
    } catch (err) {
      if (target === activeRustServer()?.id) {
        runtimeError = errorText(err);
        const feedback = toast(runtimeError, 'error');
        if (updating) downloadError = feedback;
        showProgress(null, target);
      }
    } finally {
      busy = false;
      renderRustWorkspace();
    }
  }

  async function openPluginConfigEditor(serverId, pluginName) {
    if (activeRustServer()?.id !== serverId) return;
    const request = editingPlugin = { serverId, pluginName };
    const dlg = $('rust-plugin-config-dialog');
    const title = $('rust-plugin-config-title');
    const area = $('rust-plugin-config-text');
    const err = $('rust-plugin-config-error');
    if (title) title.textContent = `Edit ${pluginName} settings`;
    if (err) err.textContent = '';
    try {
      const res = await api().call('readRustPluginConfig', { id: serverId, pluginName });
      if (editingPlugin !== request) return;
      if (res?.snapshotId && res.snapshotId !== activeRustServer()?.snapshotId) throw new Error('The world changed. Reopen the plugin.');
      request.baseline = res?.snapshotId ? { snapshotId: res.snapshotId, expectedHash: res.expectedHash } : {};
      $('rust-plugin-config-save').disabled = false;
      if (area) area.readOnly = false;
      if (area) area.value = res?.content ?? '{\n  \n}\n';
      dlg?.showModal();
    } catch (e) {
      if (editingPlugin === request) toast(errorText(e), 'error');
    }
  }

  function wireControls() {
    // Setup Guide: Friendly Rust Creation Form
    $('setup-rust-random-name')?.addEventListener('click', () => {
      const input = $('setup-rust-name');
      if (!input) return;
      const current = input.value.trim();
      const choices = RUST_ISLAND_NAMES.filter((n) => n !== current);
      input.value = choices[Math.floor(Math.random() * choices.length)] || 'Iron Pines';
      updateRustSetupPreview();
    });

    $('setup-rust-random-seed')?.addEventListener('click', () => {
      const input = $('setup-rust-seed');
      if (input) input.value = String(Math.floor(Math.random() * 2_147_483_000) + 1);
    });

    for (const radio of document.querySelectorAll('input[name="setup-rust-style"]')) {
      radio.addEventListener('change', () => {
        if (!radio.checked) return;
        const sel = $('setup-rust-framework');
        if (sel) sel.value = radio.value;
        updateRustSetupPreview();
      });
    }

    $('setup-rust-framework')?.addEventListener('change', (ev) => {
      const val = ev.target.value === 'oxide' ? 'oxide' : 'vanilla';
      for (const radio of document.querySelectorAll('input[name="setup-rust-style"]')) {
        radio.checked = radio.value === val;
      }
      updateRustSetupPreview();
    });

    for (const radio of document.querySelectorAll('input[name="setup-rust-preset"]')) {
      radio.addEventListener('change', () => {
        if (!radio.checked) return;
        const preset = RUST_PRESETS[radio.value];
        if (!preset) return;
        const ws = $('setup-rust-worldsize');
        const mp = $('setup-rust-maxplayers');
        if (ws) ws.value = String(preset.worldSize);
        if (mp) mp.value = String(preset.maxPlayers);
        updateRustSetupPreview();
      });
    }

    for (const id of ['setup-rust-name', 'setup-rust-worldsize', 'setup-rust-maxplayers', 'setup-rust-pve', 'setup-rust-install-now']) {
      $(id)?.addEventListener('input', () => {
        if (id === 'setup-rust-worldsize' || id === 'setup-rust-maxplayers') syncRustPresetFromInputs();
        updateRustSetupPreview();
      });
      $(id)?.addEventListener('change', () => {
        if (id === 'setup-rust-worldsize' || id === 'setup-rust-maxplayers') syncRustPresetFromInputs();
        updateRustSetupPreview();
      });
    }

    $('setup-rust-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (busy) return;
      const name = $('setup-rust-name')?.value?.trim() || '';
      if (!name) { setRustStatusText('setup-rust-feedback', 'Give your Rust server a name first.', true); return; }
      const seedRaw = $('setup-rust-seed')?.value?.trim();
      const seed = seedRaw && /^\d+$/.test(seedRaw) ? Number(seedRaw) : undefined;
      const payload = {
        name,
        hostname: name,
        level: $('setup-rust-level')?.value || 'Procedural Map',
        worldSize: Number($('setup-rust-worldsize')?.value || 3500),
        ...(seed !== undefined ? { seed } : {}),
        maxPlayers: Number($('setup-rust-maxplayers')?.value || 50),
        modFramework: $('setup-rust-framework')?.value === 'oxide' ? 'oxide' : 'vanilla',
        pve: Boolean($('setup-rust-pve')?.checked),
        installNow: Boolean($('setup-rust-install-now')?.checked),
      };
      busy = true;
      const submitBtn = $('setup-rust-create');
      if (submitBtn) submitBtn.disabled = true;
      setRustStatusText('setup-rust-feedback', payload.installNow ? 'Downloading official Rust server files (this is a one-time ~10 GB download)…' : 'Saving your Rust server settings…');
      try {
        await api().call('createRustServer', payload);
        toast(`Created Rust server "${name}"!`, 'success');
        setRustStatusText('setup-rust-feedback', '');
        const setupDlg = $('setup-dialog');
        if (setupDlg?.open) setupDlg.close();
        window.dispatchEvent(new CustomEvent('seedhost-request-refresh'));
        window.seedNav?.select?.('operate');
      } catch (err) {
        showProgress(null);
        setRustStatusText('setup-rust-feedback', errorText(err), true);
      } finally {
        busy = false;
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    // Rust Workspace Controls
    $('rust-update-btn')?.addEventListener('click', () => {
      const srv = activeRustServer();
      if (!srv) return;
      void runRustAction(async () => {
        await api().call('updateRustServer', { id: srv.id });
        toast('Rust server files are up to date!', 'success');
      }, true);
    });

    $('rust-fw-vanilla')?.addEventListener('click', () => {
      const srv = activeRustServer();
      if (!srv) return;
      void runRustAction(async () => {
        await api().call('setRustModFramework', { id: srv.id, framework: 'vanilla' });
        toast('Switched Rust server to Standard (Vanilla).', 'success');
      });
    });

    $('rust-fw-oxide')?.addEventListener('click', () => {
      const srv = activeRustServer();
      if (!srv) return;
      void runRustAction(async () => {
        await api().call('setRustModFramework', { id: srv.id, framework: 'oxide' });
        toast('Installed Oxide / uMod on your Rust server!', 'success');
      });
    });

    $('rust-public-enable')?.addEventListener('click', () => {
      const srv = activeRustServer();
      if (!srv) return;
      void runRustAction(async () => {
        currentRustPublic = await api().call('rustPublicAddressEnable', { id: srv.id });
        toast(currentRustPublic?.state === 'ready' ? 'Public Rust join address is ready!' : (currentRustPublic?.detail || 'Setting up your Rust join address…'), 'info');
      });
    });

    $('rust-public-disable')?.addEventListener('click', () => {
      const srv = activeRustServer();
      if (!srv) return;
      void runRustAction(async () => {
        currentRustPublic = await api().call('rustPublicAddressDisable', { id: srv.id });
        toast('Turned off public Rust join address.', 'info');
      });
    });

    $('rust-connect-copy')?.addEventListener('click', async () => {
      const cmd = $('rust-connect-cmd')?.textContent?.trim();
      if (!cmd) return;
      try {
        await navigator.clipboard.writeText(cmd);
        toast(`Copied join command: ${cmd}`, 'success');
      } catch {
        toast('Copy failed — select and copy the command manually.', 'error');
      }
    });

    $('rust-cfg-form')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const srv = activeRustServer();
      if (!srv || srv.id !== formServerId || !formSaved.size) return; // The form does not show this server yet.
      const shown = currentRustInfo?.revision;
      if (!shown) return;
      const patch = {
        hostname: $('rust-cfg-hostname')?.value?.trim(),
        level: $('rust-cfg-level')?.value,
        worldSize: Number($('rust-cfg-worldsize')?.value),
        seed: Number($('rust-cfg-seed')?.value),
        maxPlayers: Number($('rust-cfg-maxplayers')?.value),
        port: Number($('rust-cfg-port')?.value),
        saveInterval: Number($('rust-cfg-saveinterval')?.value),
        tickrate: Number($('rust-cfg-tickrate')?.value),
        tags: $('rust-cfg-tags')?.value?.trim() || '',
        description: $('rust-cfg-description')?.value?.trim() || '',
        pve: Boolean($('rust-cfg-pve')?.checked),
      };
      void runRustAction(async () => {
        await api().call('updateRustConfig', { id: srv.id, patch, ...(shown ? { revision: shown } : {}) });
        if (srv.id === formServerId) { formSaved = new Map(); currentRustInfo = null; }
        toast('Saved Rust settings and created a backup.', 'success');
      });
    });

    const runWipe = (mode) => {
      const srv = activeRustServer();
      if (!srv) return;
      const seedInput = $('rust-wipe-seed'), sizeInput = $('rust-wipe-worldsize');
      if (!seedInput.reportValidity() || !sizeInput.reportValidity()) return;
      const seed = seedInput.value === '' ? 'random' : seedInput.valueAsNumber;
      const worldSize = sizeInput.value === '' ? undefined : sizeInput.valueAsNumber;
      const dialog = $('rust-wipe-confirm');
      if (dialog.open) return;
      const target = srv.id, shown = currentRustInfo?.revision;
      if (!shown) return; // The settings this confirmation is about have not loaded yet.
      $('rust-wipe-description').textContent = `Reset ${srv.name}? ` + (mode === 'full'
        ? 'The map, saves and player blueprints will be removed.'
        : 'The map and saves will be removed. Blueprints stay.');
      dialog.returnValue = '';
      dialog.addEventListener('close', () => {
        if (dialog.returnValue !== 'wipe' || activeRustServer()?.id !== target) return;
        void runRustAction(async () => {
          const res = await api().call('wipeRustServer', { id: target, mode, seed, ...(worldSize !== undefined ? { worldSize } : {}), ...(shown ? { revision: shown } : {}) });
          toast(`Completed ${mode === 'full' ? 'full wipe' : 'map wipe (blueprints kept)'}! New map seed: ${res.config.seed}.`, 'success');
        });
      }, { once: true });
      dialog.showModal();
    };

    $('rust-wipe-map-btn')?.addEventListener('click', () => runWipe('map'));
    $('rust-wipe-full-btn')?.addEventListener('click', () => runWipe('full'));

    $('rust-plugin-pick')?.addEventListener('click', () => {
      const srv = activeRustServer();
      if (!srv) return;
      void runRustAction(async () => {
        const added = await api().call('pickInstallRustPlugin', { id: srv.id });
        if (added?.length) toast(`Installed ${added.length} Oxide plugin(s).`, 'success');
      });
    });

    $('rust-plugin-config-dialog')?.addEventListener('close', () => { editingPlugin = null; });
    $('rust-plugin-config-close')?.addEventListener('click', () => $('rust-plugin-config-dialog')?.close());
    $('rust-plugin-config-cancel')?.addEventListener('click', () => $('rust-plugin-config-dialog')?.close());
    $('rust-plugin-config-save')?.addEventListener('click', async () => {
      const target = editingPlugin;
      if (!target || target.saving || activeRustServer()?.id !== target.serverId || !$('rust-plugin-config-dialog')?.open) return;
      const area = $('rust-plugin-config-text'), save = $('rust-plugin-config-save');
      const text = area?.value ?? '';
      target.saving = true;
      if (area) area.readOnly = true;
      save.disabled = true;
      try {
        JSON.parse(text);
        await api().call('writeRustPluginConfig', { id: target.serverId, pluginName: target.pluginName, content: text, ...target.baseline });
        if (target !== editingPlugin) return;
        $('rust-plugin-config-dialog')?.close();
        toast(`Saved settings for ${target.pluginName}.`, 'success');
        await refreshRustDetails();
      } catch (err) {
        if (target === editingPlugin) setRustStatusText('rust-plugin-config-error', errorText(err), true);
      } finally {
        target.saving = false;
        if (target === editingPlugin) { save.disabled = false; if (area) area.readOnly = false; }
      }
    });

    $('rust-rcon-refresh-btn')?.addEventListener('click', () => void refreshRustDetails());
    $('rust-rcon-save-btn')?.addEventListener('click', () => {
      const srv = activeRustServer();
      if (!srv) return;
      void runRustAction(async () => {
        await api().call('rustAdminAction', { id: srv.id, kind: 'save' });
        toast('Saved the Rust world!', 'success');
      });
    });
    $('rust-rcon-broadcast-form')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const srv = activeRustServer();
      const input = $('rust-rcon-broadcast-input');
      const msg = input?.value?.trim();
      if (!srv || !msg) return;
      void runRustAction(async () => {
        await api().call('rustAdminAction', { id: srv.id, kind: 'say', message: msg });
        if (input) input.value = '';
        toast('Message sent to Rust server chat.', 'success');
      });
    });

    updateRustSetupPreview();
  }

  window.addEventListener('seedhost-state-read', (ev) => {
    const prev = activeRustServer(), next = ev.detail?.server;
    if (prev?.id !== next?.id) {
      runtimeError = '';
      downloadError = null;
      if (prev) showProgress(null, prev.id);
    }
    if (prev?.id !== next?.id || prev?.serverDir !== next?.serverDir || (!editingPlugin?.saving && prev?.snapshotId !== next?.snapshotId)) {
      if (editingPlugin && $('rust-plugin-config-dialog')?.open) {
        $('rust-plugin-config-save').disabled = true;
        setRustStatusText('rust-plugin-config-error', 'The world changed. Copy your edits and reopen the plugin.', true);
      }
      editingPlugin = null;
    }
    currentState = ev.detail || null;
    void refreshRustDetails();
  });

  if (api()?.onEvent) {
    api().onEvent((ev) => {
      if (ev?.type === 'rust-progress') showProgress(ev.progress, ev.serverId);
    });
  }

  wireControls();
})();
