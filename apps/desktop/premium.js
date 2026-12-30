/* SeedHost Premium Modular Subscription Builder, Cloud Backups & DeepSeek V4.1 Flash Agentic Server Engineer */
'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const errorText = (error) => String(error?.message || error).replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '');
  const api = () => window.seedhost;
  const toast = (msg, kind = 'info') => window.seedToast?.(msg, kind, 3600);

  const TIER_UI = {
    agent_starter: { shortName: 'Standard', badge: 'Popular', desc: 'Everyday crash fixes, lag checks & config edits' },
    agent_pro: { shortName: 'Pro', badge: '2× allowance', desc: 'Double monthly AI allowance for big modpacks & Rust' },
    sync_15gb: { shortName: '15 GB', badge: 'Most worlds', desc: 'Room for 1–3 typical Minecraft or Rust worlds' },
    sync_50gb: { shortName: '50 GB', badge: 'Big packs', desc: 'Great for large modpacks & long wipe history' },
  };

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
  let pendingCheckoutSessionId = null;
  let stripePollTimer = null;
  let stripePollDeadline = 0, stripeGeneration = 0;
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

  function setAccountDrawerOpen(open) {
    accountDrawerOpen = Boolean(open);
    const panel = $('premium-account-panel');
    if (panel) panel.hidden = !accountDrawerOpen;
  }

  /** Premium follows the SeedHost account. Signed out: open the account sign-in. Signed in but not linked yet: retry the link. */
  function openSeedHostSignIn() {
    if (premiumData?.account?.signedIn) {
      void runPremiumAction(async () => {
        await refreshPremium();
        if (!premiumData?.signedIn) throw new Error('Could not connect to Premium. Try again in a moment.');
      });
      return;
    }
    setAccountDrawerOpen(false);
    window.dispatchEvent(new CustomEvent('seedhost-open-account'));
  }

  function stopStripeSyncPoll() {
    ++stripeGeneration;
    if (stripePollTimer) {
      clearInterval(stripePollTimer);
      stripePollTimer = null;
    }
    pendingCheckoutSessionId = null;
    const pendingBox = $('premium-checkout-pending');
    if (pendingBox) pendingBox.hidden = true;
  }

  async function checkPendingStripeSync(explicitSessionId = null) {
    const sid = explicitSessionId || pendingCheckoutSessionId;
    if (!explicitSessionId && stripePollTimer && Date.now() > stripePollDeadline) {
      stopStripeSyncPoll();
      return false;
    }
    if (!premiumData?.signedIn || checkingCloudAccount) return false;
    const generation = stripeGeneration, account = cloudAccountEpoch;
    const current = () => generation === stripeGeneration && account === cloudAccountEpoch;
    const user = premiumData.account?.username ?? premiumData.subscription?.username;
    try {
      const prevSub = premiumData?.subscription;
      if (sid) {
        const res = await api().call('premiumVerifyCheckout', { sessionId: sid });
        if (!current()) return false;
        if (res?.synced && res.subscription?.username === user) {
          stopStripeSyncPoll();
          await refreshPremium();
          if (account !== cloudAccountEpoch || !premiumData?.subscription?.entitlements?.active) return false;
          toast('Your SeedHost Premium plan is active!', 'success');
          return true;
        }
      }
      const request = refreshId;
      const next = await api().call('premiumStatus');
      if (!current() || request !== refreshId || !next?.signedIn || !next.subscription || next.subscription.username !== user) return false;
      const changed = JSON.stringify(next?.subscription?.selection) !== JSON.stringify(prevSub?.selection)
        || next?.subscription?.status !== prevSub?.status
        || next?.subscription?.cancelAtPeriodEnd !== prevSub?.cancelAtPeriodEnd;
      if (changed) {
        stopStripeSyncPoll();
        ++refreshId; // An older status read must not revert this confirmed change.
        premiumData = next;
        acceptSubscriptionSelection(next.subscription);
        renderPremium();
        toast('SeedHost Premium subscription synced!', 'success');
        return true;
      }
    } catch { /* keep polling until deadline */ }
    if (current() && Date.now() > stripePollDeadline) {
      stopStripeSyncPoll();
    }
    return false;
  }

  function startStripeSyncPoll(sessionId = null) {
    stopStripeSyncPoll();
    pendingCheckoutSessionId = sessionId;
    stripePollDeadline = Date.now() + 3 * 60 * 1000;
    const pendingBox = $('premium-checkout-pending');
    if (pendingBox) pendingBox.hidden = false;
    stripePollTimer = setInterval(() => {
      void checkPendingStripeSync();
    }, 2500);
  }

  // Usage refreshes and a reconnect to the same plan are not edits to the user's draft.
  function acceptSubscriptionSelection(subscription) {
    const selection = subscription?.selection;
    if (!selection) return;
    const paid = subscription.hasActiveSubscription || subscription.entitlements?.active;
    const next = { agent: selection.agent || 'none', cloudSync: selection.cloudSync || 'none' };
    if ((paid || lastPaidSelection) && (next.agent !== lastPaidSelection?.agent || next.cloudSync !== lastPaidSelection?.cloudSync)) {
      draftSelection = { ...next };
    }
    lastPaidSelection = paid ? next : null;
  }

  async function refreshPremium() {
    if (typeof api()?.call !== 'function') return;
    try {
      const id = ++refreshId;
      const next = await api().call('premiumStatus');
      if (id !== refreshId || !next) return;
      const previousUser = premiumData?.account?.username ?? premiumData?.subscription?.username;
      const currentUser = next.account?.username ?? next.subscription?.username;
      const switched = previousUser && previousUser !== currentUser;
      if (switched) forgetPremiumAccount();
      const wasChecking = checkingCloudAccount;
      premiumData = next;
      checkingCloudAccount = false;
      acceptSubscriptionSelection(next.subscription);
      renderPremium();
      if (wasChecking) renderAgentDrawer();
      renderCloudSync(cloudUsage);
      if (premiumData?.signedIn && cloudBackupsOpen()) {
        await refreshCloudSync();
      }
    } catch {
      /* fail silently on startup if stubbed */
    }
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

    const accountPill = $('premium-account-pill');
    if (accountPill) {
      if (signedIn && sub) {
        accountPill.textContent = sub.entitlements.active
          ? `@${sub.username} · ${sub.formattedMonthly}`
          : `@${sub.username} · Free plan`;
        accountPill.className = `badge ${sub.entitlements.active ? 'is-ok' : ''}`;
      } else {
        accountPill.textContent = 'Free plan';
        accountPill.className = 'badge';
      }
    }

    // Shown with Cloud Sync, and after it ends while backups are still stored.
    const cloudBtn = $('premium-cloud-backups-btn'), ents = sub?.entitlements;
    if (cloudBtn) cloudBtn.hidden = !(signedIn && ((ents?.active && ents.cloudSyncTier && ents.cloudSyncTier !== 'none') || sub?.cloudSync?.snapshotCount > 0));

    const toggleBtn = $('premium-account-toggle-btn');
    const disconnected = !signedIn && data?.account?.signedIn;
    if (toggleBtn) {
      toggleBtn.disabled = !data;
      toggleBtn.textContent = !data ? 'Connecting…' : signedIn ? 'Account & Billing' : disconnected ? 'Retry Premium' : 'Sign in';
    }
    if (disconnected && accountPill) accountPill.textContent = `@${data.account.username}`;
    if (disconnected && accountDrawerOpen) setAccountDrawerOpen(false);

    const authFeedback = $('premium-auth-feedback');
    if (authFeedback) {
      authFeedback.hidden = !disconnected;
      authFeedback.textContent = disconnected ? 'You’re signed in to SeedHost. Couldn’t reach Premium. Check your connection and retry.' : '';
    }

    const signedOutBox = $('premium-auth-signed-out');
    const signedInBox = $('premium-auth-signed-in');
    if (signedOutBox) signedOutBox.hidden = signedIn;
    if (signedInBox) signedInBox.hidden = !signedIn;

    if (signedIn && sub) {
      const userLbl = $('premium-signed-in-user');
      if (userLbl) {
        userLbl.textContent = `@${sub.username}`;
      }
      const userDetail = $('premium-signed-in-detail');
      if (userDetail) {
        userDetail.textContent = sub.entitlements.active
          ? `Active plan: ${sub.formattedMonthly}. Pick new add-ons below anytime.`
          : 'Signed in on the free plan. Pick any add-on below to activate.';
      }
      const autoSyncToggle = $('cloud-sync-auto-toggle');
      if (autoSyncToggle) autoSyncToggle.checked = Boolean(data.autoSyncOnStop);
    }

    renderModularBuilder();
  }

  function renderModularBuilder() {
    const catalog = premiumData?.catalog;
    if (!catalog) return;

    const buildTierCards = (containerId, category, plans, noneDesc) => {
      const container = $(containerId);
      if (!container) return;
      container.replaceChildren();

      const mkTile = ({ id, name, priceLabel, desc, badgeText = '', isNone = false }) => {
        const selected = draftSelection[category] === id;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.role = 'radio';
        btn.setAttribute('aria-checked', selected ? 'true' : 'false');
        btn.className = `modular-tier${selected ? ' is-selected' : ''}${isNone ? ' is-none' : ''}`;
        btn.dataset.category = category;
        btn.dataset.tier = id;

        const top = document.createElement('div');
        top.className = 'modular-tier-top';
        const dot = document.createElement('span');
        dot.className = 'modular-tier-radio';
        dot.setAttribute('aria-hidden', 'true');
        top.append(dot);
        if (badgeText) {
          const tag = document.createElement('span');
          tag.className = 'modular-tier-badge';
          tag.textContent = badgeText;
          top.append(tag);
        }

        const nm = document.createElement('div');
        nm.className = 'modular-tier-name';
        nm.textContent = name;

        const pr = document.createElement('div');
        pr.className = 'modular-tier-price';
        pr.textContent = priceLabel;

        const sub = document.createElement('span');
        sub.className = 'modular-tier-sub';
        sub.textContent = desc;

        btn.append(top, nm, pr, sub);
        btn.addEventListener('click', () => {
          draftSelection[category] = id;
          renderModularBuilder();
        });
        container.append(btn);
      };

      mkTile({ id: 'none', name: 'Not included', priceLabel: '$0', desc: noneDesc, isNone: true });
      for (const p of plans) {
        const ui = TIER_UI[p.id];
        mkTile({
          id: p.id,
          name: ui?.shortName || p.name,
          priceLabel: `${fmtUsd(p.priceCents)}/mo`,
          desc: ui?.desc || p.tagline,
          badgeText: ui?.badge || '',
        });
      }
    };

    buildTierCards('modular-agent-tiers', 'agent', catalog.agentPlans, 'Fix problems yourself');
    buildTierCards('modular-sync-tiers', 'cloudSync', catalog.cloudSyncPlans, 'Local backups only');

    // Sync Quick Pick preset pills highlight
    for (const pill of document.querySelectorAll('.premium-preset-pill')) {
      const match = pill.dataset.presetAgent === draftSelection.agent && pill.dataset.presetSync === draftSelection.cloudSync;
      pill.classList.toggle('is-active', match);
    }

    // Build itemized "Your Plan" receipt
    const selectedItems = [];
    const a = catalog.agentPlans.find((p) => p.id === draftSelection.agent);
    const s = catalog.cloudSyncPlans.find((p) => p.id === draftSelection.cloudSync);
    if (a) selectedItems.push({ group: 'Agentic Server Engineer', tier: TIER_UI[a.id]?.shortName || a.name, fullName: a.name, priceCents: a.priceCents });
    if (s) selectedItems.push({ group: 'Cloud Sync & Storage', tier: TIER_UI[s.id]?.shortName || s.name, fullName: s.name, priceCents: s.priceCents });
    const totalCents = selectedItems.reduce((sum, item) => sum + item.priceCents, 0);

    const receiptList = $('modular-receipt-items');
    if (receiptList) {
      receiptList.replaceChildren();
      if (!selectedItems.length) {
        const empty = document.createElement('li');
        empty.className = 'premium-receipt-empty';
        empty.textContent = 'No add-ons yet. Pick one on the left.';
        receiptList.append(empty);
      } else {
        for (const item of selectedItems) {
          const li = document.createElement('li');
          li.className = 'premium-receipt-row';
          const left = document.createElement('div');
          left.className = 'premium-receipt-row-copy';
          const title = document.createElement('strong');
          title.textContent = item.group;
          const sub = document.createElement('span');
          sub.textContent = `${item.tier} tier`;
          left.append(title, sub);
          const price = document.createElement('span');
          price.className = 'premium-receipt-row-price';
          price.textContent = `${fmtUsd(item.priceCents)}/mo`;
          li.append(left, price);
          receiptList.append(li);
        }
      }
    }

    const totalEl = $('modular-total-price');
    if (totalEl) totalEl.textContent = `${fmtUsd(totalCents)}/mo`;

    const sub = premiumData?.subscription;
    const signedIn = Boolean(premiumData?.signedIn);
    const activeSel = sub?.selection;
    const matchesCurrent = Boolean(
      signedIn && sub?.entitlements?.active
      && activeSel?.agent === draftSelection.agent
      && activeSel?.cloudSync === draftSelection.cloudSync,
    );

    const planBadge = $('premium-plan-badge');
    const disputePaused = Boolean(signedIn && sub?.paused === 'dispute');
    if (planBadge) {
      if (disputePaused) {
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
        alertText.textContent = `Scheduled to cancel on ${endDate}. You keep full access until then.`;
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
      if (checkingCloudAccount) {
        checkoutBtn.disabled = true;
        checkoutBtn.textContent = 'Checking your account…';
      } else if (disputePaused) {
        checkoutBtn.disabled = true;
        checkoutBtn.textContent = 'Paused during a payment dispute';
      } else if (signedIn && sub?.status === 'past_due') {
        checkoutBtn.disabled = true;
        checkoutBtn.textContent = 'Update payment method first';
      } else if (!signedIn && premiumData?.account?.signedIn) {
        checkoutBtn.disabled = busy;
        checkoutBtn.textContent = busy ? 'Connecting…' : 'Retry Premium';
      } else if (!signedIn) {
        checkoutBtn.disabled = busy || !selectedItems.length;
        checkoutBtn.textContent = selectedItems.length
          ? `Sign in to Subscribe (${fmtUsd(totalCents)}/mo)`
          : 'Select an add-on';
      } else {
        const disabledBecauseSame = matchesCurrent && !sub?.cancelAtPeriodEnd;
        checkoutBtn.disabled = busy || disabledBecauseSame || (!selectedItems.length && !sub?.entitlements?.active);
        if (disabledBecauseSame) {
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
    if (portalBtn) portalBtn.disabled = busy || checkingCloudAccount || !signedIn || !sub?.hasStripeCustomer;
    if (alertBtn && checkingCloudAccount) alertBtn.disabled = true;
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
    if (checkingCloudAccount || !premiumData?.signedIn) return;
    const epoch = cloudAccountEpoch;
    void runPremiumAction(async () => {
      const res = await api().call('premiumPortal');
      if (epoch !== cloudAccountEpoch) return;
      if (res?.detail) return toast(res.detail, 'info');
      if (!res?.portalUrl?.startsWith('https://')) throw new Error('Could not open the billing portal. Try again.');
      toast('Opened Stripe Billing Portal in your browser.', 'info');
      startStripeSyncPoll(null);
    });
  }

  function wireEvents() {
    $('premium-cloud-backups-btn')?.addEventListener('click', openCloudBackups);
    $('cloud-backups-dialog')?.addEventListener('close', () => { deletingSnapshot = null; });
    $('cloud-backups-close')?.addEventListener('click', () => $('cloud-backups-dialog')?.close());

    $('premium-account-toggle-btn')?.addEventListener('click', () => {
      if (premiumData?.signedIn) setAccountDrawerOpen(!accountDrawerOpen);
      else openSeedHostSignIn();
    });
    $('premium-account-signin-btn')?.addEventListener('click', () => openSeedHostSignIn());
    // Signing in, creating an account or signing out anywhere in the app links or unlinks Premium.
    window.addEventListener('seedhost-account-changed', () => {
      forgetCloudAccount();
      renderModularBuilder();
      renderAgentDrawer();
      void refreshPremium();
    });
    // Logout uses a dedicated signal so it doesn't reopen the account dialog. Don't wait for the network.
    window.addEventListener('seedhost-premium-account', () => {
      forgetPremiumAccount();
      renderPremium();
      void refreshPremium();
    });
    $('premium-account-close-btn')?.addEventListener('click', () => setAccountDrawerOpen(false));

    for (const pill of document.querySelectorAll('.premium-preset-pill')) {
      pill.addEventListener('click', () => {
        draftSelection = {
          agent: pill.dataset.presetAgent || 'none',
          cloudSync: pill.dataset.presetSync || 'none',
        };
        renderModularBuilder();
      });
    }

    $('premium-checkout-btn')?.addEventListener('click', () => {
      if (checkingCloudAccount) return;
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
          startStripeSyncPoll(res?.sessionId || null);
        }
      });
    });

    $('premium-billing-alert-btn')?.addEventListener('click', (ev) => {
      if (checkingCloudAccount || !premiumData?.signedIn) return;
      if (ev.currentTarget?.dataset?.action !== 'resume') return openBillingPortal();
      const epoch = cloudAccountEpoch;
      void runPremiumAction(async () => {
        await api().call('premiumResume');
        if (epoch !== cloudAccountEpoch) return;
        toast('Resumed your SeedHost Premium subscription!', 'success');
        await refreshPremium();
      });
    });

    $('premium-portal-btn')?.addEventListener('click', openBillingPortal);

    $('premium-refresh-btn')?.addEventListener('click', () => void refreshPremium());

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
    if (stripePollTimer) void checkPendingStripeSync();
  });

  if (api()?.onEvent) {
    api().onEvent((ev) => {
      if (ev?.type === 'cloud-sync-updated') void refreshCloudSync();
      if (ev?.type === 'premium-return') {
        // Browser returns can outlive an account; older cancel links carry no identity at all.
        if (checkingCloudAccount || (ev.sessionId && pendingCheckoutSessionId && ev.sessionId !== pendingCheckoutSessionId)) return;
        if (ev.status === 'canceled' && (!ev.sessionId || ev.sessionId !== pendingCheckoutSessionId)) return;
        if (ev.sessionId && !pendingCheckoutSessionId && premiumGeneration > 0) return;
        window.seedNav?.select?.('premium');
        if (ev.status === 'canceled') {
          stopStripeSyncPoll();
          toast('Stripe Checkout canceled — no charge was made.', 'info');
        } else {
          void checkPendingStripeSync(ev.sessionId || null).then((synced) => {
            if (!synced) void refreshPremium();
          });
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
