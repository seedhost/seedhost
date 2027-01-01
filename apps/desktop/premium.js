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
  let agentActivity = null, agentScopeEpoch = 0;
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

  const requestToken = () => window.crypto?.randomUUID?.().replaceAll('-', '');
  const cloudBackupsOpen = () => Boolean($('cloud-backups-dialog')?.open);
  let cloudRequest = 0, cloudAccountEpoch = 0, cloudWorldEpoch = 0, checkingCloudAccount = false;
  let renderedCloudRows = '', renderedWorlds = '', retentionContext = '';
  let cloudActionFeedback = '', cloudListError = '', cloudFeedbackKind = 'info';
  let cloudFilter = null, restoreChoice = null, cloudLoading = false;
  let cloudTransfer = null, transferRevision = 0;
  const cloudStages = {
    preparing: 'Preparing', packing: 'Packing files', 'checking-archive': 'Checking archive', encrypting: 'Encrypting',
    'checking-encryption': 'Checking encryption', uploading: 'Uploading', confirming: 'Confirming backup',
    downloading: 'Downloading', 'checking-download': 'Checking download', decrypting: 'Decrypting',
    unpacking: 'Unpacking files', verifying: 'Verifying files', restoring: 'Restoring to library',
  };
  function showCloudFeedback() {
    const fb = $('cloud-sync-feedback');
    if (fb) {
      fb.dataset.kind = cloudListError ? 'error' : cloudFeedbackKind;
      put('cloud-sync-feedback', [cloudActionFeedback, cloudListError].filter(Boolean).join(' '));
    }
    const retry = $('cloud-sync-retry');
    if (retry) retry.hidden = !cloudListError;
  }
  function setCloudFeedback(message, kind = 'info') {
    cloudFeedbackKind = kind;
    cloudActionFeedback = message;
    showCloudFeedback();
  }
  function paintCloudTransfer() {
    const region = $('cloud-transfer'), task = cloudTransfer;
    if (!region) return;
    region.hidden = !task;
    if (!task) return;
    const { event, cancelling } = task;
    const stage = cloudStages[event.stage] ?? 'Preparing';
    const job = event.direction === 'automatic' ? 'Automatic backup' : event.direction === 'restore' ? 'Restore' : 'Backup';
    put('cloud-transfer-phase', `${job} · ${cancelling ? 'Cancelling…' : stage}`);
    const bar = $('cloud-transfer-bar');
    if (event.totalBytes > 0 && Number.isFinite(event.percent)) {
      bar.value = event.percent;
      put('cloud-transfer-units', `${event.percent}% · ${fmtBytes(event.doneBytes)} of ${fmtBytes(event.totalBytes)}`);
    } else {
      bar.removeAttribute('value');
      put('cloud-transfer-units', event.doneBytes ? fmtBytes(event.doneBytes) : '');
    }
    $('cloud-transfer-cancel').disabled = cancelling || !event.cancellable;
    put('cloud-transfer-cancel', event.cancellable ? 'Cancel' : 'Finishing…');
  }
  // An event by itself cannot grant authority to cancel a different transfer. After a reload or
  // an automatic stop, adopt a handle only from this account's current inventory response.
  function onTransfer(event) {
    if (checkingCloudAccount || !premiumData?.signedIn || !event.transferId) return;
    if (!cloudTransfer) {
      if (event.direction === 'automatic' && event.stage === 'preparing' && !event.finished && cloudBackupsOpen()) void refreshCloudSync();
      return;
    }
    if (event.transferId !== cloudTransfer.event.transferId || event.direction !== cloudTransfer.event.direction) return;
    ++transferRevision;
    if (event.finished) {
      if (event.direction === 'automatic' && (event.cancelled || cloudTransfer.cancelConfirmed)) {
        setCloudFeedback('Automatic backup cancelled. Your local copy is safe.');
      }
      cloudTransfer = null;
      renderCloudSync(cloudUsage);
    } else {
      cloudTransfer.event = event;
      paintCloudTransfer();
    }
  }
  async function withTransfer(direction, method, input) {
    const transferId = requestToken();
    if (!transferId) throw new Error('Could not start a safe transfer. Reopen SeedHost and try again.');
    ++transferRevision;
    cloudTransfer = { event: { transferId, direction, stage: 'preparing', cancellable: true } };
    paintCloudTransfer();
    try { return await api().call(method, { ...input, transferId }); }
    finally {
      if (cloudTransfer?.event.transferId === transferId) {
        ++transferRevision;
        cloudTransfer = null;
        paintCloudTransfer();
      }
    }
  }
  async function cancelCloudTransfer() {
    const task = cloudTransfer;
    if (!task || task.cancelling || !task.event.cancellable || checkingCloudAccount || !premiumData?.signedIn) return;
    task.cancelling = true;
    paintCloudTransfer();
    try {
      const result = await api().call('cloudSyncCancel', { transferId: task.event.transferId });
      if (task !== cloudTransfer) return;
      if (result?.cancelled) { task.cancelConfirmed = true; return; }
      task.cancelling = false;
      task.event.cancellable = false;
      setCloudFeedback('The final step has started. Check the result before retrying.');
    } catch (error) {
      if (task !== cloudTransfer) return;
      task.cancelling = false;
      setCloudFeedback(errorText(error), 'error');
    }
    paintCloudTransfer();
  }

  // Keep the outcome inside a modal; only use a toast if the user closed it during the operation.
  function runCloudAction(epoch, progress, action, { preference = false } = {}) {
    return runPremiumAction(async current => {
      if (epoch !== cloudAccountEpoch || (!preference && !cloudBackupsOpen())) return;
      const show = (msg, kind) => {
        if (!current() || epoch !== cloudAccountEpoch) return;
        setCloudFeedback(msg, kind);
        if (!cloudBackupsOpen()) toast(msg, kind);
      };
      setCloudFeedback(progress);
      renderCloudSync(cloudUsage);
      try { await action(show); }
      catch (error) { show(errorText(error), 'error'); }
    });
  }
  let cloudLabelRevision = 0;
  function clearKeys(resetMode = false) {
    for (const id of ['cloud-sync-passphrase', 'cloud-sync-confirm', 'cloud-restore-key']) if ($(id)) $(id).value = '';
    if (resetMode && $('cloud-key-mode')) $('cloud-key-mode').value = 'device';
  }
  function clearCloudDraft() {
    ++cloudLabelRevision;
    ++cloudWorldEpoch;
    deletingSnapshot = restoreChoice = null;
    retentionContext = '';
    clearKeys(true);
    if ($('cloud-sync-note')) $('cloud-sync-note').value = '';
  }
  function forgetCloudAccount() {
    ++cloudRequest;
    ++cloudAccountEpoch;
    ++transferRevision;
    checkingCloudAccount = true;
    cloudLoading = false;
    cloudTransfer = cloudFilter = null;
    cloudSnapshots = []; cloudUsage = null;
    cloudActionFeedback = cloudListError = '';
    if ($('cloud-sync-search')) $('cloud-sync-search').value = '';
    if ($('cloud-sync-game')) $('cloud-sync-game').value = 'all';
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
    clearAgentView();
    engineerOwned = false;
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
    else { renderAgentQuota(); renderAgentStarters(); }
    renderCloudSync(cloudUsage);
    if (premiumData.signedIn && cloudBackupsOpen()) await refreshCloudSync();
  }

  const sameBackup = (a, b) => a.id === b.id && JSON.stringify(a) === JSON.stringify(b);
  async function refreshCloudSync(older = false) {
    if (checkingCloudAccount || !premiumData?.signedIn) return;
    const cursor = older ? cloudUsage?.nextCursor : null;
    if (older && (!cursor || cloudLoading)) return;
    const request = ++cloudRequest, revision = transferRevision;
    cloudLoading = true;
    renderCloudSync(cloudUsage);
    try {
      const res = await api().call('cloudSyncList', {
        ...(cloudFilter ? { serverId: cloudFilter.serverId } : {}), ...(cursor ? { cursor } : {}),
      });
      if (request !== cloudRequest) return;
      const owner = billingOwner(premiumData);
      if (!Array.isArray(res?.snapshots) || res.snapshots.some(row => row.username && row.username !== owner) ||
          (res.groupStorage !== undefined && (!owner || res.groupStorage?.owner !== owner || !Array.isArray(res.groupStorage?.entries)))) {
        forgetCloudAccount();
        cloudListError = 'Could not confirm the backup list for this account. Reload backups to try again.';
        showCloudFeedback(); renderCloudSync(null);
        return;
      }
      if (cursor && res.nextCursor === cursor) throw new Error('The backup list changed. Reload it to see older backups.');
      const next = cursor ? [...new Map([...cloudSnapshots, ...res.snapshots].map(row => [row.id, row])).values()] : res.snapshots;
      if (deletingSnapshot && JSON.stringify(next) !== JSON.stringify(cloudSnapshots)) deletingSnapshot = null;
      if (restoreChoice && !next.some(s => sameBackup(s, restoreChoice))) {
        clearRestore();
        setCloudFeedback('The backup list changed. Select the copy again.');
      }
      if (revision === transferRevision) {
        if (res.progress && !res.progress.finished && !cloudTransfer) cloudTransfer = { event: res.progress };
        else if (!res.progress && cloudTransfer?.event.direction === 'automatic') cloudTransfer = null;
      }
      cloudSnapshots = next;
      cloudUsage = res;
      cloudListError = '';
      if (premiumData.subscription && Number.isFinite(res.usedBytes)) {
        const { snapshots, worlds, groupStorage, retention, progress, nextCursor, ...totals } = res;
        if (groupStorage) totals.groupCount = groupStorage.entries.length;
        totals.pendingSoloBytes ??= 0;
        premiumData.subscription.cloudSync = { ...premiumData.subscription.cloudSync, ...totals };
        renderPremium();
      }
    } catch (err) {
      if (request !== cloudRequest) return;
      deletingSnapshot = null;
      cloudListError = errorText(err);
    } finally {
      if (request === cloudRequest) {
        cloudLoading = false;
        showCloudFeedback();
        renderCloudSync(cloudUsage);
      }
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
      || sub?.cloudSync?.snapshotCount > 0 || sub?.cloudSync?.groupBytes > 0 || sub?.cloudSync?.groupCount > 0
      || sub?.cloudSync?.pendingSoloBytes > 0));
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
  }

  const gameLabel = game => game === 'rust' ? 'Rust' : 'Minecraft';
  const cloudIdentity = row => `${row?.serverId}:${row?.game}`;
  const backupInfo = snap => `${gameLabel(snap.game)} · ${fmtBytes(snap.sizeBytes)} · ${new Date(snap.createdAt).toLocaleString()}`;
  function cloudCapacity(res) {
    const usage = res ?? premiumData?.subscription?.cloudSync ?? {};
    const quota = Number(usage.quotaBytes) || 0, used = Number(usage.usedBytes) || 0;
    const reserved = Number(usage.reservedBytes) || 0;
    const available = Math.max(0, usage.availableBytes ?? (quota - used - reserved));
    const signed = !checkingCloudAccount && premiumData?.signedIn;
    // Neither an older inventory nor an older plan may overrule a known pause.
    const plan = premiumData?.subscription;
    const entitled = signed && plan?.paused !== 'dispute' && plan?.status !== 'past_due'
      && plan?.entitlements?.active !== false && plan?.entitlements?.cloudSyncTier !== 'none' && (res?.entitled ?? (quota > 0));
    const full = entitled && quota > 0 && available === 0;
    const pct = bytes => Math.max(0, Math.min(100, bytes * 100 / (quota || 1)));
    put('cloud-sync-quota-label', checkingCloudAccount ? 'Checking your account…' : !signed ? 'Sign in to access your backups.'
      : entitled && quota ? `${fmtBytes(used)} of ${fmtBytes(quota)} used · ${fmtBytes(available)} available`
      : `${fmtBytes(used)} stored`);
    const meter = $('cloud-sync-meter-bar'), split = $('cloud-storage-split');
    const known = signed && Number.isFinite(usage.soloBytes) && Number.isFinite(usage.groupBytes);
    if (meter) {
      meter.hidden = Boolean(known || !entitled || !quota);
      meter.value = pct(used + reserved);
    }
    if (split) {
      split.hidden = !known;
      for (const [kind, bytes] of [['solo', usage.soloBytes], ['group', usage.groupBytes], ['reserved', reserved]]) {
        put(`cloud-${kind}-size`, known ? fmtBytes(bytes) : '');
        $(`cloud-${kind}-bar`).style.width = known ? `${pct(bytes)}%` : '0';
      }
      split.querySelector('.premium-track').hidden = !quota;
      $('cloud-reserved').hidden = !reserved;
    }
    const help = $('cloud-capacity-help');
    if (help) {
      help.hidden = !full;
      put('cloud-capacity-help', full ? 'No upload space left. Delete an older backup or choose a larger plan. Automatic cleanup needs room for a new copy first.' : '');
    }
    const pending = $('cloud-solo-pending');
    if (pending) {
      pending.hidden = !signed || !usage.pendingSoloBytes;
      put('cloud-solo-pending', pending.hidden ? '' : `${fmtBytes(usage.pendingSoloBytes)} of solo storage is awaiting verification or cleanup. It still counts toward the limit.`);
    }
    const lapse = $('cloud-lapse');
    if (lapse) {
      lapse.hidden = !signed || !!entitled;
      const fields = $('cloud-upload-fields');
      if (fields) {
        fields.hidden = !lapse.hidden;
        put('cloud-upload-title', fields.hidden ? 'Automatic backups' : 'New backup');
        // Restores still work after a lapse. Discard only the two upload secrets.
        if (fields.hidden) for (const id of ['cloud-sync-passphrase', 'cloud-sync-confirm']) $(id).value = '';
      }
      const homes = usage.groupStorage?.entries;
      const live = homes ? homes.some(row => row.state === 'serving') : usage.groupBytes > 0;
      const groupHelp = live ? ' In Sharing → Group, choose Move back to my PC. The storage grace period starts only after the move is confirmed.' : '';
      put('cloud-lapse-detail', !signed || entitled ? '' : 'You can still restore or delete existing backups. New uploads are paused.' + groupHelp);
    }
    return { entitled, full };
  }

  function appendGroupStorage(host, entry, currentGroup, epoch, entitled) {
    const { state, address, label, revisions, bytes, reservedBytes } = entry;
    const row = part('li', 'cloud-home-row');
    row.dataset.state = state;
    const name = part('div', 'cloud-world-name');
    const live = state === 'serving', retired = state === 'released';
    name.append(part('strong', '', live ? address : label));
    const info = [];
    if (retired) {
      info.push('Returned to a PC');
      info.push(entry.purgeAfter <= Date.now() ? 'Cleanup pending' : `Cleanup after ${new Date(entry.purgeAfter).toLocaleString()}`);
      if (bytes !== 0) info.push('Counts until removal is confirmed');
    } else if (state === 'unavailable') info.push('Unavailable', 'Keep your local files and contact support');
    else if (state === 'moving') info.push('Moving to Cloud');
    else {
      if (Number.isSafeInteger(revisions)) info.push(`${revisions} ${revisions === 1 ? 'revision' : 'revisions'}`);
      if (entry.pendingUpload) info.push(entitled ? 'Saving' : 'Sync paused');
    }
    if (reservedBytes) info.push(`${fmtBytes(reservedBytes)} pending`);
    if (live && entry.group !== currentGroup) info.push('Select this world, then open Sharing → Group');
    if (info.length) name.append(part('span', 'field-help', info.join(' · ')));
    row.append(name);
    const controls = part('div', 'cloud-home-actions');
    controls.append(part('strong', '', bytes === null ? (state === 'moving' ? 'Size pending' : 'Size unknown') : fmtBytes(bytes)));
    if (live && entry.group === currentGroup) {
      const open = part('button', 'button button-small', 'Open Sharing');
      open.type = 'button';
      open.addEventListener('click', () => {
        if (epoch !== cloudAccountEpoch || !open.isConnected || !cloudBackupsOpen() ||
            entry.group !== appState?.server?.group?.fingerprint) return;
        $('cloud-backups-dialog').close();
        window.seedNav.select('peers');
        $('peers-tab')?.focus();
      });
      controls.append(open);
    }
    row.append(controls); host.append(row);
  }

  function showCloudWorlds(res, entitled) {
    const host = $('cloud-worlds');
    if (!host) return;
    const worlds = res?.worlds ?? [], groups = res?.groupStorage?.entries ?? [];
    const groupList = $('cloud-group-worlds'), current = appState?.server?.group?.fingerprint;
    const expired = groups.map(row => row.purgeAfter <= Date.now());
    const key = JSON.stringify([cloudAccountEpoch, current, entitled, worlds, groups, expired]);
    if (key === renderedWorlds) return;
    renderedWorlds = key;
    const details = $('cloud-breakdown');
    if (!worlds.length && !groups.length) details.open = false;
    details.hidden = !worlds.length && !groups.length;
    details.classList.toggle('cloud-split-worlds', !!(worlds.length && groups.length));
    $('cloud-worlds-title').hidden = !worlds.length || !groups.length;
    $('cloud-group-worlds-title').hidden = !groups.length;
    host.hidden = !worlds.length;
    groupList.hidden = !groups.length;
    host.replaceChildren(); groupList.replaceChildren();
    const epoch = cloudAccountEpoch;
    for (const entry of [...groups].sort((a, b) => Number(a.state === 'released') - Number(b.state === 'released') || (b.bytes ?? 0) - (a.bytes ?? 0))) {
      appendGroupStorage(groupList, entry, current, epoch, entitled);
    }
    for (const world of [...worlds].sort((a, b) => b.sizeBytes - a.sizeBytes)) {
      const btn = part('button', 'cloud-world');
      btn.type = 'button';
      const name = part('span', 'cloud-world-name', world.serverName);
      name.append(part('span', 'field-help', `${gameLabel(world.game)} · ${world.snapshotCount} ${world.snapshotCount === 1 ? 'backup' : 'backups'}`));
      btn.append(name, part('strong', '', fmtBytes(world.sizeBytes)));
      btn.addEventListener('click', () => {
        if (epoch !== cloudAccountEpoch || !btn.isConnected) return;
        setCloudFilter(world);
        details.open = false;
        $('cloud-sync-search').focus();
      });
      host.append(btn);
    }
  }

  function showKeyMode() {
    const portable = $('cloud-key-mode')?.value === 'passphrase';
    if ($('cloud-key-fields')) $('cloud-key-fields').hidden = !portable;
    put('cloud-key-help', portable ? 'Save it somewhere safe. SeedHost cannot reset this passphrase.'
      : 'Encrypted on this PC. Choose Any PC before changing computers or reinstalling.');
  }
  function showRetention(res, entitled, blocked) {
    const area = $('cloud-retention'), srv = appState?.server;
    if (!area) return;
    const visible = !!(srv && Array.isArray(res?.retention) && premiumData?.signedIn && !checkingCloudAccount);
    const select = $('cloud-retention-count');
    const game = srv?.game || 'minecraft';
    const keep = res?.retention?.find(r => r.serverId === srv?.id && r.game === game)?.keepAutomatic ?? null;
    area.hidden = !visible || (!entitled && !keep);
    if (area.hidden) {
      area.open = false; retentionContext = ''; select.value = '';
      put('cloud-policy-world', ''); put('cloud-retention-title', 'Automatic cleanup');
      return;
    }
    const key = JSON.stringify([srv.id, game, keep, entitled]);
    if (retentionContext !== key) {
      select.replaceChildren(new Option('Keep all', ''));
      if (entitled) {
        for (let n = 1; n <= 30; n++) select.add(new Option(`Keep last ${n}`, String(n)));
      } else if (keep) select.add(new Option(`Keep last ${keep}`, String(keep)));
      select.value = keep ? String(keep) : '';
      retentionContext = key;
    }
    put('cloud-policy-world', `Automatic backups of ${srv.name}`);
    put('cloud-retention-title', keep ? `Automatic cleanup · Keep last ${keep}` : 'Automatic cleanup · Keep all');
    select.disabled = blocked;
    $('cloud-retention-save').disabled = blocked || (Number(select.value) || null) === keep;
  }

  function clearRestore() {
    restoreChoice = null;
    if ($('cloud-restore-key')) $('cloud-restore-key').value = '';
  }
  function showRestore(blocked) {
    const panel = $('cloud-restore-preview');
    if (!panel) return;
    const snap = restoreChoice;
    panel.hidden = !snap;
    $('cloud-explorer').hidden = !!snap;
    const required = snap?.keyMode === 'passphrase', device = snap?.keyMode === 'device';
    put('cloud-restore-name', snap?.serverName || '');
    put('cloud-restore-meta', snap ? backupInfo(snap) : '');
    put('cloud-restore-note', snap?.note || '');
    put('cloud-restore-impact', snap ? 'Adds a separate world. Your current files stay unchanged.'
      + (snap.game === 'rust' ? ' Download Rust files from Overview before starting.' : '') : '');
    put('cloud-restore-help', !snap ? '' : device ? 'Use the original PC and its saved key. For another PC, make a new backup there with a passphrase.'
      : required ? 'Use the passphrase from upload. SeedHost cannot reset it. If lost, make a new copy on the original PC.'
      : 'Older backup. Enter its passphrase or leave blank to use the original PC’s key. SeedHost cannot reset a lost passphrase.');
    $('cloud-restore-field').hidden = device;
    const input = $('cloud-restore-key');
    input.disabled = blocked || device;
    $('cloud-restore-now').disabled = blocked || !snap || (required && !input.value.trim());
    $('cloud-restore-back').disabled = blocked;
  }

  function renderCloudSync(res) {
    if (!$('cloud-sync-list')) return;
    paintCloudTransfer();
    const { entitled, full } = cloudCapacity(res);
    const blocked = busy || checkingCloudAccount || !premiumData?.signedIn || !!cloudTransfer || !!cloudListError;
    const srv = appState?.server;
    if ($('cloud-sync-note')) $('cloud-sync-note').disabled = !entitled;
    const upload = $('cloud-sync-upload-btn');
    if (upload) {
      const running = ['starting', 'running', 'stopping'].includes(srv?.state);
      upload.disabled = blocked || !entitled || full || !srv || running || Boolean(srv?.cloudBackupPending || restoreChoice);
      put('cloud-sync-upload-btn', srv?.cloudBackupPending ? 'Backing up to cloud…' : running ? `Stop ${srv.name} to back up to cloud`
        : srv ? `Back up "${srv.name}"` : 'Select a local server to back up');
    }
    const auto = $('cloud-sync-auto-toggle');
    if (auto) {
      auto.checked = !checkingCloudAccount && Boolean(premiumData?.autoSyncOnStop);
      auto.disabled = blocked || (!entitled && !auto.checked);
    }
    if ($('cloud-key-mode')) {
      for (const id of ['cloud-key-mode', 'cloud-sync-passphrase', 'cloud-sync-confirm']) $(id).disabled = blocked || !entitled;
      showKeyMode();
    }
    showCloudWorlds(res, entitled);
    showRetention(res, entitled, blocked);
    showRestore(blocked);
    showCloudRows(res, entitled, blocked);
  }

  function setCloudFilter(world = null) {
    const changed = cloudIdentity(cloudFilter) !== cloudIdentity(world);
    cloudFilter = world;
    $('cloud-sync-search').value = '';
    $('cloud-sync-game').value = 'all';
    deletingSnapshot = null;
    clearRestore();
    renderCloudSync(cloudUsage);
    if (changed) void refreshCloudSync();
  }
  function showCloudRows(res, entitled, blocked) {
    const list = $('cloud-sync-list');
    const game = $('cloud-sync-game')?.value || 'all';
    const query = $('cloud-sync-search')?.value.trim().toLowerCase() || '';
    const filtered = cloudFilter || query || game !== 'all';
    const matches = cloudSnapshots.filter(row => (!cloudFilter || cloudIdentity(cloudFilter) === cloudIdentity(row))
      && (game === 'all' || row.game === game)
      && (!query || [row.serverName, row.note, row.game].some(text => text?.toLowerCase().includes(query))));
    const more = $('cloud-sync-more');
    if (more) {
      more.hidden = !res?.nextCursor;
      more.disabled = blocked || cloudLoading;
      put('cloud-sync-more', cloudLoading ? 'Loading…' : 'Load older backups');
      $('cloud-filter-clear').hidden = !filtered;
      $('cloud-filter-world').hidden = !cloudFilter;
      put('cloud-filter-world', cloudFilter ? `Showing ${cloudFilter.serverName} · ${gameLabel(cloudFilter.game)}` : '');
      put('cloud-history-count', checkingCloudAccount ? '' : `${matches.length} shown${res?.nextCursor ? ' · More available' : ''}`);
    }
    const rows = JSON.stringify([cloudAccountEpoch, checkingCloudAccount, entitled, matches, deletingSnapshot, blocked,
      !!filtered, !!res?.nextCursor, !!res?.groupStorage?.entries?.length, cloudLoading && !matches.length]);
    if (rows === renderedCloudRows) return;
    renderedCloudRows = rows;
    const focused = document.activeElement;
    const previousRow = focused?.closest?.('.cloud-row');
    const index = previousRow ? Array.from(list.children).indexOf(previousRow) : -1;
    const epoch = cloudAccountEpoch;
    list.replaceChildren();
    if (!matches.length) {
      const empty = checkingCloudAccount || cloudLoading ? 'Checking cloud backups…' : cloudListError ? 'Backup list unavailable.'
        : filtered ? (res?.nextCursor ? 'No matches here. Load older backups to search further.' : 'No matching backups. Clear the filters to see all.')
        : res?.groupStorage?.entries?.length ? 'No solo backups. Find group homes under Storage by world.'
        : entitled ? 'No cloud backups uploaded yet.' : 'No backups to restore.';
      list.append(part('li', 'field-help', empty));
      if (index >= 0 && cloudBackupsOpen()) $('cloud-backups-close')?.focus();
      return;
    }
    for (const snap of matches) {
      const li = part('li', 'cloud-row');
      li.dataset.backupId = snap.id;
      const left = part('div', 'cloud-copy');
      const kind = snap.keyMode === 'passphrase' ? 'Passphrase' : snap.keyMode === 'device' ? 'PC key' : 'Older backup';
      left.append(part('strong', '', snap.serverName), part('span', 'cloud-key-tag', `${snap.automatic ? 'Automatic · ' : ''}${kind}`),
        part('div', 'field-help', backupInfo(snap)));
      if (snap.note) left.append(part('div', 'cloud-note', snap.note));
      const right = part('div', 'cloud-row-actions');
      const button = (action, title, handler) => {
        const btn = part('button', `button button-small${action === 'delete' ? ' button-stop' : ''}`, title);
        btn.type = 'button';
        btn.dataset.action = action;
        btn.disabled = blocked;
        btn.addEventListener('click', event => {
          if (busy || epoch !== cloudAccountEpoch || !cloudBackupsOpen() || !btn.isConnected || btn.disabled) return;
          handler(event);
        });
        right.append(btn);
        return btn;
      };
      const review = () => {
        deletingSnapshot = null;
        clearRestore();
        restoreChoice = snap;
        setCloudFeedback('');
        renderCloudSync(cloudUsage);
        $(snap.keyMode === 'device' ? 'cloud-restore-now' : 'cloud-restore-key')?.focus();
      };
      // Older services have no key mode. Show the full preview in the row and keep their original
      // one-click PC-key path, with a separate passphrase entry. Never reuse the upload field.
      if (!snap.keyMode) {
        button('restore', 'Restore to Library', () => void restoreBackup(snap, epoch));
        button('key', 'Use passphrase', review);
      } else button('restore', 'Review restore', review);
      const asked = deletingSnapshot === snap.id;
      const remove = button('delete', asked ? 'Delete for good?' : 'Delete', event => {
        if (asked && event.detail > 1) return;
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
      remove.addEventListener('keydown', event => { if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault(); });
      li.append(left, right);
      list.append(li);
    }
    if (index >= 0 && cloudBackupsOpen()) {
      const same = Array.from(list.children).find(row => row.dataset.backupId === previousRow.dataset.backupId);
      const row = same || list.children[Math.min(index, list.children.length - 1)];
      const action = ['delete', 'key'].includes(focused.dataset.action) ? focused.dataset.action : 'restore';
      const button = row?.querySelector(`button[data-action="${action}"]`);
      (button && !button.disabled ? button : $('cloud-backups-close'))?.focus();
    }
  }

  async function restoreBackup(snap, epoch, passphrase) {
    if (!snap || epoch !== cloudAccountEpoch || !cloudSnapshots.some(row => sameBackup(row, snap)) || cloudTransfer) return;
    if (snap.keyMode === 'passphrase' && !passphrase?.trim()) return;
    if ($('cloud-restore-key')) $('cloud-restore-key').value = '';
    return runCloudAction(epoch, 'Restoring to the library…', async show => {
      const out = await withTransfer('restore', 'cloudSyncRestore', {
        cloudSnapshotId: snap.id, ...(passphrase ? { passphrase } : {}),
      });
      if (epoch !== cloudAccountEpoch) return;
      if (!out?.restored) throw new Error('The restore could not be confirmed. Check Home before trying again.');
      clearRestore();
      show(out.detail || 'Restored world from Cloud Sync.', 'success');
      window.dispatchEvent(new CustomEvent('seedhost-request-refresh'));
    });
  }

  function uploadBackup() {
    const srv = appState?.server;
    if (!srv || checkingCloudAccount || !premiumData?.signedIn || $('cloud-sync-upload-btn')?.disabled) return;
    const epoch = cloudAccountEpoch, world = cloudWorldEpoch;
    const username = billingOwner(premiumData), labelRevision = cloudLabelRevision;
    const note = $('cloud-sync-note')?.value.trim() || undefined;
    const portable = $('cloud-key-mode')?.value === 'passphrase';
    const passphrase = portable ? $('cloud-sync-passphrase').value : '';
    if (portable) {
      if (passphrase.trim().length < 12 || passphrase !== passphrase.trim()) {
        setCloudFeedback('Use at least 12 characters, without spaces at the start or end.', 'error');
        $('cloud-sync-passphrase').focus();
        return;
      }
      if (note?.includes(passphrase)) {
        setCloudFeedback('Remove the passphrase from the backup label. Labels are not encrypted.', 'error');
        $('cloud-sync-note').focus();
        return;
      }
      if (passphrase !== $('cloud-sync-confirm').value) {
        setCloudFeedback('The passphrases don’t match. Confirm the same passphrase twice.', 'error');
        $('cloud-sync-confirm').focus();
        return;
      }
    }
    void runCloudAction(epoch, 'Backing up to cloud…', async show => {
      if (await window.seedDashboard?.flushProperties?.() === false) throw new Error('Check the selected world and its settings before backing up.');
      if (epoch !== cloudAccountEpoch || world !== cloudWorldEpoch || appState?.server?.id !== srv.id || !cloudBackupsOpen()) {
        throw new Error('The account or world changed, or the dialog closed. Start the backup again.');
      }
      clearKeys();
      const res = await withTransfer('upload', 'cloudSyncUpload', {
        serverId: srv.id, username, ...(note ? { note } : {}), ...(passphrase ? { passphrase } : {}),
      });
      if (epoch !== cloudAccountEpoch) return;
      if (!res?.snapshot) throw new Error('The upload could not be confirmed. Check Cloud backups before trying again.');
      show(`Uploaded encrypted backup of ${srv.name} (${fmtBytes(res.snapshot.sizeBytes)}).`, 'success');
      if (labelRevision === cloudLabelRevision && $('cloud-sync-note')) $('cloud-sync-note').value = '';
      await refreshCloudSync();
    });
  }

  function saveCloudPolicy() {
    const srv = appState?.server, username = billingOwner(premiumData);
    if (!srv || !username || $('cloud-retention-save').disabled || !Array.isArray(cloudUsage?.retention)) return;
    const keepAutomatic = Number($('cloud-retention-count').value) || null;
    const epoch = cloudAccountEpoch, world = cloudWorldEpoch;
    void runCloudAction(epoch, 'Saving cleanup rule…', async show => {
      const saved = await api().call('cloudSyncSetRetention', { username, serverId: srv.id, game: srv.game || 'minecraft', keepAutomatic });
      if (epoch !== cloudAccountEpoch) return;
      if (saved?.serverId !== srv.id || saved.keepAutomatic !== keepAutomatic) throw new Error('Could not confirm the cleanup rule. Check your backups.');
      if (world !== cloudWorldEpoch) setCloudFeedback('');
      else show(keepAutomatic ? `Saved: keep the last ${keepAutomatic} automatic backups of ${srv.name}.` : 'Automatic cleanup turned off.', 'success');
      await refreshCloudSync();
    });
  }

  function bindCloudBackups() {
    $('cloud-backups-dialog')?.addEventListener('close', () => {
      deletingSnapshot = null;
      if (!cloudTransfer) setCloudFeedback('');
      clearKeys(true);
      clearRestore();
      renderCloudSync(cloudUsage);
    });
    $('cloud-backups-close')?.addEventListener('click', () => $('cloud-backups-dialog')?.close());
    $('cloud-view-plan')?.addEventListener('click', () => {
      $('cloud-backups-dialog')?.close();
      window.seedNav?.select?.('premium');
      $('modular-sync-tiers')?.querySelector?.('[aria-checked=true]')?.focus();
    });
    $('cloud-sync-retry')?.addEventListener('click', () => void refreshPremium());
    $('cloud-sync-more')?.addEventListener('click', () => void refreshCloudSync(true));
    const filter = () => { deletingSnapshot = null; renderCloudSync(cloudUsage); };
    $('cloud-sync-search')?.addEventListener('input', filter);
    $('cloud-sync-game')?.addEventListener('change', filter);
    $('cloud-filter-clear')?.addEventListener('click', () => { setCloudFilter(); $('cloud-sync-search')?.focus(); });
    $('cloud-retention-count')?.addEventListener('change', () => renderCloudSync(cloudUsage));
    $('cloud-retention-save')?.addEventListener('click', saveCloudPolicy);
    $('cloud-sync-auto-toggle')?.addEventListener('change', ev => {
      const enabled = Boolean(ev.target.checked), epoch = cloudAccountEpoch;
      void runCloudAction(epoch, 'Saving automatic backups…', async show => {
        const result = await api().call('premiumSetAutoSync', { enabled });
        if (epoch !== cloudAccountEpoch) return;
        if (result?.autoSyncOnStop !== enabled) throw new Error('Could not confirm the automatic backup setting. Check it before closing.');
        premiumData.autoSyncOnStop = enabled;
        show(enabled ? 'Automatic backups enabled on this PC.' : 'Automatic backups turned off.', 'success');
      }, { preference: true });
    });
    $('cloud-key-mode')?.addEventListener('change', () => {
      clearKeys();
      showKeyMode();
      showRestore(busy || !!cloudTransfer || !!cloudListError);
    });
    $('cloud-sync-note')?.addEventListener('input', () => { ++cloudLabelRevision; });
    $('cloud-sync-upload-btn')?.addEventListener('click', uploadBackup);
    $('cloud-transfer-cancel')?.addEventListener('click', () => void cancelCloudTransfer());
    $('cloud-restore-back')?.addEventListener('click', () => {
      const id = restoreChoice?.id;
      clearRestore();
      renderCloudSync(cloudUsage);
      const row = Array.from($('cloud-sync-list').children).find(el => el.dataset.backupId === id);
      (row?.querySelector('[data-action=restore]') || $('cloud-sync-search'))?.focus();
    });
    $('cloud-restore-key')?.addEventListener('input', () => showRestore(busy || !!cloudTransfer || !!cloudListError));
    $('cloud-restore-now')?.addEventListener('click', () => {
      if (!restoreChoice || $('cloud-restore-now').disabled) return;
      const key = restoreChoice.keyMode === 'device' ? '' : $('cloud-restore-key').value;
      void restoreBackup(restoreChoice, cloudAccountEpoch, key);
    });
  }

  // ---- DeepSeek V4.1 Flash Personal Agentic Server Engineer Drawer ----

  function appendInlineFormatted(parent, text) {
    // Format **bold** and `code` using only DOM nodes.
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

  function recentLag(server) {
    const t = server?.tickHealth;
    if (server?.state !== 'running' || server.game === 'rust' || !['lagging', 'overloaded'].includes(t?.status)) return false;
    const recent = (time, ms) => Number.isFinite(time) && time <= Date.now() && Date.now() - time <= ms;
    return recent(t.sampledAt, 120000) || recent(t.lastOverloadAt, 60000);
  }

  function triageAvailable() {
    const s = appState?.server;
    return !!s?.id && !!appState.deviceId && s.ownership?.state === 'owned' && s.ownership.owner === appState.deviceId &&
      !s.ownershipError && (!s.ownership.snapshotId || s.ownership.snapshotId === s.snapshotId) &&
      ['running', 'failed', 'offline'].includes(s.state);
  }

  function renderTriage() {
    const s = appState?.server;
    const entitled = Boolean(premiumData?.signedIn && agentEntitled() && !checkingCloudAccount);
    const local = triageAvailable();
    const lag = recentLag(s), crashed = Boolean(s?.lastCrash?.headline || s?.state === 'failed');
    const disabled = cannotAsk() || !local;
    const note = !local ? 'Run on the hosting PC when ready.' : agentUsage()?.available === 0
      ? 'No allowance left this month.' : 'Read-only · Uses allowance';
    const hint = disabled ? note : 'Send a short health summary to DeepSeek. Uses your allowance once. No changes or restarts.';
    for (const [id, show] of [['agent-triage', !!s], ['crash-triage', crashed && local], ['tick-triage', lag && local]]) {
      const button = $(id);
      if (!button) continue;
      button.hidden = !entitled || !show;
      button.disabled = disabled;
      button.dataset.hint = hint;
    }
    if ($('agent-triage-note')) {
      $('agent-triage-note').hidden = !entitled || !s;
      put('agent-triage-note', note);
    }
    $('agent-triage')?.classList.toggle('is-suggested', lag || crashed);
  }

  function startTriage(event) {
    const button = event.currentTarget;
    if (button.hidden || button.disabled || !triageAvailable() || cannotAsk()) return;
    if (button.id === 'tick-triage' && !recentLag(appState.server)) return;
    const id = selectedForAgent();
    if (window.seedNav?.current?.() !== 'engineer') window.seedNav?.select?.('engineer');
    if (id !== selectedForAgent()) return;
    void submitAgentPrompt('Check for crash and lag symptoms. Explain the safest next check without changing anything.', false, true);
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
    const stateLabel = isRunning ? recentLag(srv) ? 'Running · Lag detected' : 'Running'
      : srv.state === 'starting' ? 'Starting…' : srv.state === 'stopping' ? 'Stopping…' : crashed ? 'Needs attention' : 'Stopped';
    if (dot) {
      dot.className = `agent-context-dot${isRunning ? ' is-running' : crashed ? ' is-crashed' : ''}`;
    }
    txt.textContent = `Working on: ${srv.name} · ${kind} · ${stateLabel}`;
  }

  function renderAgentStarters() {
    renderTriage();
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

    const key = `${isRust}:${crashed}`;
    const disabled = cannotAsk();
    if (bar.dataset.prompts === key) {
      for (const button of bar.children) button.disabled = disabled;
      return;
    }
    bar.dataset.prompts = key;
    bar.replaceChildren();
    for (const item of prompts.slice(0, 4)) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `button button-small agent-starter-btn${item.urgent ? ' is-urgent' : ''}`;
      b.textContent = item.label;
      b.disabled = disabled;
      b.addEventListener('click', () => {
        void submitAgentPrompt(item.prompt);
      });
      bar.append(b);
    }
  }

  const selectedForAgent = () => appState?.server?.id ?? null;
  let clearIntent = null;
  function closeClearChat(focus = false) {
    clearIntent = null;
    if ($('agent-confirm-reset')) $('agent-confirm-reset').hidden = true;
    $('agent-reset-btn')?.setAttribute('aria-expanded', 'false');
    if (focus) $('agent-reset-btn')?.focus();
  }

  function renderHistory(blocked) {
    const panel = $('agent-history-mode');
    const reset = $('agent-reset-btn');
    if (reset) {
      reset.disabled = blocked;
      reset.hidden = !agentState.messages?.length;
    }
    if (blocked || (clearIntent && clearIntent.message !== agentState.messages?.at(-1)?.id)) closeClearChat();
    if (!panel) return;
    const mode = agentState.history;
    const label = { account: 'Saved on this PC', session: 'This login only', memory: 'Not saved', unavailable: 'History unavailable' }[mode];
    const hint = {
      account: 'Up to 24 turns per server, protected on this PC. Earlier approvals expire.',
      session: 'Saved on this PC until you sign out. This service cannot link chats across logins.',
      memory: 'Select a server and use a secure system key store to keep history.',
      unavailable: 'Existing history was kept. New messages are available only in this window.',
    }[mode];
    panel.hidden = !label;
    put('agent-history-mode', label || '');
    panel.dataset.hint = hint || '';
    const warning = $('agent-history-warning');
    if (warning) warning.hidden = mode !== 'unavailable';
  }

  function requestClearChat() {
    const prompt = $('agent-confirm-reset');
    if (busy || checkingCloudAccount || !agentState.messages?.length || !prompt) return;
    clearIntent = { scope: agentScopeEpoch, serverId: selectedForAgent(), message: agentState.messages.at(-1).id };
    put('agent-clear-text', `Clear this chat for ${appState?.server?.name || 'this session'}? Your world and backups won’t change.`);
    prompt.hidden = false;
    $('agent-reset-btn')?.setAttribute('aria-expanded', 'true');
    $('agent-clear-back')?.focus();
  }

  function confirmClearChat() {
    const intent = clearIntent;
    closeClearChat();
    if (!intent || intent.scope !== agentScopeEpoch || intent.serverId !== selectedForAgent() ||
        intent.message !== agentState.messages?.at(-1)?.id) return;
    void agentAction(async current => {
      await api().call('agentHelperReset', { serverId: intent.serverId });
      if (current()) { clearAgentView(); await refreshAgentState(); }
    });
  }

  function clearAgentView() {
    closeClearChat();
    ++agentScopeEpoch;
    ++agentRead;
    agentState = emptyAgentState();
    agentActivity = null;
    if ($('agent-prompt-input')) $('agent-prompt-input').value = '';
    showAgentFeedback('');
  }

  function showAgentFeedback(text) {
    const feedback = $('agent-feedback');
    if (feedback) {
      feedback.hidden = !text;
      feedback.textContent = text;
    }
  }

  // Prefer the current subscription, not last month's quota saved on a conversation.
  function agentUsage() {
    const usage = premiumData?.subscription?.aiUsage ?? agentState.quota;
    if (!usage?.budgetMicroUsd) return null;
    const spent = usage.spendMicroUsd ?? 0, held = usage.reservedMicroUsd ?? 0;
    const available = Math.max(0, usage.availableMicroUsd ?? usage.budgetMicroUsd - spent - held);
    return { usage, spent, held, available };
  }

  function cannotAsk() {
    return busy || checkingCloudAccount || !premiumData?.signedIn || !agentEntitled() || agentUsage()?.available === 0;
  }

  // The plan summary rounds to cents. Here the parts must add up exactly, even on small turns.
  const usagePrice = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
  const preciseUsd = micro => usagePrice.format(micro / 1_000_000);
  function renderAgentQuota() {
    const quota = checkingCloudAccount || !premiumData?.signedIn ? null : agentUsage(), meter = $('agent-quota-bar');
    if (meter) meter.hidden = !quota;
    if (quota) {
      const { usage, spent, held, available } = quota;
      const pct = Math.min(100, 100 * spent / usage.budgetMicroUsd);
      const [year, month] = (usage.periodYm ?? '').split('-').map(Number);
      const reset = year && month ? new Date(Date.UTC(year, month, 1)).toLocaleDateString(undefined,
        { timeZone: 'UTC', month: 'short', day: 'numeric' }) : '';
      const amount = `${preciseUsd(spent)} of ${preciseUsd(usage.budgetMicroUsd)}${held ? ` · ${preciseUsd(held)} pending` : ''} · ${preciseUsd(available)} left`;
      put('agent-quota-text', `Monthly allowance: ${pct.toFixed(1)}% used (${usage.messagesUsed} ${usage.messagesUsed === 1 ? 'turn' : 'turns'})`);
      put('agent-quota-detail', amount + (reset ? ` · Resets ${reset} UTC` : ''));
      meter?.setAttribute('aria-valuenow', String(pct));
      meter?.setAttribute('aria-valuetext', amount);
      fillTrack('agent-quota', spent, held, usage.budgetMicroUsd);
    } else {
      put('agent-quota-text', premiumData?.signedIn ? 'Monthly allowance unavailable' : 'Reconnect to ask a question');
      put('agent-quota-detail', '');
    }
    const send = $('agent-send-btn');
    if (send) {
      send.disabled = cannotAsk();
      send.dataset.hint = quota?.available === 0 ? 'No allowance left. Check pending usage or wait for the monthly reset.' : '';
    }
  }

  function safePendingHere() {
    return (agentState.pendingProposals || []).filter(p => p.status === 'pending' && p.risk === 'safe'
      && !p.archived && (!p.serverId || p.serverId === appState?.server?.id));
  }

  function paintActivity(box) {
    if (!box || !agentActivity) return;
    const rows = [];
    for (const [step, { phase, summary }] of agentActivity.steps) {
      const done = phase === 'checked' || phase === 'applied';
      const row = part('div', `agent-step${done ? ' is-checked' : phase === 'unavailable' ? ' is-error' : ''}`);
      row.dataset.step = String(step);
      row.append(part('span', '', done ? '✓' : phase === 'unavailable' ? '!' : step), part('span', '', summary));
      rows.push(row);
    }
    box.replaceChildren(...rows, ...(agentActivity.status ? [part('strong', '', agentActivity.status)] : []));
  }

  function agentProgress(event) {
    if (!agentActivity?.id || event.requestId !== agentActivity.id || checkingCloudAccount) return;
    if (event.phase === 'thinking') agentActivity.status = event.summary;
    else {
      agentActivity.status = '';
      agentActivity.steps.set(event.step, event);
      if (agentActivity.steps.size > 8) agentActivity.steps.delete(agentActivity.steps.keys().next().value);
    }
    const list = $('agent-messages');
    const pinned = list && list.scrollTop + list.clientHeight >= list.scrollHeight - 32;
    paintActivity($('agent-activity'));
    if (pinned) list.scrollTop = list.scrollHeight;
  }

  async function refreshAgentState() {
    if (!premiumData?.signedIn || !agentEntitled() || checkingCloudAccount) {
      renderAgentDrawer();
      return;
    }
    if (agentActivity) return;
    const epoch = cloudAccountEpoch, read = ++agentRead;
    const current = () => epoch === cloudAccountEpoch && read === agentRead && !agentActivity;
    try {
      const next = await api().call('agentHelperState');
      if (!current() || !next || (next.serverId !== undefined && next.serverId !== (appState?.server?.id ?? null))) return;
      agentState = next;
      renderAgentDrawer();
    } catch (err) {
      if (current()) { clearAgentView(); renderAgentDrawer(); showAgentFeedback(errorText(err)); }
    }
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
    renderHistory(blocked);

    renderAgentQuota();
    const promptInput = $('agent-prompt-input');
    if (promptInput) promptInput.disabled = blocked;

    const pending = safePendingHere();
    const bulk = $('agent-bulk-approve-bar');
    if (bulk) bulk.hidden = pending.length < 2;
    const restart = appState?.server?.state === 'running' && pending.some(p => p.requiresStoppedServer);
    put('agent-bulk-label', `${pending.length} safe fixes${restart ? ' · Players will disconnect for restarts.' : ' ready to apply'}`);
    if ($('agent-approve-all-safe-btn')) $('agent-approve-all-safe-btn').disabled = blocked;

    const list = $('agent-messages');
    if (!list) return;
    const previousScroll = list.scrollTop, pinned = previousScroll + list.clientHeight >= list.scrollHeight - 32;
    list.replaceChildren();

    const msgs = agentState.messages || [];
    if (!msgs.length && !agentActivity) {
      const welcome = part('div', 'agent-welcome');
      const name = appState?.server?.name;
      welcome.append(part('h3', '', name ? `What’s happening on ${name}?` : 'How can I help with your server?'),
        part('p', '', 'Ask about a crash, lag or a setting. Pick a quick prompt to start.'),
        part('p', 'field-help', 'Questions and relevant diagnostics go to DeepSeek. Never share passwords or keys.'));
      list.append(welcome);
      return;
    }

    for (const msg of msgs) {
      const bubble = document.createElement('div');
      bubble.className = `agent-bubble ${msg.role === 'user' ? 'is-user' : 'is-assistant'}`;

      if (msg.archived && msg.role === 'assistant' && Number.isFinite(msg.timestamp)) {
        const date = new Date(msg.timestamp);
        const time = part('time', 'agent-archived', 'Earlier conversation · ' + date.toLocaleString());
        if (Number.isFinite(date.valueOf())) { time.dateTime = date.toISOString(); bubble.append(time); }
      }
      if (msg.role === 'assistant' && msg.triage?.length) bubble.append(window.seedEngineerReview.triageReport(msg));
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

      for (const prop of msg.proposals ?? []) {
        bubble.append(window.seedEngineerReview.proposalCard(prop, {
          server: appState?.server, blocked: blocked || !premiumData?.signedIn, submit: decideFix,
          backups: () => window.seedNav?.select?.('backups'),
        }));
      }
      list.append(bubble);
    }

    if (agentActivity) {
      const activity = part('div', 'agent-activity');
      activity.id = 'agent-activity';
      activity.setAttribute('role', 'status');
      paintActivity(activity);
      list.append(part('div', 'agent-bubble is-user', agentActivity.prompt), activity);
    }
    list.scrollTop = pinned || agentActivity ? list.scrollHeight : previousScroll;
  }

  async function agentAction(fn) {
    if (!premiumData?.signedIn || !agentEntitled() || busy || checkingCloudAccount) return;
    const scope = agentScopeEpoch;
    showAgentFeedback('');
    await runPremiumAction(async stillSignedIn => {
      const current = () => scope === agentScopeEpoch && stillSignedIn() && !checkingCloudAccount;
      try { await fn(current); }
      catch (error) { if (current()) showAgentFeedback(errorText(error)); }
    });
  }

  async function submitAgentPrompt(promptText, fromComposer = false, triage = false) {
    const prompt = String(promptText ?? '').trim();
    if (!prompt || cannotAsk()) return;
    const id = requestToken(), scope = agentScopeEpoch;
    if (triage && (!id || !triageAvailable())) { showAgentFeedback('Select the world on its hosting PC first.'); return; }
    agentActivity = { id, prompt, steps: new Map(), status: 'Sending your question…' };
    const input = $('agent-prompt-input');
    if (fromComposer && input) input.value = '';
    await agentAction(async current => {
      try {
        await api().call('agentHelperSend', { prompt, serverId: selectedForAgent(), ...(id ? { requestId: id } : {}), ...(triage ? { triage: true } : {}) });
      } catch (error) {
        if (!current()) return;
        if (fromComposer && input && !input.value) input.value = prompt;
        showAgentFeedback(errorText(error));
      } finally {
        if (current()) agentActivity = null;
      }
      if (!current()) return;
      await refreshAgentState();
      // Refresh even on timeout: the provider may still be reconciling this turn.
      if (current()) await refreshPremium();
    });
    if (fromComposer && scope === agentScopeEpoch && window.seedNav?.current?.() === 'engineer' && !busy) input?.focus();
  }

  function decideFix(action, prop, stop) {
    if (prop.archived || (prop.serverId && prop.serverId !== appState?.server?.id)) return;
    const method = { approve: 'agentHelperApprove', reject: 'agentHelperReject', undo: 'agentHelperUndo' }[action];
    void agentAction(async current => {
      try {
        const result = await api().call(method, { proposalId: prop.id, ...(stop ? { stopAndRestartIfRunning: true } : {}) });
        if (current() && result?.status === 'failed') showAgentFeedback(result.resultMessage || 'The change could not be applied.');
      } finally {
        if (current()) await refreshAgentState();
        if (current() && action !== 'reject') window.dispatchEvent(new CustomEvent('seedhost-request-refresh'));
      }
    });
  }

  function approveSafeFixes() {
    const pending = safePendingHere();
    if (pending.length < 2) return;
    const running = appState?.server?.state === 'running';
    void agentAction(async current => {
      try {
        for (const prop of pending) {
          if (!current()) return;
          const result = await api().call('agentHelperApprove', {
            proposalId: prop.id,
            ...(prop.requiresStoppedServer && running ? { stopAndRestartIfRunning: true } : {}),
          });
          if (result?.status !== 'applied') throw new Error(result?.resultMessage || 'Review the remaining changes before trying again.');
        }
        if (current()) toast(`Applied ${pending.length} safe fixes.`, 'success');
      } finally {
        if (current()) await refreshAgentState();
        if (current()) window.dispatchEvent(new CustomEvent('seedhost-request-refresh'));
      }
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
    bindCloudBackups();

    $('premium-account-toggle-btn')?.addEventListener('click', () => {
      if (premiumData?.signedIn) setAccountDrawerOpen(!accountDrawerOpen);
      else openSeedHostSignIn();
    });
    // Signing in, creating an account or signing out anywhere in the app links or unlinks Premium.
    window.addEventListener('seedhost-account-changed', () => {
      forgetCloudAccount();
      clearAgentView();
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

    $('agent-auto-approve-toggle')?.addEventListener('change', ev => {
      // A busy render resets the checkbox. Capture the user's choice first.
      const enabled = Boolean(ev.target.checked);
      void agentAction(async current => {
        await api().call('agentHelperSetAutoApprove', { enabled, serverId: selectedForAgent() });
        if (current()) await refreshAgentState();
      });
    });
    for (const id of ['agent-triage', 'crash-triage', 'tick-triage']) $(id)?.addEventListener('click', startTriage);
    $('agent-reset-btn')?.addEventListener('click', requestClearChat);
    $('agent-clear-yes')?.addEventListener('click', confirmClearChat);
    $('agent-clear-back')?.addEventListener('click', () => closeClearChat(true));
    window.addEventListener('keydown', ev => {
      if (!clearIntent || ev.key !== 'Escape' || window.seedNav?.current?.() !== 'engineer') return;
      ev.preventDefault();
      closeClearChat(true);
    });
    $('agent-approve-all-safe-btn')?.addEventListener('click', approveSafeFixes);

    $('agent-prompt-input')?.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        $('agent-composer-form')?.requestSubmit();
      }
    });
    $('agent-composer-form')?.addEventListener('submit', ev => {
      ev.preventDefault();
      void submitAgentPrompt($('agent-prompt-input')?.value, true);
    });
  }

  window.seedPremium = Object.freeze({
    refresh: () => void refreshPremium(),
    openAgent: (prompt) => void openAgentDrawer(prompt || null),
    openTab: (tab) => { window.seedNav?.select?.('premium'); if (tab === 'sync') openCloudBackups(); },
  });

  window.addEventListener('seedhost-state-read', (ev) => {
    const old = appState?.server, next = ev.detail?.server;
    if (old?.id !== next?.id || old?.serverDir !== next?.serverDir) clearCloudDraft();
    if (old?.id !== next?.id || old?.snapshotId !== next?.snapshotId || old?.serverDir !== next?.serverDir) ++agentWorldEpoch;
    const changed = old?.id !== next?.id;
    if (changed) clearAgentView();
    appState = ev.detail || null;
    if (premiumData) { renderPremium(); renderCloudSync(cloudUsage); }
    if (changed || old?.state !== next?.state || old?.processAlive !== next?.processAlive || Boolean(old?.group) !== Boolean(next?.group)) {
      renderAgentDrawer();
      if (changed && window.seedNav?.current?.() === 'engineer') void refreshAgentState();
    } else {
      renderAgentContextBar();
      renderAgentStarters();
    }
  });

  window.addEventListener('seedhost-page-changed', () => {
    closeClearChat();
    if (window.seedNav?.current?.() === 'premium') void refreshPremium();
    if (window.seedNav?.current?.() === 'engineer') void refreshAgentState();
  });

  window.addEventListener('focus', () => {
    if (billingWait?.timer) void checkPendingStripeSync();
  });

  if (api()?.onEvent) {
    api().onEvent((ev) => {
      if (ev?.type === 'agent-helper-progress') agentProgress(ev);
      if (ev?.type === 'cloud-sync-progress') onTransfer(ev);
      if (ev?.type === 'cloud-sync-updated') {
        if (ev.cleanup && cloudBackupsOpen() && !checkingCloudAccount && premiumData?.signedIn) {
          const { removed, warning } = ev.cleanup;
          if (warning) setCloudFeedback(warning, 'error');
          else if (removed > 0) setCloudFeedback(`Automatic backup verified. Removed ${removed} older automatic ${removed === 1 ? 'copy' : 'copies'}.`, 'success');
        }
        void refreshCloudSync();
      }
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
