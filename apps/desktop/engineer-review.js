/* Renderer-only proposal view. It never constructs an edit, chooses a file or submits a command. */
'use strict';
(() => {
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  function changePreview(prop) {
    const lines = String(prop.diffPreview || prop.summary || '').split(/\r?\n/);
    // Only paired settings/heap previews have a known Before value. A map wipe with a new
    // seed, a command or free-form JSON must not be presented as a reversible replacement.
    const paired = ['edit_server_property', 'edit_server_properties_batch', 'set_minecraft_memory', 'edit_rust_config'].includes(prop.tool)
      && lines.length % 2 === 0 && lines.every((line, i) => line.startsWith(i % 2 ? '+ ' : '- '));
    if (paired) {
      const table = el('table', 'agent-changes');
      const header = table.createTHead().insertRow();
      for (const text of ['Before', 'After']) {
        const th = el('th', '', text);
        th.scope = 'col';
        header.append(th);
      }
      const body = table.createTBody();
      for (let i = 0; i < lines.length; i += 2) {
        const row = body.insertRow();
        row.className = 'agent-change-pair';
        row.insertCell().append(el('code', '', lines[i].slice(2)));
        row.insertCell().append(el('code', '', lines[i + 1].slice(2)));
      }
      return table;
    }
    const diff = el('pre', 'agent-diff');
    for (const text of lines) {
      const tone = text.startsWith('+ ') ? ' is-add' : text.startsWith('- ') ? ' is-del' : text.startsWith('> ') ? ' is-cmd' : '';
      diff.append(el('span', 'agent-diff-line' + tone, text));
    }
    return diff;
  }

  function button(action, text, disabled, handler, kind = '') {
    const b = el('button', `button button-small ${kind}`, text);
    b.type = 'button';
    b.dataset.action = action;
    b.disabled = disabled;
    b.addEventListener('keydown', e => { if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault(); });
    b.addEventListener('click', e => {
      if (b.isConnected && !b.disabled && e.detail <= 1) handler();
    });
    return b;
  }

  function proposalCard(prop, { server, blocked, submit, backups }) {
    const destructive = prop.risk === 'destructive', pending = prop.status === 'pending' && !prop.archived;
    const foreign = Boolean(prop.serverId && prop.serverId !== server?.id);
    const running = server?.state === 'running', stop = Boolean(prop.requiresStoppedServer && running);
    const wipe = prop.tool === 'wipe_rust_map';
    const locked = blocked || foreign || ['starting', 'stopping'].includes(server?.state);
    const risk = destructive ? 'Destructive' : prop.risk === 'safe' ? 'Safe fix' : 'Review required';
    const status = { applied: 'Applied', failed: 'Failed', undone: 'Undone', rejected: 'Dismissed', expired: 'Expired' }[prop.status];
    const card = el('section', `agent-proposal${destructive ? ' risk-destructive' : ''}${prop.status === 'applied' ? ' is-applied' : ''}`);
    const head = el('div', 'agent-proposal-head');
    head.append(el('strong', '', prop.serverName ? `${prop.serverName}: ${prop.title}` : prop.title),
      el('span', 'agent-decision', pending ? risk : status || 'History'));
    card.append(head);
    if (prop.reason) card.append(el('p', 'field-help', prop.reason));
    if (prop.diffPreview || prop.summary) card.append(changePreview(prop));
    const actions = el('div', 'agent-proposal-actions');
    if (pending) {
      const impact = foreign ? 'This proposal belongs to a different world.'
        : wipe ? `This removes the listed files. ${stop ? 'The server stops first and stays stopped.' : 'The server stays stopped.'}`
        : stop ? 'Players will disconnect. SeedHost stops and restarts the server.'
        : destructive ? 'This removes files. Review the backup and change before continuing.'
        : prop.requiresStoppedServer ? 'Applies while the server is stopped.' : '';
      if (impact) card.append(el('p', 'agent-impact', impact));
      const approve = () => submit('approve', prop, stop);
      const options = () => {
        actions.replaceChildren(
          button('approve', destructive ? 'Review removal' : stop ? 'Stop, Apply & Restart' : 'Approve & Apply', locked,
            destructive ? confirmRemoval : approve, destructive ? 'button-stop' : 'button-primary'),
          button('reject', 'Dismiss', locked, () => submit('reject', prop)));
      };
      const confirmRemoval = () => {
        const cancel = button('back', 'Go back', false, () => { options(); actions.firstElementChild.focus(); });
        actions.replaceChildren(button('confirm', wipe ? 'Confirm map wipe' : 'Confirm removal', locked, approve, 'button-stop'), cancel);
        cancel.focus();
      };
      options();
    } else {
      if (prop.resultMessage) card.append(el('p', 'agent-result', prop.resultMessage));
      if (prop.status === 'applied' && !prop.archived && !foreign && prop.undoLabel && !server?.group) {
        const undo = button('undo', prop.undoLabel, locked || running || !!server?.processAlive, () => submit('undo', prop));
        if (running || server?.processAlive) undo.dataset.hint = 'Stop the server first. Undo refuses to overwrite new progress.';
        actions.append(undo);
      }
      if (prop.backupId && !foreign && server) actions.append(button('backups', 'Review backups', blocked, backups));
    }
    if (actions.childElementCount) card.append(actions);
    return card;
  }
  function triageReport(message) {
    const section = el('section', 'agent-triage-report');
    const heading = el('strong', '', 'Local readings · Read-only');
    if (!message.archived && Number.isFinite(message.timestamp)) {
      const at = new Date(message.timestamp);
      if (Number.isFinite(at.valueOf())) {
        const time = el('time', '', at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }));
        time.dateTime = at.toISOString();
        heading.append(time);
      }
    }
    const list = el('dl');
    for (const item of message.triage.slice(0, 4)) {
      const cell = el('div', item.attention ? 'has-signal' : '');
      cell.append(el('dt', '', item.label), el('dd', '', item.value));
      list.append(cell);
    }
    section.append(heading, list);
    return section;
  }
  window.seedEngineerReview = Object.freeze({ proposalCard, triageReport });
})();
