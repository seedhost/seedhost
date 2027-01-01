/* Local presentation only. Busy feedback never grants authority or replaces backend readback. */
'use strict';
(() => {
  const SHOW_DELAY_MS = 300;
  const pending = new Map();
  const globalStatus = document.getElementById('action-loading');
  function makeStatus() {
    const row = globalStatus.cloneNode(true);
    row.removeAttribute('id');
    row.dataset.loadingContext = 'dialog';
    return row;
  }
  let detailText = null;
  function paint(row, entries) {
    const nextHidden = entries.length === 0;
    if (row.hidden !== nextHidden) row.hidden = nextHidden;
    // The backend can name a long sub-step (updating Fabric Loader): it replaces the generic label while it runs.
    const label = (row === globalStatus && detailText) || entries.at(-1)?.label || '';
    const text = entries.length > 1 ? `${label} (${entries.length} tasks in progress)` : label;
    const caption = row.querySelector('.loading-label');
    if (caption.textContent !== text) caption.textContent = text;
  }
  function render() {
    const entries = [...pending.values()].filter(entry => entry.visible);
    paint(globalStatus, entries);
    for (const dialog of document.querySelectorAll('dialog')) {
      let row = dialog.querySelector('[data-loading-context="dialog"]');
      const relevant = dialog.open ? entries.filter(entry => entry.dialog === dialog) : [];
      if (relevant.length && !row) {
        row = makeStatus();
        // Keep the setup rail/content grid intact; account dialogs use their ordinary flow.
        (dialog.querySelector('.setup-main') || dialog).prepend(row);
      }
      if (row) paint(row, relevant);
    }
  }
  function begin(label) {
    const token = Symbol('loading');
    const dialog = document.activeElement?.closest('dialog[open]') || [...document.querySelectorAll('dialog[open]')].at(-1) || null;
    // Delay the spinner so fast operations (< 300 ms) never flash; if a spinner is already visible in the same
    // context, attach immediately so overlapping slow actions stay continuous without flickering off.
    const alreadyShown = [...pending.values()].some(e => e.visible && (e.dialog === dialog || !dialog));
    const entry = { label: String(label || 'Working…'), dialog, visible: alreadyShown, timer: null };
    pending.set(token, entry);
    if (alreadyShown) {
      render();
    } else {
      entry.timer = setTimeout(() => {
        entry.timer = null;
        if (!pending.has(token)) return;
        entry.visible = true;
        render();
      }, SHOW_DELAY_MS);
    }
    return () => {
      const current = pending.get(token);
      if (!current) return;
      if (current.timer) clearTimeout(current.timer);
      pending.delete(token);
      if (current.visible) render();
    };
  }
  // A native modal makes background status inert; its own progress stays inside the top layer.
  const observer = new MutationObserver(render);
  for (const dialog of document.querySelectorAll('dialog')) observer.observe(dialog, {attributes:true, attributeFilter:['open']});
  async function run(label, work) {
    const finish = begin(label);
    try { return await work(); } finally { finish(); }
  }
  function detail(text) {
    const next = typeof text === 'string' && text ? text : null;
    if (next === detailText) return;
    detailText = next;
    render();
  }
  window.seedLoading = Object.freeze({begin, run, detail});

  // One icon per tone, from the shared sprite, so a toast's meaning doesn't rest on its colour alone.
  const TOAST_ICONS = {success: 'i-check', error: 'i-alert', warn: 'i-alert', info: 'i-info'};
  function toastIcon(kind) {
    const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg'), use = document.createElementNS(ns, 'use');
    svg.setAttribute('class', 'icon toast-icon'); svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#' + (TOAST_ICONS[kind] || 'i-info'));
    svg.append(use);
    return svg;
  }
  // `action` ({ label, run }) adds one button, e.g. "Undo": such a toast stays longer, pauses while the pointer or
  // keyboard focus is on it, and closes when its button is used.
  let lastSuccess = null;
  function showToast(message, kind = 'info', durationMs = 3000, sound, action = null, startFor = null) {
    const text = typeof message === 'string' ? message.trim() : '';
    const stack = document.getElementById('toast-stack');
    if (!text || !stack) return;
    // Repeated success feedback (e.g. copying the same address) needn't push a failure or Undo off screen.
    // Keep independent actions, warnings and failures, even if their visible text happens to match.
    const plainSuccess = kind === 'success' && !action && !startFor;
    if (plainSuccess && lastSuccess?.text === text && lastSuccess.node.isConnected && !lastSuccess.node.inert) {
      lastSuccess.resume();
      return { dismiss: lastSuccess.leave };
    }
    // A shown result is also heard, through the central table in sounds.js: success and error toasts by default;
    // a caller may name another action or pass null when it already played the cue for the same event.
    const cueAction = sound === undefined ? (kind === 'error' ? 'errorShown' : kind === 'success' ? 'successShown' : null) : sound;
    if (cueAction) window.seedSounds?.action(cueAction);
    const toast = document.createElement('div');
    toast.className = `toast toast-${kind}`;
    if (startFor) toast.dataset.startFor = startFor;
    const body = document.createElement('span'); body.className = 'toast-text'; body.textContent = text;
    toast.replaceChildren(toastIcon(kind), body);
    let timer = null;
    const leave = () => {
      if (toast.inert) return;
      clearTimeout(timer);
      toast.inert = true;
      toast.classList.add('is-leaving');
      const reduced = document.documentElement.dataset.motion === 'reduced' || matchMedia('(prefers-reduced-motion: reduce)').matches;
      const animations = reduced ? [] : toast.getAnimations();
      if (!animations.length) toast.remove();
      else Promise.allSettled(animations.map(a => a.finished)).then(() => toast.remove());
    };
    const hasAction = Boolean(action && typeof action.run === 'function' && action.label);
    const wait = hasAction ? Math.max(6000, durationMs) : Math.max(1200, durationMs);
    if (hasAction) {
      toast.classList.add('toast-has-action');
      const button = document.createElement('button'); button.type = 'button'; button.className = 'toast-action'; button.textContent = action.label;
      if (action.title) button.title = action.title;
      button.addEventListener('click', () => {
        if (!toast.isConnected || toast.inert) return;
        leave(); action.run();
      }, { once: true });
      toast.append(button);
    }
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'icon-button toast-close';
    close.setAttribute('aria-label', 'Dismiss notification');
    const icon = toastIcon('info'); icon.classList.remove('toast-icon');
    icon.querySelector('use').setAttribute('href', '#i-close');
    close.append(icon); close.addEventListener('click', leave); toast.append(close);
    // A newly stacked action can pass under the pointer. Keep its unread time
    // across hover and keyboard focus, with the usual grace period on return.
    let remaining = wait, deadline = 0;
    const arm = () => {
      if (!toast.isConnected || toast.inert || toast.matches(':hover, :focus-within')) return;
      deadline = performance.now() + remaining;
      timer = setTimeout(leave, remaining);
    };
    const pause = () => {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
      remaining = Math.max(0, deadline - performance.now());
    };
    const resume = () => {
      pause();
      remaining = Math.max(2500, remaining);
      arm();
    };
    toast.addEventListener('mouseenter', pause); toast.addEventListener('focusin', pause);
    toast.addEventListener('mouseleave', resume); toast.addEventListener('focusout', () => queueMicrotask(resume));
    stack.append(toast);
    while (stack.children.length > 3) {
      const available = [...stack.children].filter(row => row !== toast && !row.matches(':hover, :focus-within'));
      // Prefer replacing a routine result over an error, warning or actionable Undo, even on a fast Start.
      const replaceable = available.find(row => !row.matches('.toast-has-action, .toast-error, .toast-warn'));
      if (!replaceable && (plainSuccess || startFor)) { toast.remove(); return; }
      (replaceable || available.find(row => !row.classList.contains('toast-has-action')) || available[0] || stack.firstElementChild).remove();
    }
    arm();
    if (plainSuccess) lastSuccess = { text, node: toast, leave, resume };
    return { dismiss: leave };
  }
  // Both actionable results (mod and schedule Undo) belong to the selected world. In particular,
  // clicking the shared mod Undo button after a switch would undo a change on the new world.
  let toastWorld = null;
  window.addEventListener('seedhost-state-read', event => {
    const id = event.detail?.server?.id ?? null;
    if (toastWorld === id) return;
    toastWorld = id;
    lastSuccess = null;
    for (const toast of document.querySelectorAll('#toast-stack .toast-has-action')) toast.remove();
  });
  // Scope the instruction to the exact imported world. Remove it synchronously: even an exit
  // animation would briefly contradict a fast Start. Expired hints need no separate registry.
  function retireStartHint(serverId) {
    for (const row of document.querySelectorAll('#toast-stack [data-start-for]')) {
      if (row.dataset.startFor === serverId) row.remove();
    }
  }
  window.seedStartHint = Object.freeze({
    show(serverId, message) {
      retireStartHint(serverId);
      showToast(message, 'success', 3000, undefined, null, serverId);
    },
    retire: retireStartHint,
  });
  // Home, scheduled starts and group changes can start a different world without a local Start click.
  window.addEventListener('seedhost-state-read', event => {
    for (const row of document.querySelectorAll('#toast-stack [data-start-for]')) {
      const server = event.detail?.servers?.find(entry => entry.id === row.dataset.startFor);
      if (server && ['starting', 'running', 'stopping', 'failed'].includes(server.state)) row.remove();
    }
  });
  window.seedToast = showToast;
})();
