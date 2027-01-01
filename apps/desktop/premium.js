/* SeedHost Premium Modular Subscription Builder, Cloud Backups & DeepSeek V4.1 Flash Agentic Server Engineer */
'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const errorText = (error) => String(error?.message || error).replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '');
  const api = () => window.seedhost;
  const toast = (msg, kind = 'info') => window.seedToast?.(msg, kind, 3600);

  const tierNames = { none: 'Not included', agent_starter: 'Standard', agent_pro: 'Pro', sync_15gb: '15 GB', sync_50gb: '50 GB' };
  const tierViews = new WeakMap();
  function put(id, value) {
    const el = $(id);
    if (el && el.textContent !== value) el.textContent = value;
  }
  function part(tag, className, text) {
    const el = document.createElement(tag);
    el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }
  const fmtUsage = micro => micro > 0 && micro < 10_000 ? '<$0.01' : fmtUsd(Math.round(micro / 10_000));
  function fillTrack(id, used, held, total) {
    const width = n => Math.max(0, Math.min(100, (Number(n) || 0) / (total || 1) * 100));
    const solid = $(id + '-fill'), pending = $(id + '-held');
    if (solid) solid.style.width = `${width(used)}%`;
    if (pending) pending.style.width = `${Math.min(100 - width(used), width(held))}%`;
  }

  // The first state event may have arrived before this deferred script loaded.
  let appState = window.seedDashboard?.currentState?.() ?? null, agentWorldEpoch = 0;
  let refreshId = 0;
  let premiumData = null; // { signedIn, baseUrl, autoSyncOnStop, catalog, subscription, error }
  let draftSelection = { agent: 'none', cloudSync: 'none' };
  let lastPaidSelection = null;
  let accountDrawerOpen = false;
  let cloudSnapshots = [];
  let cloudUsage = null; // The last answer about this account's cloud storage.
  let deletingSnapshot = null; // The cloud backup whose Delete was pressed once.
  const emptyAgentState = () => ({ autoApproveSafeFixes: false, quota: null, messages: [], pendingProposals: [] });
  let agentState = emptyAgentState();
  let agentPendingPrompt = null; // Optimistic user bubble while waiting for DeepSeek
  let billingWait = null;
  let busy = false, premiumGeneration = 0, agentRead = 0;

  function fmtBytes(n) {
    const val = Number(n) || 0;
    if (val >= 1024 ** 3) return `${(val / 1024 ** 3).toFixed(2)} GB`;
    if (val >= 1024 ** 2) return `${(val / 1024 ** 2).toFixed(1)} MB`;
    if (val >= 1024) return `${(val / 1024).toFixed(1)} KB`;
    return `${val} B`;
  }

  function fmtUsd(cents) {
    return `$${((Number(cents) || 0) / 100).toFixed(2)}`;
  }

  const cloudBackupsOpen = () => Boolean($('cloud-backups-dialog')?.open);
  let cloudRequest = 0, cloudAccountEpoch = 0, checkingCloudAccount = false;
  let renderedCloudRows = '';
  let cloudActionFeedback = '', cloudListError = '';
  function showCloudFeedback() {
    const fb = $('cloud-sync-feedback');
    if (fb) fb.textContent = [cloudActionFeedback, cloudListError].filter(Boolean).join(' ');
  }
  // A toast behind a modal is neither readable nor reachable. Keep the outcome beside the actions.
  function runCloudAction(epoch, progress, action) {
    return runPremiumAction(async current => {
      if (epoch !== cloudAccountEpoch || !cloudBackupsOpen()) return;
      const show = (msg, kind) => {
        if (!current() || epoch !== cloudAccountEpoch) return;
        cloudActionFeedback = msg;
        showCloudFeedback();
        if (!cloudBackupsOpen()) toast(msg, kind);
      };
      cloudActionFeedback = progress;
      showCloudFeedback();
      renderCloudSync(cloudUsage);
      try { await action(show); }
      catch (error) { show(errorText(error), 'error'); }
    });
  }
  let cloudLabelRevision = 0;
  function clearCloudDraft() {
    ++cloudLabelRevision;
    deletingSnapshot = null;
    for (const id of ['cloud-sync-passphrase', 'cloud-sync-note']) if ($(id)) $(id).value = '';

  }
  function forgetCloudAccount() {
    ++cloudRequest;
    ++cloudAccountEpoch;
    checkingCloudAccount = true;
    cloudSnapshots = []; cloudUsage = null;
    cloudActionFeedback = cloudListError = '';
    showCloudFeedback();
    clearCloudDraft();
    renderCloudSync(null);
  }
  function forgetPremiumAccount() {
    ++premiumGeneration;
    busy = false;
    stopStripeSyncPoll();
    premiumData = { signedIn: false, subscription: null, catalog: premiumData?.catalog };
    draftSelection = { agent: 'none', cloudSync: 'none' };
    lastPaidSelection = null;
    setAccountDrawerOpen(false);
    for (const id of ['premium-signed-in-user', 'premium-signed-in-detail']) if ($(id)) $(id).textContent = '';
    if ($('cloud-sync-auto-toggle')) $('cloud-sync-auto-toggle').checked = false;
    forgetCloudAccount();
    agentState = emptyAgentState();
    agentPendingPrompt = null;
    engineerOwned = false;
    if ($('agent-prompt-input')) $('agent-prompt-input').value = '';
    renderAgentDrawer();
  }
  function openCloudBackups() {
    const dialog = $('cloud-backups-dialog');
    if (dialog && !dialog.open) { deletingSnapshot = null; dialog.showModal(); }
    renderCloudSync(cloudUsage);
    void refreshCloudSync();
  }

  function setAccountDrawerOpen(open, restoreFocus = false) {
    accountDrawerOpen = Boolean(open);
    const panel = $('premium-account-panel'), toggle = $('premium-account-toggle-btn');
    if (panel) panel.hidden = !accountDrawerOpen;
    toggle?.setAttribute('aria-expanded', String(accountDrawerOpen));
    if (open) $('premium-account-close-btn')?.focus();
    else if (restoreFocus) toggle?.focus();
  }

  function billingDate(sub) {
    return sub?.currentPeriodEnd ? new Date(sub.currentPeriodEnd).toLocaleDateString() : 'at the end of the billing period';
  }

  /** Premium follows the SeedHost account. Signed out: open the account sign-in. Signed in but not linked yet: retry the link. */
  function openSeedHostSignIn() {
    if (premiumData?.account?.signedIn || premiumData?.retryRequired) {
      void runPremiumAction(async () => {
        await refreshPremium();
        if (!premiumData?.signedIn) throw new Error('Could not connect to Premium. Try again in a moment.');
      });
      return;
    }
    setAccountDrawerOpen(false);
    window.dispatchEvent(new CustomEvent('seedhost-open-account'));
  }

  const billingOwner = data => data?.account?.username ?? data?.subscription?.username;
  function ownsReceipt(data, username) {
    return Boolean(username && data?.signedIn && data.subscription?.username === username && data.subscription.entitlements
      && (!data.account || (data.account.signedIn && data.account.username === username)));
  }
  const billingKey = sub => JSON.stringify([sub?.selection?.agent, sub?.selection?.cloudSync, sub?.status,
    sub?.cancelAtPeriodEnd, sub?.paused, sub?.entitlements?.active]);

  function showPendingBilling() {
    const box = $('premium-checkout-pending');
    if (!box) return;
    const wait = billingWait;
    box.hidden = !wait || checkingCloudAccount;
    if (!wait) return;
    const checkout = wait.source === 'checkout';
    put('premium-pending-title', checkout ? 'Waiting for Stripe Checkout' : 'Checking Stripe billing');
    const message = wait.error ? 'Not confirmed. Check again when you’re online.'
      : checkout ? 'Finish in your browser. No need to pay again.' : 'Check again after saving changes in your browser.';
    put('premium-pending-detail', wait.timer ? message : 'Automatic checks paused. You can still check again.');
    const button = $('premium-recheck-btn');
    if (button) {
      button.disabled = busy || !!wait.flight || checkingCloudAccount;
      put('premium-recheck-btn', wait.flight && wait.manual ? 'Checking…' : 'Check again');
    }
  }

  function stopStripeSyncPoll() {
    if (billingWait?.timer) clearInterval(billingWait.timer);
    billingWait = null;
    showPendingBilling();
  }

  // Focus, the return link, the check button and the timer share one in-flight operation.
  // The wait object itself is the generation: a late answer cannot finish a newer session.
  async function checkPendingStripeSync(manual = false) {
    const wait = billingWait;
    if (!wait || checkingCloudAccount) return false;
    if (wait.flight) return wait.flight;
    if (!manual && Date.now() > wait.deadline) {
      if (wait.timer) clearInterval(wait.timer);
      wait.timer = null;
      showPendingBilling();
      return false;
    }
    const account = cloudAccountEpoch;
    const current = () => billingWait === wait && account === cloudAccountEpoch && !checkingCloudAccount;
    wait.manual = manual;
    wait.flight = (async () => {
      try {
        let verified = false;
        if (wait.sessionId && premiumData?.signedIn) {
          const res = await api().call('premiumVerifyCheckout', { sessionId: wait.sessionId });
          if (!current()) return false;
          verified = res?.synced && res.subscription?.username === wait.username;
        }
        const request = refreshId;
        const next = await api().call('premiumStatus');
        if (!current() || request !== refreshId) return false;
        if (!ownsReceipt(next, wait.username)) {
          wait.error = true;
          return false;
        }
        wait.error = false;
        const changed = billingKey(next.subscription) !== wait.baseline;
        // Checkout can be confirmed before our service sees the payment. Retain the session ID
        // until a fresh receipt confirms activation, or the actual billing state changes.
        if (!changed && !(verified && next.subscription.entitlements.active)) return false;
        stopStripeSyncPoll();
        ++refreshId;
        premiumData = next;
        acceptSubscriptionSelection(next.subscription);
        renderPremium();
        renderAgentDrawer();
        renderCloudSync(cloudUsage);
        if (cloudBackupsOpen()) void refreshCloudSync();
        toast(next.subscription.entitlements.active ? 'Premium plan updated.' : 'Billing status updated.', 'success');
        return true;
      } catch {
        wait.error = true;
        return false;
      }
    })();
    showPendingBilling();
    try { return await wait.flight; }
    finally {
      wait.flight = null;
      if (billingWait === wait) showPendingBilling();
    }
  }

  function startStripeSyncPoll(source, sessionId = null) {
    stopStripeSyncPoll();
    setAccountDrawerOpen(false);
    billingWait = { source, sessionId, username: billingOwner(premiumData), baseline: billingKey(premiumData?.subscription),
      deadline: Date.now() + 3 * 60 * 1000, timer: setInterval(() => { void checkPendingStripeSync(); }, 2500) };
    renderModularBuilder();
  }

  // Usage refreshes and a reconnect to the same plan are not edits to the user's draft.
  function acceptSubscriptionSelection(subscription) {
    const selection = subscription?.selection;
    if (!selection) return;
    const paid = subscription.hasActiveSubscription || subscription.entitlements?.active
      || subscription.status === 'past_due' || subscription.paused === 'dispute';
    const next = paid ? { agent: selection.agent || 'none', cloudSync: selection.cloudSync || 'none' }
      : { agent: 'none', cloudSync: 'none' };
    if (subscription.status === 'past_due' || subscription.paused === 'dispute'
        || ((paid || lastPaidSelection) && (next.agent !== lastPaidSelection?.agent || next.cloudSync !== lastPaidSelection?.cloudSync))) {
      draftSelection = { ...next };
    }
    lastPaidSelection = paid ? next : null;
  }

  async function refreshPremium() {
    if (typeof api()?.call !== 'function') return;
    const id = ++refreshId;
    let next;
    try { next = await api().call('premiumStatus'); }
    catch {
      if (id !== refreshId) return;
      // An unavailable account check is not proof of the prior owner. A normal connection
      // outage, on the other hand, retains the user's selection and the existing Engineer tab.
      next = { signedIn: false, subscription: null, catalog: premiumData?.catalog, retryRequired: true,
        account: checkingCloudAccount ? null : premiumData?.account };
    }
    if (id !== refreshId || !next) return;
    const previousUser = billingOwner(premiumData), currentUser = billingOwner(next);
    if (next.signedIn && !ownsReceipt(next, currentUser)) {
      forgetPremiumAccount();
      next = { signedIn: false, subscription: null, catalog: next.catalog, account: next.account, retryRequired: true };
    } else if (previousUser && previousUser !== currentUser) forgetPremiumAccount();
    const wasChecking = checkingCloudAccount;
    premiumData = next;
    checkingCloudAccount = false;
    acceptSubscriptionSelection(next.subscription);
    renderPremium();
    if (wasChecking) renderAgentDrawer();
    renderCloudSync(cloudUsage);
    if (premiumData.signedIn && cloudBackupsOpen()) await refreshCloudSync();
  }

  async function refreshCloudSync() {
    if (checkingCloudAccount || !premiumData?.signedIn) return;
    const request = ++cloudRequest;
    try {
      const res = await api().call('cloudSyncList', {});
      if (request !== cloudRequest) return;
      const next = res?.snapshots || [];
      if (deletingSnapshot && JSON.stringify(next) !== JSON.stringify(cloudSnapshots)) deletingSnapshot = null;
      cloudSnapshots = next; cloudUsage = res;
      cloudListError = '';
      showCloudFeedback();
      renderCloudSync(res);
    } catch (err) {
      if (request !== cloudRequest) return;
      cloudListError = errorText(err);
      showCloudFeedback();
    }
  }

  /** The add-on is active. While Premium can't be reached the last known answer stands, so the tab doesn't come and go. */
  let engineerOwned = false;
  function agentEntitled() {
    const sub = premiumData?.subscription;
    if (sub || !premiumData?.account?.signedIn) engineerOwned = Boolean(sub?.entitlements?.active && sub.entitlements.agentTier && sub.entitlements.agentTier !== 'none');
    return engineerOwned;
  }
  /** One chat, two homes: its own sidebar page with the add-on, the drawer (with the offer) without it. */
  function placeEngineer() {
    const tab = $('engineer-tab'), panel = $('engineer-panel'), drawer = $('agent-helper-drawer'), chat = document.querySelector('.agent-drawer-inner');
    if (!tab || !panel || !drawer || !chat) return;
    const owned = agentEntitled(), home = owned ? panel : drawer;
    if (chat.parentElement !== home) { if (drawer.open) drawer.close(); home.append(chat); renderAgentDrawer(); }
    if (tab.hidden === owned) tab.hidden = !owned;
    if (!owned && window.seedNav?.current?.() === 'engineer') window.seedNav.select('premium');
  }

  function renderPremium() {
    const data = premiumData;
    const sub = data?.subscription;
    const signedIn = Boolean(data?.signedIn);

    const badge = $('nav-premium-badge');
    if (badge) {
      badge.hidden = !sub?.entitlements?.active;
      badge.textContent = badge.hidden ? '' : sub.formattedMonthly;
    }
    placeEngineer();

    const disconnected = !signedIn && (data?.account?.signedIn || data?.retryRequired);
    const paused = sub?.paused === 'dispute', due = sub?.status === 'past_due';
    const state = paused ? 'Paused' : due ? 'Payment needed' : sub?.entitlements.active ? sub.formattedMonthly : 'Free plan';
    const user = billingOwner(data);
    const accountPill = $('premium-account-pill');
    if (accountPill) {
      accountPill.textContent = checkingCloudAccount ? 'Checking account…' : disconnected ? (user ? `@${user}` : 'Not connected')
        : signedIn && user ? `@${user} · ${state}` : 'Free plan';
      accountPill.className = `badge ${paused || due ? 'is-warn' : sub?.entitlements.active ? 'is-ok' : ''}`;
    }
    const cloudBtn = $('premium-cloud-backups-btn'), ents = sub?.entitlements;
    if (cloudBtn) cloudBtn.hidden = checkingCloudAccount || !(signedIn && ((ents?.active && ents.cloudSyncTier && ents.cloudSyncTier !== 'none')
      || sub?.cloudSync?.snapshotCount > 0 || sub?.cloudSync?.groupBytes > 0));
    const toggle = $('premium-account-toggle-btn');
    if (toggle) {
      toggle.disabled = !data || checkingCloudAccount || (disconnected && busy);
      toggle.textContent = !data ? 'Connecting…' : signedIn ? 'Account & Billing' : disconnected ? 'Retry Premium' : 'Sign in';
    }
    if ((!signedIn || checkingCloudAccount) && accountDrawerOpen) setAccountDrawerOpen(false);
    const feedback = $('premium-auth-feedback');
    if (feedback) {
      feedback.hidden = !disconnected;
      put('premium-auth-feedback', !disconnected ? '' : data?.account?.signedIn
        ? 'You’re signed in to SeedHost. Couldn’t reach Premium. Check your connection and retry.'
        : 'Couldn’t confirm your plan. Retry Premium to reconnect.');
    }
    const detail = paused ? 'Paused · Your bank is reviewing a payment. Your worlds and backups are kept.'
      : due ? 'Payment needed · Update your payment method in Stripe.'
      : sub?.entitlements.active ? `${sub.formattedMonthly} · ${sub.cancelAtPeriodEnd ? 'Access ends' : 'Renews'} ${billingDate(sub)}`
      : 'Free plan · No recurring charge';
    put('premium-signed-in-user', signedIn && !checkingCloudAccount ? `@${user}` : '');
    put('premium-signed-in-detail', signedIn && !checkingCloudAccount ? detail : '');
    const autoSync = $('cloud-sync-auto-toggle');
    if (autoSync && signedIn) autoSync.checked = Boolean(data.autoSyncOnStop);

    renderModularBuilder();
  }

  const planLocked = () => busy || checkingCloudAccount || !!billingWait
    || premiumData?.subscription?.status === 'past_due' || premiumData?.subscription?.paused === 'dispute';

  // Polls must not replace a focused radio or close a screen reader's current group.
  function tierCards(containerId, category, plans, fallback) {
    const container = $(containerId);
    if (!container) return;
    const key = JSON.stringify(plans);
    if (tierViews.get(container) !== key) {
      const buttons = [{ id: 'none', priceCents: 0 }, ...plans].map(plan => {
        const { id } = plan;
        const btn = part('button', 'modular-tier');
        btn.type = 'button';
        btn.setAttribute('role', 'radio');
        btn.dataset.category = category;
        btn.dataset.tier = id;
        const top = part('span', 'modular-tier-top');
        const dot = part('span', 'modular-tier-radio');
        dot.setAttribute('aria-hidden', 'true');
        top.append(dot, part('span', 'modular-tier-name', tierNames[id] || plan.name));
        const desc = id === 'none' ? fallback : category === 'agent'
          ? `${fmtUsd(plan.apiBudgetCents)} monthly AI allowance`
          : id === 'sync_15gb' ? 'For everyday backups' : 'More room for large worlds';
        btn.append(top, part('span', 'modular-tier-price', id === 'none' ? 'Free' : `${fmtUsd(plan.priceCents)}/mo`),
          part('span', 'modular-tier-sub', desc));
        btn.addEventListener('click', () => {
          if (planLocked() || btn.disabled) return;
          draftSelection = { ...draftSelection, [category]: id };
          renderModularBuilder();
        });
        btn.addEventListener('keydown', ev => {
          const index = buttons.indexOf(btn), n = buttons.length;
          const target = { ArrowLeft: (index + n - 1) % n, ArrowUp: (index + n - 1) % n,
            ArrowRight: (index + 1) % n, ArrowDown: (index + 1) % n, Home: 0, End: n - 1 }[ev.key];
          if (!Number.isInteger(target) || ev.metaKey || ev.ctrlKey || ev.altKey) return;
          ev.preventDefault();
          buttons[target].click();
          buttons[target].focus();
        });
        return btn;
      });
      container.replaceChildren(...buttons);
      tierViews.set(container, key);
    }
    for (const button of container.children) {
      const selected = button.dataset.tier === draftSelection[category];
      button.disabled = planLocked();
      button.tabIndex = selected ? 0 : -1;
      button.classList.toggle('is-selected', selected);
      button.setAttribute('aria-checked', String(selected));
    }
  }

  function selectedPlan(catalog, selection) {
    const agent = catalog.agentPlans.find(plan => plan.id === selection.agent);
    const cloud = catalog.cloudSyncPlans.find(plan => plan.id === selection.cloudSync);
    const items = [agent, cloud].filter(Boolean);
    return { agent, cloud, items, cents: items.reduce((sum, item) => sum + item.priceCents, 0) };
  }

  // Usage is live for the purchased plan. Never paint an upgrade as already granted.
  function showReceiptLine(which, item, previous, sub, changing) {
    const id = `premium-${which}`;
    const agent = which === 'agent';
    const name = tier => tierNames[tier?.id || 'none'] || tier.name;
    const label = changing && name(item) !== name(previous) ? `${name(previous)} → ${name(item)}` : name(item);
    const groups = sub?.cloudSync?.groupsAvailable;
    const detail = agent ? `${fmtUsd(item?.apiBudgetCents)} monthly AI allowance`
      : groups === false ? 'Solo backups' : groups ? 'Cloud Groups included' : 'Cloud Groups where available';
    put(`${id}-price`, item ? `${fmtUsd(item.priceCents)}/mo` : '$0.00');
    put(`${id}-detail`, item ? `${label} · ${detail}` : label);
    const ent = sub?.entitlements;
    const owned = ent?.active && (agent ? ent.agentTier && ent.agentTier !== 'none' : ent.cloudSyncTier && ent.cloudSyncTier !== 'none');
    const active = premiumData?.signedIn && !checkingCloudAccount;
    const action = $(agent ? 'premium-open-engineer' : 'premium-manage-cloud');
    if (action) action.hidden = !active || changing || !(owned || (!agent && sub?.cloudSync?.snapshotCount > 0));
    const meter = $(`${id}-allowance`);
    if (!meter) return;
    const used = agent ? sub?.aiUsage?.spendMicroUsd : sub?.cloudSync?.usedBytes;
    const held = agent ? sub?.aiUsage?.reservedMicroUsd : sub?.cloudSync?.reservedBytes;
    const budget = agent ? sub?.aiUsage?.budgetMicroUsd : sub?.cloudSync?.quotaBytes;
    meter.hidden = !(active && owned && !changing && budget > 0 && Number.isFinite(used));
    fillTrack(id, meter.hidden ? 0 : used, meter.hidden ? 0 : held, budget);
    const amount = agent ? fmtUsage : fmtBytes;
    put(`${id}-usage`, meter.hidden ? '' : `${amount(used)} used${held > 0 ? ` · ${amount(held)} pending` : ''}`);
  }

  function showPlanChange(sub, next, previous, changing) {
    const preview = $('premium-plan-change');
    if (!preview) return;
    preview.hidden = !changing;
    if (!changing) {
      put('premium-price-change', '');
      put('premium-change-impact', '');
      return;
    }
    const cancel = !next.items.length;
    const from = `${fmtUsd(previous.cents)}/mo`, to = `${fmtUsd(next.cents)}/mo`;
    put('premium-price-change', `${from} → ${to}${cancel ? '' : ' · Prorated'}`);
    const used = sub.cloudSync?.usedBytes;
    const notes = [];
    if (cancel) notes.push('Keep your add-ons through the end of the paid period.');
    else {
      if (next.cents > previous.cents) notes.push('Stripe may charge the difference now.');
      else notes.push('Stripe adjusts your next invoice.');
      if (sub.cancelAtPeriodEnd) notes.push('Updating also resumes renewal.');
    }
    if (!next.cloud && previous.cloud) notes.push('New uploads stop. You can still restore.');
    else if (used > next.cloud?.quotaBytes) notes.push(`${fmtBytes(used)} exceeds ${next.cloud.quotaGb} GB. Free space to resume uploads.`);
    put('premium-change-impact', notes.join(' '));
  }

  function renderModularBuilder() {
    const catalog = premiumData?.catalog;
    if (!catalog) return;
    tierCards('modular-agent-tiers', 'agent', catalog.agentPlans, 'Manual troubleshooting');
    tierCards('modular-sync-tiers', 'cloudSync', catalog.cloudSyncPlans, 'Local backups on this PC');
    for (const pill of document.querySelectorAll('.premium-preset-pill')) {
      const { presetAgent: agent, presetSync: cloudSync } = pill.dataset;
      const plan = selectedPlan(catalog, { agent, cloudSync });
      const match = agent === draftSelection.agent && cloudSync === draftSelection.cloudSync;
      pill.classList.toggle('is-active', match);
      pill.setAttribute('aria-pressed', String(match));
      pill.disabled = planLocked() || (agent !== 'none' && !plan.agent) || (cloudSync !== 'none' && !plan.cloud);
      const price = pill.querySelector('strong'), label = `${fmtUsd(plan.cents)}/mo`;
      if (price && price.textContent !== label) price.textContent = label;
    }

    const sub = premiumData?.subscription;
    const signedIn = Boolean(premiumData?.signedIn);
    const activeSel = sub?.selection;
    const matchesCurrent = Boolean(signedIn && sub?.entitlements?.active && activeSel?.agent === draftSelection.agent
      && activeSel?.cloudSync === draftSelection.cloudSync);
    const changing = Boolean(signedIn && !checkingCloudAccount && sub?.hasActiveSubscription && sub.entitlements?.active && !matchesCurrent);
    const next = selectedPlan(catalog, draftSelection), previous = selectedPlan(catalog, activeSel || {});
    if (Number.isSafeInteger(sub?.monthlyCents) && sub.monthlyCents >= 0) previous.cents = sub.monthlyCents;
    const selectedItems = next.items, totalCents = matchesCurrent ? previous.cents : next.cents;
    const rateNote = $('premium-rate-note');
    if (rateNote) rateNote.hidden = !matchesCurrent || previous.cents === next.cents;
    showReceiptLine('agent', next.agent, previous.agent, sub, changing);
    showReceiptLine('cloud', next.cloud, previous.cloud, sub, changing);
    showPlanChange(sub, next, previous, changing);
    const groups = sub?.cloudSync?.groupsAvailable;
    put('premium-keep-value', Number.isSafeInteger(sub?.cloudSync?.maxUploadBytes)
      ? 'Choose how many automatic copies to keep' : 'Store Minecraft & Rust backups off this PC');
    put('premium-home-value', groups ? 'Members host Minecraft, even when the owner is offline' : 'Restore a separate copy without replacing your world');
    put('premium-group-value', groups === false ? 'Cloud Groups are not enabled on this service'
      : `Cloud Groups${groups ? ' · Always-on home' : ' where available'} · <name>.play.seedhost.org`);
    put('modular-total-price', `${fmtUsd(totalCents)}/mo`);

    const planBadge = $('premium-plan-badge');
    const disputePaused = Boolean(signedIn && sub?.paused === 'dispute');
    const reset = $('premium-revert-btn');
    if (reset) reset.disabled = planLocked();
    if (planBadge) {
      if (checkingCloudAccount || (!signedIn && (premiumData.account?.signedIn || premiumData.retryRequired))) {
        planBadge.textContent = 'Not confirmed';
        planBadge.className = 'badge is-warn';
      } else if (disputePaused) {
        planBadge.textContent = 'Paused';
        planBadge.className = 'badge is-warn';
      } else if (sub?.status === 'past_due') {
        planBadge.textContent = 'Payment needed';
        planBadge.className = 'badge is-warn';
      } else if (sub?.cancelAtPeriodEnd) {
        planBadge.textContent = 'Cancels at period end';
        planBadge.className = 'badge is-warn';
      } else if (matchesCurrent) {
        planBadge.textContent = 'Current plan';
        planBadge.className = 'badge is-ok';
      } else if (selectedItems.length) {
        planBadge.textContent = `${selectedItems.length} add-on${selectedItems.length > 1 ? 's' : ''}`;
        planBadge.className = 'badge';
      } else {
        planBadge.textContent = 'Free';
        planBadge.className = 'badge';
      }
    }

    const alertBox = $('premium-billing-alert');
    const alertText = $('premium-billing-alert-text');
    const alertBtn = $('premium-billing-alert-btn');
    if (alertBox && alertText && alertBtn) {
      alertBtn.hidden = false;
      if (disputePaused) {
        // The bank decides; there is nothing to click. Worlds and backups stay.
        alertBox.hidden = false;
        alertBox.classList.add('is-danger');
        alertText.textContent = sub.pausedReason || 'Premium is paused while a payment dispute is open. Your worlds and backups are kept.';
        alertBtn.hidden = true;
      } else if (signedIn && sub?.status === 'past_due') {
        alertBox.hidden = false;
        alertBox.classList.add('is-danger');
        alertText.textContent = 'Your latest Stripe renewal failed. Update your payment method to restore your add-ons.';
        alertBtn.textContent = 'Update payment method (Stripe)';
        alertBtn.dataset.action = 'portal';
        alertBtn.disabled = busy;
      } else if (signedIn && sub?.cancelAtPeriodEnd && sub?.entitlements?.active) {
        const endDate = sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd).toLocaleDateString() : 'the end of your cycle';
        alertBox.hidden = false;
        alertBox.classList.remove('is-danger');
        alertText.textContent = `Scheduled to cancel on ${endDate}.`;
        alertBtn.hidden = changing;
        alertBtn.textContent = 'Resume subscription';
        alertBtn.dataset.action = 'resume';
        alertBtn.disabled = busy;
      } else {
        alertBox.hidden = true;
      }
    }

    const hasLiveStripeSub = Boolean(signedIn && sub?.hasActiveSubscription);
    const checkoutBtn = $('premium-checkout-btn');
    if (checkoutBtn) {
      checkoutBtn.classList.toggle('is-current-plan', matchesCurrent);
      if (billingWait && signedIn && !checkingCloudAccount) {
        checkoutBtn.disabled = true;
        checkoutBtn.textContent = 'Waiting for Stripe…';
      } else if (checkingCloudAccount) {
        checkoutBtn.disabled = true;
        checkoutBtn.textContent = 'Checking your account…';
      } else if (disputePaused) {
        checkoutBtn.disabled = true;
        checkoutBtn.textContent = 'Paused during a payment dispute';
      } else if (signedIn && sub?.status === 'past_due') {
        checkoutBtn.disabled = true;
        checkoutBtn.textContent = 'Update payment method first';
      } else if (!signedIn && (premiumData?.account?.signedIn || premiumData?.retryRequired)) {
        checkoutBtn.disabled = busy;
        checkoutBtn.textContent = busy ? 'Connecting…' : 'Retry Premium';
      } else if (!signedIn) {
        checkoutBtn.disabled = busy || !selectedItems.length;
        checkoutBtn.textContent = selectedItems.length
          ? `Sign in to Subscribe (${fmtUsd(totalCents)}/mo)`
          : 'Select an add-on';
      } else {
        checkoutBtn.disabled = busy || matchesCurrent || (!selectedItems.length && !sub?.entitlements?.active);
        if (matchesCurrent) {
          checkoutBtn.textContent = 'This is your active plan';
        } else if (hasLiveStripeSub) {
          checkoutBtn.textContent = selectedItems.length
            ? `Update Plan (${fmtUsd(totalCents)}/mo · Prorated)`
            : 'Cancel at End of Period';
        } else {
          checkoutBtn.textContent = selectedItems.length
            ? `Subscribe with Stripe (${fmtUsd(totalCents)}/mo)`
            : 'Select an add-on';
        }
      }
    }

    const portalBtn = $('premium-portal-btn');
    if (portalBtn) {
      portalBtn.hidden = !sub?.hasStripeCustomer;
      portalBtn.disabled = busy || checkingCloudAccount || !signedIn || !sub?.hasStripeCustomer || !!billingWait;
    }
    const refresh = $('premium-refresh-btn');
    if (refresh) refresh.disabled = busy || checkingCloudAccount;
    showPendingBilling();
    if (alertBtn && (checkingCloudAccount || billingWait)) alertBtn.disabled = true;
    const autoSync = $('cloud-sync-auto-toggle');
    if (autoSync) autoSync.disabled = busy || checkingCloudAccount || !signedIn;
  }

  function renderCloudSync(res) {
    const used = Number(res?.usedBytes ?? premiumData?.subscription?.cloudSync?.usedBytes ?? 0);
    const quota = Number(res?.quotaBytes ?? premiumData?.subscription?.cloudSync?.quotaBytes ?? 0);
    const entitled = !checkingCloudAccount && premiumData?.signedIn && Boolean(res?.entitled ?? (quota > 0));

    const label = $('cloud-sync-quota-label');
    if (label) {
      label.textContent = checkingCloudAccount ? 'Checking your account…' : entitled
        ? `${fmtBytes(used)} of ${fmtBytes(quota)} used (${quota ? Math.min(100, Math.round((used / quota) * 100)) : 0}%)`
        : 'Cloud Sync is not in your plan yet. Add 15 GB ($2.50/mo) or 50 GB ($5.00/mo) on the Premium page.';
    }
    const meter = $('cloud-sync-meter-bar');
    if (meter) meter.value = entitled && quota > 0 ? Math.min(100, Math.round((used / quota) * 100)) : 0;

    const uploadBtn = $('cloud-sync-upload-btn');
    if (uploadBtn) {
      const srv = appState?.server;
      const running = ['starting', 'running', 'stopping'].includes(srv?.state);
      uploadBtn.disabled = busy || !entitled || !srv || running || Boolean(srv?.cloudBackupPending);
      uploadBtn.textContent = srv?.cloudBackupPending ? 'Backing up to cloud…' : running ? `Stop ${srv.name} to back up to cloud` : srv ? `Back up "${srv.name}" to cloud now` : 'Select a local server to back up';
    }

    const list = $('cloud-sync-list');
    if (!list) return;
    // State polls must not replace a keyboard user's focused Restore/Delete button.
    const rows = JSON.stringify([checkingCloudAccount, entitled, cloudSnapshots, deletingSnapshot, busy]);
    if (rows === renderedCloudRows) return;
    renderedCloudRows = rows;
    const focused = document.activeElement;
    const previousRow = focused?.closest?.('.cloud-row');
    const index = previousRow ? Array.from(list.children).indexOf(previousRow) : -1;
    const epoch = cloudAccountEpoch;
    list.replaceChildren();
    if (!cloudSnapshots.length) {
      const li = document.createElement('li');
      li.className = 'field-help';
      li.textContent = checkingCloudAccount ? 'Checking cloud backups…' : entitled ? 'No cloud backups uploaded yet.' : 'Add Cloud Sync to keep encrypted off-site backups of your worlds.';
      list.append(li);
      if (index >= 0 && cloudBackupsOpen()) $('cloud-backups-close')?.focus();
      return;
    }
    for (const snap of cloudSnapshots) {
      const li = document.createElement('li');
      li.className = 'cloud-row';
      li.dataset.backupId = snap.id;
      const left = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = `${snap.serverName} `;
      const pill = document.createElement('span');
      pill.className = snap.game === 'rust' ? 'rust-badge' : 'badge';
      pill.textContent = snap.game === 'rust' ? 'Rust' : 'Minecraft';
      const meta = document.createElement('div');
      meta.className = 'field-help';
      meta.textContent = `${fmtBytes(snap.sizeBytes)} · ${new Date(snap.createdAt).toLocaleString()}${snap.note ? ` · ${snap.note}` : ''} · Encrypted`;
      left.append(title, pill, meta);

      const right = document.createElement('div');
      right.className = 'rust-plugin-actions';
      const restoreBtn = document.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.dataset.action = 'restore';
      restoreBtn.className = 'button button-small button-primary';
      restoreBtn.textContent = 'Restore to Library';
      restoreBtn.disabled = busy;
      restoreBtn.addEventListener('click', () => runCloudAction(epoch, 'Restoring to the library…', async show => {
        const passphrase = $('cloud-sync-passphrase')?.value || undefined;
        const out = await api().call('cloudSyncRestore', { cloudSnapshotId: snap.id, ...(passphrase ? { passphrase } : {}) });
        if (epoch !== cloudAccountEpoch) return;
        if (!out?.restored) throw new Error('The restore could not be confirmed. Check Home before trying again.');
        show(out.detail || 'Restored world from Cloud Sync.', 'success');
        window.dispatchEvent(new CustomEvent('seedhost-request-refresh'));
      }));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.dataset.action = 'delete';
      delBtn.className = 'button button-small button-stop';
      const asked = deletingSnapshot === snap.id;
      delBtn.textContent = asked ? 'Delete for good?' : 'Delete';
      delBtn.disabled = busy;
      // Asking keeps focus on this button, so a held key or a double-click must not answer the question it just raised.
      delBtn.addEventListener('keydown', event => { if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault(); });
      delBtn.addEventListener('click', event => {
        if (asked && event.detail > 1) return;
        if (busy || epoch !== cloudAccountEpoch || !cloudBackupsOpen() || !delBtn.isConnected) return;
        if (!asked || deletingSnapshot !== snap.id) {
          deletingSnapshot = snap.id;
          renderCloudSync(cloudUsage);
          return;
        }
        void runCloudAction(epoch, 'Deleting cloud backup…', async show => {
          deletingSnapshot = null;
          await api().call('cloudSyncDelete', { cloudSnapshotId: snap.id });
          if (epoch !== cloudAccountEpoch) return;
          show('Deleted cloud backup.', 'info');
          await refreshCloudSync();
        });
      });
      right.append(restoreBtn, delBtn);
      li.append(left, right);
      list.append(li);
    }
    if (index >= 0 && cloudBackupsOpen()) {
      const same = Array.from(list.children).find(row => row.dataset.backupId === previousRow.dataset.backupId);
      const row = same || list.children[Math.min(index, list.children.length - 1)];
      const action = focused.dataset.action === 'delete' ? 'delete' : 'restore';
      const button = row?.querySelector(`button[data-action="${action}"]`);
      (button && !button.disabled ? button : $('cloud-backups-close'))?.focus();
    }
  }

  // ---- DeepSeek V4.1 Flash Personal Agentic Server Engineer Drawer ----

  function appendInlineFormatted(parent, text) {
    // Pure-DOM inline parser for **bold** and `code` (zero innerHTML).
    const regex = /(\*\*[^*]+\*\*|`[^`]+`)/g;
    let last = 0;
    let m;
    while ((m = regex.exec(text)) !== null) {
      if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
      const token = m[0];
      if (token.startsWith('**')) {
        const strong = document.createElement('strong');
        strong.textContent = token.slice(2, -2);
        parent.append(strong);
      } else {
        const code = document.createElement('code');
        code.textContent = token.slice(1, -1);
        parent.append(code);
      }
      last = regex.lastIndex;
    }
    if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
  }

  function renderRichMarkdown(text) {
    const wrap = document.createElement('div');
    wrap.className = 'agent-rich';
    const raw = String(text ?? '');
    const parts = raw.split(/```(?:[a-zA-Z0-9_-]*\n)?([\s\S]*?)```/g);
    for (let idx = 0; idx < parts.length; idx++) {
      const part = parts[idx];
      if (!part) continue;
      if (idx % 2 === 1) {
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = part.trimEnd();
        pre.append(code);
        wrap.append(pre);
        continue;
      }
      const lines = part.split(/\r?\n/);
      let listEl = null;
      let listKind = null;
      const flushList = () => { listEl = null; listKind = null; };
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) { flushList(); continue; }
        const bullet = /^[-*•]\s+(.*)$/.exec(trimmed);
        const numbered = /^\d+[.)]\s+(.*)$/.exec(trimmed);
        if (bullet) {
          if (listKind !== 'ul') {
            listEl = document.createElement('ul');
            listKind = 'ul';
            wrap.append(listEl);
          }
          const li = document.createElement('li');
          appendInlineFormatted(li, bullet[1]);
          listEl.append(li);
        } else if (numbered) {
          if (listKind !== 'ol') {
            listEl = document.createElement('ol');
            listKind = 'ol';
            wrap.append(listEl);
          }
          const li = document.createElement('li');
          appendInlineFormatted(li, numbered[1]);
          listEl.append(li);
        } else {
          flushList();
          const p = document.createElement('p');
          appendInlineFormatted(p, trimmed.replace(/^#{1,3}\s+/, ''));
          wrap.append(p);
        }
      }
    }
    return wrap;
  }

  function renderAgentContextBar() {
    const srv = appState?.server;
    const dot = $('agent-context-dot');
    const txt = $('agent-context-text');
    if (!txt) return;
    if (!srv) {
      if (dot) dot.className = 'agent-context-dot';
      txt.textContent = 'No server selected yet — create or pick a server to let AI inspect it.';
      return;
    }
    const isRust = srv.game === 'rust';
    const isRunning = srv.state === 'running';
    const crashed = Boolean(srv.lastCrash?.headline) || srv.state === 'failed';
    const kind = isRust
      ? (srv.rust?.config?.modFramework === 'oxide' ? 'Rust · Oxide' : 'Rust · Vanilla')
      : [srv.modTarget?.loader, srv.modTarget?.gameVersion].filter(Boolean).join(' ') || 'Minecraft';
    const stateLabel = isRunning ? 'Running' : srv.state === 'starting' ? 'Starting…' : crashed ? 'Needs attention' : 'Stopped';
    if (dot) {
      dot.className = `agent-context-dot${isRunning ? ' is-running' : crashed ? ' is-crashed' : ''}`;
    }
    txt.textContent = `Working on: ${srv.name} · ${kind} · ${stateLabel}`;
  }

  function renderAgentStarters() {
    const bar = $('agent-starters');
    if (!bar) return;
    const srv = appState?.server;
    const isRust = srv?.game === 'rust';
    const crashed = Boolean(srv?.lastCrash?.headline) || srv?.state === 'failed';

    const prompts = [];
    if (crashed) {
      prompts.push({
        label: 'Why did it crash?',
        prompt: 'My server crashed or failed to start. Read the latest logs and crash report, explain what broke in plain English, and propose a safe fix.',
        urgent: true,
      });
    }
    if (isRust) {
      prompts.push(
        { label: 'Diagnose Rust server', prompt: 'Check my Rust server status, config, and latest logs. Is anything broken or misconfigured?' },
        { label: 'Optimize Rust settings', prompt: 'Inspect my Rust server configuration and propose safe settings for smooth FPS and reliable auto-saves.' },
        { label: 'Check Oxide plugins', prompt: 'Inspect my installed Rust Oxide plugins and tell me if anything looks broken or misconfigured.' },
        { label: 'Save backup', prompt: 'Save a verified local backup snapshot of my Rust server right now.' },
      );
    } else {
      prompts.push(
        { label: 'Fix lag & tune RAM', prompt: 'My Minecraft server feels laggy. Inspect my settings, RAM allocation, and logs, then propose safe optimizations.' },
        { label: 'Recommend performance mods', prompt: 'Search Modrinth for top performance mods compatible with my server loader and version, and propose installing the best ones.' },
        { label: 'Check mod updates', prompt: 'Check my installed mods for conflicts and available Modrinth updates.' },
        { label: 'Save backup', prompt: 'Save a verified local backup snapshot of my world right now.' },
      );
    }

    bar.replaceChildren();
    for (const item of prompts.slice(0, 4)) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `button button-small agent-starter-btn${item.urgent ? ' is-urgent' : ''}`;
      b.textContent = item.label;
      b.disabled = busy;
      b.addEventListener('click', () => {
        void submitAgentPrompt(item.prompt);
      });
      bar.append(b);
    }
  }

  async function refreshAgentState() {
    if (!premiumData?.signedIn || checkingCloudAccount) return;
    const epoch = cloudAccountEpoch, read = ++agentRead;
    try {
      const next = await api().call('agentHelperState');
      if (epoch !== cloudAccountEpoch || read !== agentRead || !next) return;
      agentState = next;
      renderAgentDrawer();
    } catch { /* ignore */ }
  }

  function renderAgentDrawer() {
    renderAgentContextBar();
    renderAgentStarters();

    const entitled = agentEntitled();
    const paywall = $('agent-paywall-card');
    const body = $('agent-chat-body');
    if (paywall) paywall.hidden = entitled;
    if (body) body.hidden = !entitled;

    const blocked = busy || checkingCloudAccount;
    const autoCheck = $('agent-auto-approve-toggle');
    if (autoCheck) {
      autoCheck.checked = Boolean(agentState.autoApproveSafeFixes);
      autoCheck.disabled = blocked;
    }
    if ($('agent-reset-btn')) $('agent-reset-btn').disabled = blocked;

    const quota = agentState.quota || premiumData?.subscription?.aiUsage;
    const quotaEl = $('agent-quota-text');
    const quotaBar = $('agent-quota-bar');
    if (quotaEl && quota && quota.budgetMicroUsd > 0) {
      const pctNum = Number.isFinite(quota.budgetPercentUsed) ? quota.budgetPercentUsed : 0;
      quotaEl.textContent = `Monthly allowance: ${pctNum.toFixed(1)}% used (${quota.messagesUsed} turns)`;
      if (quotaBar) { quotaBar.hidden = false; quotaBar.value = Math.min(100, pctNum); }
    } else if (quotaEl) {
      quotaEl.textContent = entitled ? 'DeepSeek V4.1 Flash active' : 'Requires Agentic Server Engineer add-on';
      if (quotaBar) quotaBar.hidden = true;
    }

    const sendBtn = $('agent-send-btn');
    const promptInput = $('agent-prompt-input');
    if (sendBtn) sendBtn.disabled = blocked;
    if (promptInput) promptInput.disabled = blocked;

    // Bulk approve safe fixes bar when 2+ safe pending proposals exist
    const safePending = (agentState.pendingProposals || []).filter((p) => p.status === 'pending' && p.risk === 'safe');
    const bulkBar = $('agent-bulk-approve-bar');
    const bulkLbl = $('agent-bulk-label');
    const bulkBtn = $('agent-approve-all-safe-btn');
    if (bulkBar) bulkBar.hidden = safePending.length < 2;
    if (bulkLbl && safePending.length >= 2) bulkLbl.textContent = `${safePending.length} safe backed-up fixes ready to apply`;
    if (bulkBtn) bulkBtn.disabled = blocked;

    const list = $('agent-messages');
    if (!list) return;
    list.replaceChildren();

    const srvRunning = appState?.server?.state === 'running';
    const msgs = agentState.messages || [];
    if (!msgs.length && !agentPendingPrompt) {
      const welcome = document.createElement('div');
      welcome.className = 'agent-bubble is-assistant';
      welcome.append(renderRichMarkdown(
        'Hi! I’m your **SeedHost Agentic Server Engineer** powered by **DeepSeek V4.1 Flash**.\n\n'
        + 'Ask me in plain English to:\n'
        + '- **Fix crashes or errors** by reading your logs & crash reports\n'
        + '- **Stop lag & tune RAM** with safe backed-up config changes\n'
        + '- **Find & install Modrinth mods**, check updates, or whitelist/OP friends\n'
        + '- **Tune Rust & Oxide servers**, configs, and wipe schedules\n\n'
        + 'Pick a quick button below or type what you need!',
      ));
      list.append(welcome);
      return;
    }

    for (const msg of msgs) {
      const bubble = document.createElement('div');
      bubble.className = `agent-bubble ${msg.role === 'user' ? 'is-user' : 'is-assistant'}`;

      if (msg.toolTrace?.length) {
        const traceRow = document.createElement('div');
        traceRow.className = 'agent-trace-list';
        for (const t of msg.toolTrace) {
          const chip = document.createElement('span');
          chip.className = 'agent-trace-chip';
          chip.textContent = `${t.ok ? '✓' : '!'} ${t.summary}`;
          traceRow.append(chip);
        }
        bubble.append(traceRow);
      }

      if (msg.role === 'user') {
        const txt = document.createElement('div');
        txt.textContent = msg.content;
        bubble.append(txt);
      } else {
        bubble.append(renderRichMarkdown(msg.content));
      }

      if (msg.proposals?.length) {
        for (const prop of msg.proposals) {
          const card = document.createElement('div');
          card.className = `agent-proposal risk-${prop.risk}${prop.status === 'applied' ? ' is-applied' : ''}`;

          const head = document.createElement('div');
          head.className = 'agent-proposal-head';
          const title = document.createElement('strong');
          title.textContent = prop.serverName ? `${prop.serverName}: ${prop.title}` : prop.title;
          const badge = document.createElement('span');
          badge.className = `badge ${prop.risk === 'destructive' ? 'is-warn' : prop.status === 'applied' ? 'is-ok' : ''}`;
          const riskLabel = prop.risk === 'destructive' ? 'Confirmation needed' : prop.risk === 'safe' ? 'Safe fix' : 'Server action';
          badge.textContent = prop.status === 'pending' ? riskLabel : prop.status.toUpperCase();
          head.append(title, badge);

          const reason = document.createElement('div');
          reason.className = 'field-help';
          reason.textContent = prop.reason;

          const diff = document.createElement('pre');
          diff.className = 'agent-diff';
          for (const rawLine of String(prop.diffPreview ?? '').split(/\r?\n/)) {
            const lineEl = document.createElement('span');
            lineEl.className = `agent-diff-line${rawLine.startsWith('+') ? ' is-add' : rawLine.startsWith('-') ? ' is-del' : rawLine.startsWith('>') ? ' is-cmd' : ''}`;
            lineEl.textContent = rawLine;
            diff.append(lineEl);
          }

          card.append(head, reason, diff);

          if (prop.status === 'pending') {
            const needsStopRestart = Boolean(prop.requiresStoppedServer && srvRunning);
            const actions = document.createElement('div');
            actions.className = 'agent-proposal-actions';
            const approveBtn = document.createElement('button');
            approveBtn.type = 'button';
            approveBtn.className = `button button-small ${prop.risk === 'destructive' ? 'button-stop' : 'button-primary'}`;
            approveBtn.textContent = prop.risk === 'destructive'
              ? 'Confirm & Apply (with backup)'
              : needsStopRestart
                ? 'Stop, Apply & Restart'
                : 'Approve & Apply';
            approveBtn.disabled = blocked;
            approveBtn.addEventListener('click', () => runPremiumAction(async current => {
              const out = await api().call('agentHelperApprove', {
                proposalId: prop.id,
                ...(needsStopRestart ? { stopAndRestartIfRunning: true } : {}),
              });
              if (!current()) return;
              toast(out?.resultMessage || 'Fix applied!', out?.status === 'applied' ? 'success' : 'error');
              await refreshAgentState();
              window.dispatchEvent(new CustomEvent('seedhost-request-refresh'));
            }));

            const rejectBtn = document.createElement('button');
            rejectBtn.type = 'button';
            rejectBtn.className = 'button button-small';
            rejectBtn.textContent = 'Dismiss';
            rejectBtn.disabled = blocked;
            rejectBtn.addEventListener('click', () => runPremiumAction(async current => {
              await api().call('agentHelperReject', { proposalId: prop.id });
              if (current()) await refreshAgentState();
            }));
            actions.append(approveBtn, rejectBtn);
            card.append(actions);
          } else if (prop.resultMessage) {
            const resLine = document.createElement('div');
            resLine.className = 'field-help';
            resLine.textContent = `${prop.status === 'applied' ? '✓ ' : ''}${prop.resultMessage}`;
            card.append(resLine);
          }

          bubble.append(card);
        }
      }
      list.append(bubble);
    }

    if (agentPendingPrompt) {
      const optUser = document.createElement('div');
      optUser.className = 'agent-bubble is-user';
      optUser.textContent = agentPendingPrompt;
      const thinking = document.createElement('div');
      thinking.className = 'agent-bubble is-assistant is-thinking';
      const spin = document.createElement('span');
      spin.className = 'loading-spinner';
      spin.setAttribute('aria-hidden', 'true');
      const lbl = document.createElement('span');
      lbl.textContent = 'Inspecting your server with DeepSeek V4.1 Flash…';
      thinking.append(spin, lbl);
      list.append(optUser, thinking);
    }

    list.scrollTop = list.scrollHeight;
  }

  async function submitAgentPrompt(promptText) {
    const prompt = String(promptText ?? '').trim();
    if (!prompt || busy || checkingCloudAccount) return;
    agentPendingPrompt = prompt;
    await runPremiumAction(async current => {
      try {
        await api().call('agentHelperSend', { prompt });
      } finally {
        if (current()) agentPendingPrompt = null;
      }
      if (!current()) return;
      await refreshAgentState();
      if (current()) await refreshPremium();
    });
  }

  async function openAgentDrawer(prefillAndSend = null) {
    const world = agentWorldEpoch, account = cloudAccountEpoch;
    if (!appState && typeof api()?.call === 'function') {
      const initial = await api().call('getState').catch(() => null);
      if (!appState) appState = initial;
    }
    await refreshPremium();
    await refreshAgentState();
    if (prefillAndSend && (world !== agentWorldEpoch || account !== cloudAccountEpoch || checkingCloudAccount)) {
      toast('The account or world changed. Ask again on the intended world.', 'error');
      return;
    }
    const entitled = agentEntitled();
    const dlg = $('agent-helper-drawer');
    if (entitled) window.seedNav?.select?.('engineer');
    else if (dlg && !dlg.open) dlg.showModal();
    if (prefillAndSend && entitled) {
      void submitAgentPrompt(prefillAndSend);
    } else {
      $('agent-prompt-input')?.focus();
    }
  }

  async function runPremiumAction(fn) {
    if (busy || checkingCloudAccount) return;
    const generation = premiumGeneration;
    const current = () => generation === premiumGeneration;
    busy = true;
    renderModularBuilder();
    renderAgentDrawer();
    try {
      await fn(current);
    } catch (err) {
      if (current()) toast(errorText(err), 'error');
    } finally {
      // An older account's completion cannot unlock controls during the next user's operation.
      if (current()) {
        busy = false;
        renderModularBuilder();
        renderAgentDrawer();
        if (premiumData) renderCloudSync(cloudUsage);
      }
    }
  }

  function openBillingPortal() {
    if (billingWait || checkingCloudAccount || !premiumData?.signedIn) return;
    const epoch = cloudAccountEpoch;
    void runPremiumAction(async () => {
      const res = await api().call('premiumPortal');
      if (epoch !== cloudAccountEpoch) return;
      if (res?.detail) return toast(res.detail, 'info');
      if (!res?.portalUrl?.startsWith('https://')) throw new Error('Could not open the billing portal. Try again.');
      toast('Opened Stripe Billing Portal in your browser.', 'info');
      startStripeSyncPoll('portal');
    });
  }

  function wireEvents() {
    $('premium-open-engineer')?.addEventListener('click', () => {
      if (!checkingCloudAccount && agentEntitled()) void openAgentDrawer();
    });
    $('premium-manage-cloud')?.addEventListener('click', openCloudBackups);
    $('premium-revert-btn')?.addEventListener('click', () => {
      if (!premiumData?.subscription?.selection || planLocked()) return;
      draftSelection = { ...premiumData.subscription.selection };
      renderModularBuilder();
      $('modular-agent-tiers')?.querySelector?.('[aria-checked=true]')?.focus();
    });
    $('premium-cloud-backups-btn')?.addEventListener('click', openCloudBackups);
    $('cloud-backups-dialog')?.addEventListener('close', () => { deletingSnapshot = null; });
    $('cloud-backups-close')?.addEventListener('click', () => $('cloud-backups-dialog')?.close());

    $('premium-account-toggle-btn')?.addEventListener('click', () => {
      if (premiumData?.signedIn) setAccountDrawerOpen(!accountDrawerOpen);
      else openSeedHostSignIn();
    });
    // Signing in, creating an account or signing out anywhere in the app links or unlinks Premium.
    window.addEventListener('seedhost-account-changed', () => {
      forgetCloudAccount();
      renderPremium();
      renderAgentDrawer();
      void refreshPremium();
    });
    // Logout uses a dedicated signal so it doesn't reopen the account dialog. Don't wait for the network.
    window.addEventListener('seedhost-premium-account', () => {
      forgetPremiumAccount();
      renderPremium();
      void refreshPremium();
    });
    $('premium-account-close-btn')?.addEventListener('click', () => setAccountDrawerOpen(false, true));
    window.addEventListener('keydown', ev => {
      if (!accountDrawerOpen || ev.key !== 'Escape') return;
      ev.preventDefault();
      setAccountDrawerOpen(false, true);
    });
    const dismiss = ev => {
      if (accountDrawerOpen && !ev.target?.closest?.('#premium-account-panel, #premium-account-toggle-btn')) setAccountDrawerOpen(false);
    };
    document.addEventListener?.('pointerdown', dismiss);
    document.addEventListener?.('focusin', dismiss);
    $('premium-recheck-btn')?.addEventListener('click', () => void checkPendingStripeSync(true));
    $('premium-stop-checking')?.addEventListener('click', () => {
      stopStripeSyncPoll();
      renderModularBuilder();
      $('premium-account-toggle-btn')?.focus();
    });

    for (const pill of document.querySelectorAll('.premium-preset-pill')) {
      pill.addEventListener('click', () => {
        if (planLocked() || pill.disabled) return;
        draftSelection = {
          agent: pill.dataset.presetAgent || 'none',
          cloudSync: pill.dataset.presetSync || 'none',
        };
        renderModularBuilder();
      });
    }

    $('premium-checkout-btn')?.addEventListener('click', ev => {
      if (ev.currentTarget.disabled || checkingCloudAccount || (premiumData?.signedIn && planLocked())) return;
      if (!premiumData?.signedIn) {
        openSeedHostSignIn();
        return;
      }
      void runPremiumAction(async () => {
        const epoch = cloudAccountEpoch;
        const res = await api().call('premiumCheckout', { selection: draftSelection });
        if (epoch !== cloudAccountEpoch) return;
        if (res?.mode === 'instant') {
          toast('Your SeedHost Premium plan is active!', 'success');
          await refreshPremium();
        } else if (res?.mode === 'updated') {
          toast(
            res.canceledAtPeriodEnd
              ? 'Subscription will cancel at the end of your current billing period. You keep full access until then.'
              : 'Updated your Stripe subscription in-place with proration!',
            'success',
          );
          await refreshPremium();
        } else {
          if (res?.mode !== 'stripe' || !res.checkoutUrl?.startsWith('https://')) throw new Error('Could not open checkout. Try again.');
          toast('Opened Stripe Checkout in your browser — SeedHost will unlock automatically once payment finishes.', 'info');
          startStripeSyncPoll('checkout', res.sessionId || null);
        }
      });
    });

    $('premium-billing-alert-btn')?.addEventListener('click', ev => {
      const sub = premiumData?.subscription;
      if (ev.currentTarget.disabled || ev.currentTarget.hidden || checkingCloudAccount || !premiumData?.signedIn || billingWait || sub?.paused === 'dispute') return;
      if (sub?.status === 'past_due') return openBillingPortal();
      if (!sub?.cancelAtPeriodEnd || !sub.entitlements?.active || ev.currentTarget.dataset.action !== 'resume') return;
      const epoch = cloudAccountEpoch;
      void runPremiumAction(async () => {
        await api().call('premiumResume');
        if (epoch !== cloudAccountEpoch) return;
        toast('Resumed your SeedHost Premium subscription!', 'success');
        await refreshPremium();
      });
    });

    $('premium-portal-btn')?.addEventListener('click', openBillingPortal);

    $('premium-refresh-btn')?.addEventListener('click', () => void runPremiumAction(async current => {
      await refreshPremium();
      if (current() && premiumData?.signedIn) toast('Your plan is up to date.', 'success');
    }));

    $('cloud-sync-auto-toggle')?.addEventListener('change', (ev) => void runPremiumAction(async current => {
      const enabled = Boolean(ev.target.checked);
      await api().call('premiumSetAutoSync', { enabled });
      if (!current()) return;
      toast(`Auto-sync on server stop ${enabled ? 'enabled' : 'disabled'}.`, 'success');
      await refreshPremium();
    }));

    $('cloud-sync-note')?.addEventListener('input', () => { ++cloudLabelRevision; });
  $('cloud-sync-upload-btn')?.addEventListener('click', () => {
      const srv = appState?.server;
      if (!srv || checkingCloudAccount || !premiumData?.signedIn) return;
      const epoch = cloudAccountEpoch;
      const username = premiumData.account?.username ?? premiumData.subscription?.username;
      const labelRevision = cloudLabelRevision;
    const note = $('cloud-sync-note')?.value?.trim() || undefined;
      const passphrase = $('cloud-sync-passphrase')?.value || undefined;
      void runCloudAction(epoch, 'Backing up to cloud…', async show => {
        if (await window.seedDashboard?.flushProperties?.() === false) throw new Error('Check the selected world and its settings before backing up.');
        if (epoch !== cloudAccountEpoch || appState?.server?.id !== srv.id) throw new Error('The account or world changed. Start the backup again.');
        const res = await api().call('cloudSyncUpload', { serverId: srv.id, ...(username ? { username } : {}), ...(note ? { note } : {}), ...(passphrase ? { passphrase } : {}) });
        if (epoch !== cloudAccountEpoch) return;
        show(`Uploaded encrypted backup of ${srv.name} (${fmtBytes(res.snapshot.sizeBytes)}).`, 'success');
        if (appState?.server?.id !== srv.id) return;
        if (labelRevision === cloudLabelRevision && $('cloud-sync-note')) $('cloud-sync-note').value = '';
        await refreshCloudSync();
      });
    });

    $('error-ask-ai')?.addEventListener('click', () => {
      const errText = $('error-text')?.textContent?.trim() || '';
      const prompt = errText
        ? `SeedHost just showed this error: "${errText}". Please inspect my server status and logs, explain what went wrong, and propose a safe fix.`
        : 'SeedHost just showed an error. Please inspect my server status and logs and help me fix it.';
      void openAgentDrawer(prompt);
    });
    $('agent-drawer-close')?.addEventListener('click', () => $('agent-helper-drawer')?.close());
    $('agent-paywall-upgrade-btn')?.addEventListener('click', () => {
      $('agent-helper-drawer')?.close();
      draftSelection.agent = 'agent_starter';
      window.seedNav?.select?.('premium');
      renderModularBuilder();
    });

    $('agent-auto-approve-toggle')?.addEventListener('change', (ev) => void runPremiumAction(async current => {
      await api().call('agentHelperSetAutoApprove', { enabled: Boolean(ev.target.checked) });
      if (current()) await refreshAgentState();
    }));

    $('agent-reset-btn')?.addEventListener('click', () => void runPremiumAction(async current => {
      await api().call('agentHelperReset');
      if (current()) await refreshAgentState();
    }));

    $('agent-approve-all-safe-btn')?.addEventListener('click', () => void runPremiumAction(async current => {
      const epoch = cloudAccountEpoch;
      const pending = (agentState.pendingProposals || []).filter((p) => p.status === 'pending' && p.risk === 'safe');
      const srvRunning = appState?.server?.state === 'running';
      let applied = 0;
      for (const prop of pending) {
        const res = await api().call('agentHelperApprove', {
          proposalId: prop.id,
          ...(prop.requiresStoppedServer && srvRunning ? { stopAndRestartIfRunning: true } : {}),
        });
        if (!current() || epoch !== cloudAccountEpoch) return;
        if (res?.status === 'applied') applied++;
      }
      toast(`Applied ${applied} safe fix(es) with automatic backups!`, applied ? 'success' : 'info');
      await refreshAgentState();
      window.dispatchEvent(new CustomEvent('seedhost-request-refresh'));
    }));

    $('agent-prompt-input')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        $('agent-composer-form')?.requestSubmit();
      }
    });

    $('agent-composer-form')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const input = $('agent-prompt-input');
      const prompt = input?.value?.trim();
      if (!prompt || busy || checkingCloudAccount) return;
      if (input) input.value = '';
      void submitAgentPrompt(prompt);
    });
  }

  window.seedPremium = Object.freeze({
    refresh: () => void refreshPremium(),
    openAgent: (prompt) => void openAgentDrawer(prompt || null),
    openTab: (tab) => { window.seedNav?.select?.('premium'); if (tab === 'sync') openCloudBackups(); },
  });

  window.addEventListener('seedhost-state-read', (ev) => {
    const old = appState?.server, next = ev.detail?.server;
    if (old?.id !== next?.id) clearCloudDraft();
    if (old?.id !== next?.id || old?.snapshotId !== next?.snapshotId || old?.serverDir !== next?.serverDir) ++agentWorldEpoch;
    appState = ev.detail || null;
    if (premiumData) { renderPremium(); renderCloudSync(cloudUsage); }
    renderAgentContextBar();
    renderAgentStarters();
  });

  window.addEventListener('seedhost-page-changed', () => {
    if (window.seedNav?.current?.() === 'premium') void refreshPremium();
    if (window.seedNav?.current?.() === 'engineer') void refreshAgentState();
  });

  window.addEventListener('focus', () => {
    if (billingWait?.timer) void checkPendingStripeSync();
  });

  if (api()?.onEvent) {
    api().onEvent((ev) => {
      if (ev?.type === 'cloud-sync-updated') void refreshCloudSync();
      if (ev?.type === 'premium-return') {
        // Only the matching browser session can end a pending checkout. A return is never proof of payment.
        if (checkingCloudAccount || !premiumData?.signedIn || (billingWait && ev.sessionId && ev.sessionId !== billingWait.sessionId)) return;
        if (ev.status === 'canceled' && (!ev.sessionId || ev.sessionId !== billingWait?.sessionId)) return;
        if (ev.sessionId && !billingWait && premiumGeneration > 0) return;
        window.seedNav?.select?.('premium');
        if (ev.status === 'canceled') {
          stopStripeSyncPoll();
          renderModularBuilder();
          toast('Stripe Checkout closed.', 'info');
        } else {
          if (ev.sessionId && !billingWait) startStripeSyncPoll('checkout', ev.sessionId);
          if (billingWait) void checkPendingStripeSync(true);
          else void refreshPremium();
        }
      }
    });
  }

  // The page is one screen: normal layout if it fits, else the compact one. It scrolls only if even that can't fit.
  function fitPremium() {
    const panel = $('premium-panel'); if (!panel?.clientHeight) return;
    const fits = () => panel.scrollHeight <= panel.clientHeight + 1;
    panel.classList.remove('is-compact');
    if (!fits()) panel.classList.add('is-compact');
    panel.classList.toggle('is-fitted', fits());
  }
  if (typeof ResizeObserver === 'function' && $('premium-panel')) {
    let queued = 0;
    const observer = new ResizeObserver(() => { cancelAnimationFrame(queued); queued = requestAnimationFrame(fitPremium); });
    observer.observe($('premium-panel')); observer.observe($('premium-panel').querySelector('.page-inner'));
  }

  wireEvents();
  void refreshPremium();
})();
