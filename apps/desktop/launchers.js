// "Add to launcher": pick a Minecraft launcher and this world's client pack appears in it as a new instance.
// Pure DOM; the main process finds the launchers and does the work.
'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const cleanErr = err => String(err?.message ?? err).replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '');
  const dialog = $('launcher-dialog');
  if (!dialog) return;
  let hooks = null, launchers = null, working = null, errorText = '', listing = 0;

  /** What to do next, in the launcher's own words. */
  const STEPS = {
    modrinth: result => [`Check the filename: ${result.instance}.mrpack`, 'Modrinth shows “Unknown file” because SeedHost built this pack locally, not on Modrinth.', 'Only install if the name matches and you trust the pack’s source.', `Open “${result.instance}” in your library and press Play.`],
    prism: result => [`Select “${result.instance}” in Prism Launcher.`, 'Press Launch. The first start downloads Minecraft.'],
    minecraft: result => [`Pick “${result.instance}” next to the Play button.`, 'Press Play. The first start downloads Minecraft.'],
    curseforge: result => ['In CurseForge, open Minecraft and press Create Custom Profile.', 'Press “import” at the top of that window.', `Choose “${result.file}” from your Downloads folder.`],
  };

  function showDone(result) {
    $('launcher-choose').hidden = Boolean(result);
    $('launcher-done').hidden = !result;
    if (!result) return;
    $('launcher-done').dataset.state = result.state;
    $('launcher-done-title').textContent = result.state === 'pick' ? 'One more step in CurseForge' : result.state === 'handed' ? `Sent to ${result.launcherName}` : `Added to ${result.launcherName}`;
    const steps = [...(result.opened ? [] : [`Open ${result.launcherName}.`]), ...STEPS[result.launcher](result)];
    if (hooks?.sharing?.() && ['modrinth','curseforge'].includes(result.launcher)) steps.push('If Minecraft 26.3 closes on startup on Windows, add -XX:ActiveProcessorCount=4 to this instance’s Java arguments.');
    $('launcher-done-steps').replaceChildren(...steps.map(step => el('li', '', step)));
    $('launcher-done').focus();
  }

  function render() {
    const list = $('launcher-list');
    list.setAttribute('aria-busy', String(!launchers && !errorText));
    list.replaceChildren(...(launchers ?? []).map(launcher => {
      const item = el('li'), button = el('button', 'launcher-option');
      button.type = 'button'; button.dataset.launcher = launcher.id;
      button.disabled = Boolean(launcher.reason) || Boolean(working);
      const mark = el('img', 'launcher-mark');
      mark.alt = ''; // The launcher name is already the button's label.
      mark.src = `launcher-icons/${launcher.id}.png`;
      mark.draggable = false;
      const copy = el('span', 'launcher-copy');
      copy.append(el('strong', '', launcher.name), el('small', '', working === launcher.id ? 'Adding…' : launcher.reason ?? (launcher.id === 'curseforge' ? 'Saves a file you import there' : launcher.id === 'modrinth' ? 'Unpublished pack · Expect a file warning' : 'Creates a new instance')));
      button.append(mark, copy);
      if (working === launcher.id) { const spinner = el('span', 'loading-spinner'); spinner.setAttribute('aria-hidden', 'true'); button.append(spinner); }
      item.append(button);
      return item;
    }));
    if (launchers && !launchers.some(launcher => !launcher.reason)) list.append(el('li', 'field-help', 'No launcher found. Install Modrinth App or Prism Launcher (both free), then open this again.'));
    $('export-client-mrpack').disabled = Boolean(working);
    $('launcher-close').disabled = Boolean(working);
    $('launcher-error').hidden = !errorText;
    if (errorText) $('launcher-error').textContent = errorText;
  }

  async function open() {
    if (dialog.open) return;
    launchers = null; working = null; errorText = '';
    $('launcher-graphics').hidden = !hooks?.farTerrain?.();
    $('launcher-graphics').textContent = hooks?.sharing?.() ? 'Voxy + Photon · Multiplayer SeedGen draws unexplored terrain when the host shares its seed.' : 'Voxy + Photon on supported Fabric versions. Voxy remembers areas you explore.';
    showDone(null); render();
    dialog.showModal();
    const token = ++listing;
    try { const found = await window.seedhost.call('listLaunchers'); if (token === listing) launchers = Array.isArray(found) ? found : []; }
    catch (error) { if (token === listing) errorText = cleanErr(error); }
    if (token !== listing) return;
    render();
    $('launcher-list').querySelector('button:not(:disabled)')?.focus();
  }

  async function add(id) {
    if (working || !hooks) return;
    working = id; errorText = ''; render();
    let result = null;
    // The instance is there once the call answers, even if reading the world again fails after it.
    await hooks.runAction('addPackToLauncher', { launcher: id }, undefined, reason => { errorText = reason; }, value => { result = value; });
    working = null;
    // The reason is shown in this dialog, over the page's own error banner.
    if (errorText) $('dismiss-error')?.click();
    render();
    if (result) showDone(result);
    else $('launcher-list').querySelector(`[data-launcher="${id}"]`)?.focus();
  }

  $('launcher-list').addEventListener('click', event => {
    const button = event.target.closest('button[data-launcher]');
    if (button && !button.disabled) void add(button.dataset.launcher);
  });
  $('export-client-mrpack').addEventListener('click', async () => {
    if ($('export-client-mrpack').disabled || !hooks) return;
    working = 'file'; errorText = ''; render();
    const ok = await hooks.runAction('exportClientMrpack', undefined, undefined, reason => { errorText = reason; });
    working = null;
    if (errorText) $('dismiss-error')?.click();
    render();
    if (ok) dialog.close();
  });
  for (const id of ['launcher-close', 'launcher-finish']) $(id).addEventListener('click', () => { if (!working) dialog.close(); });
  $('launcher-again').addEventListener('click', () => { showDone(null); render(); $('launcher-list').querySelector('button:not(:disabled)')?.focus(); });
  dialog.addEventListener('cancel', event => { if (working) event.preventDefault(); });
  dialog.addEventListener('close', () => { listing++; });

  window.seedLaunchers = Object.freeze({
    open,
    bind(callbacks) { hooks = callbacks; $('add-to-launcher')?.addEventListener('click', () => { if (!$('add-to-launcher').disabled) void open(); }); },
  });
})();
