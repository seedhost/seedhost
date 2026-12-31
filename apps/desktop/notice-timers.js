// In-app banners leave by themselves. Each one stays long enough to read (longer for more text and for one that asks a
// question), waits while the pointer or keyboard is on it or the window is out of sight, and never comes back for the
// same news. At most two show at once; the rest wait their turn. Nothing is lost: what still needs an answer keeps its
// bell entry and badge, and an error or address warning that left unread is added to the bell.
'use strict';
(() => {
  // Most urgent first. `asks`: has an answer button, so it stays longer. `text`: what makes it different news.
  const BANNERS = [
    { id: 'error-banner', text: 'error-text', least: 14000 },
    { id: 'keep-online-banner', text: 'keep-online-banner-text', least: 20000, asks: true },
    { id: 'notify-banner', text: 'notify-banner-text', least: 10000 },
    { id: 'app-notice', text: 'app-notice-text', least: 14000 },
    { id: 'address-health-banner', text: 'address-health-text', least: 20000, asks: true },
    { id: 'update-banner', text: 'update-banner-title', least: 14000 },
  ];
  const MAX_SHOWN = 2, MS_PER_CHARACTER = 70, LONGEST = 40000;
  const speed = Number(document.documentElement.dataset.noticeSpeed) || 1; // Tests shorten the wait.
  const readingTime = banner => Math.min(LONGEST, Math.max(banner.least, 4000 + banner.words.textContent.trim().length * MS_PER_CHARACTER)) / speed;
  const banners = BANNERS.map(rule => ({ ...rule, node: document.getElementById(rule.id), words: document.getElementById(rule.text), generation: 0, news: null, left: 0, since: 0, timer: null, expired: false })).filter(banner => banner.node && banner.words);
  // Downloading and restarting are progress, not news: that banner stays until it is done.
  const working = banner => banner.id === 'update-banner' && (banner.node.dataset.state === 'downloading' || /restarting/i.test(document.getElementById('update-banner-pill')?.textContent ?? ''));
  // An error or an incoming hand-off takes the update's place (components.css); its time only runs once it can be seen.
  const handoff = document.getElementById('incoming-handoff');
  const covered = banner => banner.id === 'update-banner' && (handoff?.hidden === false || banners.some(other => other.id === 'error-banner' && !other.node.hidden && !other.expired));
  const wanted = banner => !banner.node.hidden && !banner.expired && !covered(banner);
  const held = banner => banner.node.matches(':hover, :focus-within');

  /** The world an address warning is about (renderer.js puts it first in the key). */
  const addressServer = banner => (banner.node.dataset.noticeKey ?? '').split('|')[0];

  function stop(banner) {
    if (banner.timer === null) return;
    clearTimeout(banner.timer); banner.timer = null;
    banner.left = Math.max(1500 / speed, banner.left - (performance.now() - banner.since));
  }
  function expire(banner) {
    banner.timer = null;
    if (held(banner)) { banner.left = 2500 / speed; return; }
    const finish = () => {
      if (!banner.leaving || generation !== banner.generation) return;
      banner.leaving = false; banner.expired = true;
      banner.node.classList.remove('is-leaving');
      if (banner.id === 'notify-banner') window.seedNotifications?.bannerShown?.();
      if (banner.id === 'error-banner') window.seedNotifications?.missed?.(banner.words.textContent);
      if (banner.id === 'address-health-banner') window.seedNotifications?.missed?.(banner.words.textContent, addressServer(banner));
      arrange();
    };
    banner.leaving = true;
    const generation = ++banner.generation;
    banner.node.classList.add('is-leaving');
    const reduced = document.documentElement.dataset.motion === 'reduced' || matchMedia('(prefers-reduced-motion: reduce)').matches;
    const motions = reduced ? [] : banner.node.getAnimations().filter(motion => motion.animationName === 'feedback-out');
    if (motions.length) Promise.allSettled(motions.map(motion => motion.finished)).then(finish); else finish();
  }
  /** Decide what shows, and run the clock only for what can be seen. */
  function arrange() {
    const readable = document.visibilityState === 'visible' && !document.querySelector('dialog:modal');
    let shown = 0;
    for (const banner of banners) {
      const show = wanted(banner) && shown < MAX_SHOWN;
      if (show) shown++;
      const state = banner.node.hidden || show ? null : banner.expired ? 'done' : 'waiting';
      if (state === null) { if ('notice' in banner.node.dataset) delete banner.node.dataset.notice; }
      else if (banner.node.dataset.notice !== state) banner.node.dataset.notice = state;
      const run = show && !banner.leaving && !working(banner) && !held(banner) && readable;
      if (run && banner.timer === null) { banner.since = performance.now(); banner.timer = setTimeout(expire, banner.left, banner); }
      else if (!run) stop(banner);
    }
  }
  function changed(banner, reopened) {
    if (banner.node.hidden) { stop(banner); banner.news = null; banner.expired = false; banner.leaving = false; banner.node.classList.remove('is-leaving'); return; }
    const news = `${banner.words.textContent}|${banner.node.dataset.noticeKey ?? ''}|${banner.id === 'update-banner' ? banner.node.dataset.state : ''}`;
    if (news === banner.news && !reopened) return;
    stop(banner);
    banner.news = news; banner.expired = false; banner.leaving = false; banner.node.classList.remove('is-leaving');
    banner.left = readingTime(banner);
  }
  /** Show a banner that had its time once more: the same thing failed again, or the person came back to it. */
  function reopen(id) {
    const banner = banners.find(item => item.id === id);
    if (!banner || banner.node.hidden) return;
    changed(banner, true); arrange();
  }
  window.addEventListener('seedhost-notification-open', event => {
    const banner = banners.find(item => item.id === 'address-health-banner');
    if (banner?.expired && event.detail?.serverId && event.detail.serverId === addressServer(banner)) reopen(banner.id);
  });
  // The same buttons serve successive offers. A poll between pointer-down (or Space-down)
  // and click must not transfer consent to the replacement, even when the wording matches.
  function guardActions(node) {
    let pressed;
    const remember = () => { pressed = node.dataset.noticeKey; };
    node.addEventListener('pointerdown', remember, true);
    node.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      if (event.repeat) event.preventDefault();
      else remember();
    }, true);
    node.addEventListener('click', event => {
      const changed = pressed !== undefined && pressed !== node.dataset.noticeKey;
      pressed = undefined;
      if (!changed && event.detail < 2) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (changed) window.seedToast?.('This request changed. Check it before responding.', 'warn');
    }, true);
  }
  if (handoff) guardActions(handoff);
  if (handoff) new MutationObserver(arrange).observe(handoff, { attributes: true, attributeFilter: ['hidden'] });
  for (const banner of banners) {
    if (banner.asks || banner.id === 'notify-banner') guardActions(banner.node);
    new MutationObserver(records => {
      // Hidden and shown again in one go (the same action failed twice) is news again.
      // Polls rewrite child buttons’ hidden flags even when the banner itself never changed.
      changed(banner, records.some(record => record.target === banner.node && record.attributeName === 'hidden' && record.oldValue !== null));
      arrange();
    }).observe(banner.node, { subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true, attributeFilter: ['hidden', 'data-state', 'data-notice-key'] });
    for (const type of ['mouseenter', 'mouseleave', 'focusin']) banner.node.addEventListener(type, arrange);
    banner.node.addEventListener('focusout', () => queueMicrotask(arrange));
    changed(banner, true);
  }
  // A modal makes the banners underneath it inert, even though the window is visible.
  const dialogs = new MutationObserver(arrange);
  for (const dialog of document.querySelectorAll('dialog')) dialogs.observe(dialog, { attributes: true, attributeFilter: ['open'] });
  document.addEventListener('visibilitychange', arrange);
  arrange();
  window.seedNoticeTimers = Object.freeze({ reopen });
})();
