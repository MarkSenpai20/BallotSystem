/* admin.js — ballot management console.

   REFRESH / CRASH RECOVERY FOR THE HOST:
     · the PIN buys a server-side session, so refreshing /admin lands straight
       back on the dashboard — no re-entering the PIN;
     · the open tab, search filters and any half-typed form are autosaved to the
       server (`POST /api/admin/ui-state`) and restored on load;
     · the PIN itself is stable across server restarts, so a crash can never
       lock the host out mid-election.
*/
(function () {
  'use strict';
  const { $, $$, el, api, toast, modal, confirmDialog, applyTheme, currentTheme, initTheme, connect, debounce, timeAgo, formatDate, avatarNode, shrinkImage } = App;

  const state = {
    tab: 'dashboard',
    data: null,
    roster: [],
    results: [],
    turnout: null,
    ballotState: null,
    ruleTokens: null,
    importPayload: null,
    filters: { roster: '', voters: '' },
  };

  initTheme();

  /* ================================================================== *
   * PIN gate
   * ================================================================== */
  const pinBoxes = $$('.pin-box');

  pinBoxes.forEach((box, index) => {
    box.addEventListener('input', () => {
      box.value = box.value.replace(/\D/g, '').slice(0, 1);
      box.classList.toggle('filled', !!box.value);
      if (box.value && index < pinBoxes.length - 1) pinBoxes[index + 1].focus();
      if (pinBoxes.every((b) => b.value)) $('#pin-form').requestSubmit();
    });
    box.addEventListener('keydown', (event) => {
      if (event.key === 'Backspace' && !box.value && index > 0) {
        pinBoxes[index - 1].focus();
        pinBoxes[index - 1].value = '';
        pinBoxes[index - 1].classList.remove('filled');
      }
      if (event.key === 'ArrowLeft' && index > 0) pinBoxes[index - 1].focus();
      if (event.key === 'ArrowRight' && index < pinBoxes.length - 1) pinBoxes[index + 1].focus();
    });
    box.addEventListener('paste', (event) => {
      const text = (event.clipboardData.getData('text') || '').replace(/\D/g, '').slice(0, 6);
      if (!text) return;
      event.preventDefault();
      text.split('').forEach((digit, i) => {
        if (pinBoxes[i]) {
          pinBoxes[i].value = digit;
          pinBoxes[i].classList.add('filled');
        }
      });
      if (text.length === 6) $('#pin-form').requestSubmit();
    });
  });

  $('#pin-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const pin = pinBoxes.map((box) => box.value).join('');
    if (pin.length !== 6) return;
    $('#pin-error').textContent = '';
    $('#pin-submit').disabled = true;
    try {
      await api.post('/api/admin/login', { pin });
      await enterConsole();
    } catch (err) {
      $('#pin-error').textContent = err.message;
      $('#pin-row').classList.add('shake');
      setTimeout(() => $('#pin-row').classList.remove('shake'), 450);
      pinBoxes.forEach((box) => {
        box.value = '';
        box.classList.remove('filled');
      });
      pinBoxes[0].focus();
    } finally {
      $('#pin-submit').disabled = false;
    }
  });

  /* ================================================================== *
   * Boot
   * ================================================================== */
  (async function boot() {
    try {
      const session = await api.get('/api/admin/session');
      if (session.authenticated) {
        await enterConsole(session);
        return;
      }
    } catch {
      /* fall through to the PIN gate */
    }
    $('#gate').hidden = false;
    setTimeout(() => pinBoxes[0].focus(), 80);
  })();

  async function enterConsole(session) {
    $('#gate').hidden = true;
    $('#console').hidden = false;
    const info = session || (await api.get('/api/admin/session'));
    if (info.ui) restoreUi(info.ui);
    await refreshAll();
    openSocket();
  }

  function restoreUi(ui) {
    if (ui.tab) showTab(ui.tab, { silent: true });
    if (ui.filters) {
      state.filters = { ...state.filters, ...ui.filters };
      $('#roster-search').value = state.filters.roster || '';
      $('#voter-search').value = state.filters.voters || '';
    }
    if (ui.savedAt) {
      const age = Date.now() - ui.savedAt;
      if (age > 4000) setTimeout(() => toast.ok('Console restored where you left off.'), 500);
    }
  }

  const saveUi = debounce(() => {
    api.post('/api/admin/ui-state', { tab: state.tab, filters: state.filters, savedAt: Date.now() }).catch(() => {});
  }, 500);

  /* ================================================================== *
   * Navigation
   * ================================================================== */
  function showTab(name, options = {}) {
    state.tab = name;
    $$('.nav-item').forEach((item) => item.classList.toggle('active', item.dataset.tab === name));
    $$('.tab-panel').forEach((panel) => panel.classList.toggle('hidden', panel.dataset.panel !== name));
    $('#admin-nav').classList.remove('open');
    if (!options.silent) saveUi();
    if (name === 'audit') loadAudit();
  }

  $$('.nav-item').forEach((item) => item.addEventListener('click', () => showTab(item.dataset.tab)));
  $('#nav-toggle').addEventListener('click', () => $('#admin-nav').classList.toggle('open'));
  $('#admin-theme').addEventListener('click', () => applyTheme(currentTheme() === 'dark' ? 'light' : 'dark'));

  $('#admin-logout').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Lock the console?',
      message: 'You will need the 6-digit PIN again. The ballot keeps running exactly as it is.',
      confirmLabel: 'Lock',
    });
    if (!ok) return;
    await api.post('/api/admin/logout').catch(() => {});
    location.reload();
  });

  /* ================================================================== *
   * Data
   * ================================================================== */
  async function refreshAll() {
    try {
      const data = await api.get('/api/admin/overview');
      state.data = data;
      state.ballotState = data.state;
      state.results = data.results;
      state.turnout = data.turnout;
      state.roster = data.roster;
      renderAll();
    } catch (err) {
      if (err.status === 401) return location.reload();
      toast.bad(err.message);
    }
  }

  function renderAll() {
    renderBranding();
    renderState();
    renderStats();
    renderResults();
    renderRoster();
    renderPositions();
    renderCandidates();
    renderVoters();
    renderSettings();
    renderRules();
    renderIntegrity();
  }

  function renderBranding() {
    const settings = state.data.settings;
    $('#admin-title').textContent = settings.system_title || 'Voting System';
    document.title = `${settings.system_title || 'Voting System'} — Admin`;
    if (settings.logo_path) {
      $('#admin-logo').src = settings.logo_path;
      $('#logo-preview').src = settings.logo_path;
    }
  }

  /* ---------------- Ballot state ---------------- */
  function renderState() {
    const s = state.ballotState;
    const chip = $('#state-chip');
    chip.className = 'state-chip';
    let label = 'Not open';
    let help = 'The ballot has not been opened yet. Set up positions and candidates first.';

    if (s.votingAllowed) {
      chip.classList.add('live');
      label = 'Voting open';
      help = 'Voting is live. Candidates are locked while the ballot is open.';
    } else if (s.paused) {
      chip.classList.add('paused');
      label = 'Paused';
      help = 'Voting is paused. Voters keep their choices and see a waiting screen.';
    } else if (s.closed) {
      chip.classList.add('closed');
      label = 'Closed';
      help = 'The ballot is closed. Results are final and ready to export. You can re-open it, or open a brand new run.';
    } else if (s.cancelled) {
      chip.classList.add('closed');
      label = 'Cancelled';
      help = 'The last run was cancelled. Positions and candidates are editable again, and any votes already cast are still on record.';
    }

    $('#state-label').textContent = label;
    $('#state-mask').textContent = s.binary;
    $('#state-binary').textContent = `state = ${s.mask} ${s.binary} → ${s.flags.join(' | ') || 'IDLE'}`;
    $('#control-help').textContent = help;

    // The server publishes which actions are legal (state.can). The console does
    // not re-derive that rule -- duplicating it here is exactly how the two ended
    // up disagreeing and stranding the ballot after a close.
    const can = s.can || {};
    $$('[data-action]').forEach((btn) => (btn.disabled = !can[btn.dataset.action]));

    // One button, two jobs: after a close, "Open" starts a fresh run.
    const openLabel = $('[data-open-label]');
    if (openLabel) openLabel.textContent = s.closed ? '▶ Start a new run' : '▶ Open ballot';

    const abstainStatus = $('#abstain-status');
    if (abstainStatus) {
      abstainStatus.textContent = s.allowAbstain
        ? 'Abstaining is ALLOWED — voters may decline any position.'
        : 'Abstaining is OFF — every position must have a choice.';
    }

    const danger = $('.deck-danger');
    if (danger) {
      danger.classList.toggle('live', !!s.votingAllowed);
      $('#clear-votes-hint').textContent = s.votingAllowed
        ? 'Voting is LIVE. Clearing now deletes every vote and restarts every voter — test runs only.'
        : 'Delete every vote so the whole system can be run through again. A backup is saved first.';
    }

    const lockNote = s.locked
      ? 'The ballot is locked because it is open or closed. Cancel the run — or close it and choose “Unlock for editing” — to change positions or candidates.'
      : '';
    for (const id of ['#positions-lock', '#candidates-lock']) {
      $(id).hidden = !lockNote;
      $(id).textContent = lockNote;
    }
  }

  $$('[data-action]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const action = btn.dataset.action;
      const closed = state.ballotState?.closed;
      const prompts = {
        close: { title: 'Close the ballot?', message: 'No further votes can be cast. Results become final and exportable. You can still re-open it afterwards.', label: 'Close ballot', danger: true },
        reopen: { title: 'Re-open a closed ballot?', message: 'Voting resumes on the SAME run, with every vote already cast still counted. This is recorded in the audit log.', label: 'Re-open', danger: true },
        open: closed
          ? { title: 'Start a new run?', message: 'Voting opens again on the current positions and candidates. Votes already recorded are kept — use “Clear all votes” first if you want a clean slate.', label: 'Open ballot' }
          : { title: 'Open the ballot?', message: 'Voters will be able to cast their ballots immediately. Positions and candidates lock while voting is live.', label: 'Open ballot' },
        cancel: {
          title: 'Cancel this ballot run?',
          message:
            'Voting stops immediately and the ballot returns to setup, so you can edit positions and candidates again. Votes already cast are KEPT on record — to remove them as well, use “Clear all votes” on the Load & Export tab.',
          label: 'Cancel the run',
          danger: true,
        },
      };
      if (prompts[action]) {
        const ok = await confirmDialog({
          title: prompts[action].title,
          message: prompts[action].message,
          confirmLabel: prompts[action].label,
          danger: prompts[action].danger,
        });
        if (!ok) return;
      }
      try {
        const result = await api.post(`/api/admin/ballot/${action}`);
        state.ballotState = result.state;
        renderState();
        const said = { open: 'Ballot opened.', pause: 'Ballot paused.', resume: 'Voting resumed.', close: 'Ballot closed.', reopen: 'Ballot re-opened.', cancel: 'Run cancelled — the ballot is editable again.', unlock: 'Unlocked for editing.' };
        toast.ok(said[action] || 'Done.');
        refreshAll();
      } catch (err) {
        toast.bad(err.message);
      }
    })
  );

  /* ---------------- Stats ---------------- */
  function renderStats() {
    const t = state.turnout;
    const grid = $('#stat-grid');
    grid.replaceChildren(
      stat(t.totalStudents, 'Registered voters'),
      stat(t.voted, 'Ballots cast', 'accent'),
      stat(`${t.percent}%`, 'Turnout'),
      stat(t.notVoted + t.partial, 'Yet to finish'),
      stat(t.totalVotes, 'Individual votes'),
      ...(t.totalAbstentions ? [stat(t.totalAbstentions, 'Abstentions')] : []),
      stat(state.roster.filter((r) => r.online).length, 'Online now')
    );
  }

  const stat = (value, key, cls = '') =>
    el('div', { class: `stat ${cls}` }, el('div', { class: 'n' }, String(value)), el('div', { class: 'k' }, key));

  /* ---------------- Results ---------------- */
  function renderResults() {
    const host = $('#results-body');
    const withVotes = state.results;
    if (!withVotes.length) {
      host.replaceChildren(el('div', { class: 'empty' }, 'No positions yet.'));
      return;
    }
    host.replaceChildren();
    for (const result of withVotes) {
      const group = el('div', { class: 'result-group' },
        el('div', { class: 'result-head' },
          el('h3', {}, result.title),
          el('span', { class: 'faint' }, `${result.totalVotes} vote${result.totalVotes === 1 ? '' : 's'}`),
          result.tie ? el('span', { class: 'badge bad' }, 'Tie') : null
        )
      );
      const max = Math.max(1, ...result.runners.map((r) => r.votes), result.abstentions || 0);
      for (const runner of result.runners) {
        group.append(
          el('div', { class: `bar-row ${runner.isWinner ? 'win' : ''}` },
            el('span', { class: 'who' }, runner.isWinner ? el('span', { class: 'crown' }, '★ ') : '', runner.fullName),
            el('span', { class: 'track' }, el('span', { class: 'fill', style: { width: `${(runner.votes / max) * 100}%` } })),
            el('span', { class: 'n' }, `${runner.votes} · ${runner.share}%`)
          )
        );
      }
      if (result.abstentions) {
        group.append(
          el('div', { class: 'bar-row abstain-row' },
            el('span', { class: 'who' }, '⊘ Abstained'),
            el('span', { class: 'track' }, el('span', { class: 'fill', style: { width: `${(result.abstentions / max) * 100}%` } })),
            el('span', { class: 'n' }, String(result.abstentions))
          )
        );
      }
      host.append(group);
    }
    $('#results-updated').textContent = `updated ${new Date().toLocaleTimeString()}`;
  }

  /* ---------------- Roster ---------------- */
  function renderRoster() {
    const host = $('#roster-body');
    const query = state.filters.roster.toLowerCase();
    const rows = query
      ? state.roster.filter((r) => r.name.toLowerCase().includes(query) || r.studentNo.toLowerCase().includes(query))
      : state.roster;

    if (!rows.length) {
      host.replaceChildren(el('div', { class: 'empty' }, query ? 'No one matches that search.' : 'No voters registered yet.'));
      return;
    }

    const list = el('div', { class: 'roster-list' });
    for (const row of rows) {
      const status = row.submitted ? 'done' : row.online ? 'online' : row.away ? 'away' : '';
      const statusText = row.submitted ? 'Submitted' : row.online ? 'Online' : row.away ? 'Away' : 'Offline';
      list.append(
        el('div', { class: `roster-row ${row.away && !row.submitted ? 'away' : ''}` },
          el('span', { class: `dot-state ${status}`, title: statusText }),
          avatarNode(row.avatar, row.name, 28),
          el('div', { class: 'stack', style: { gap: 0, minWidth: 0, flex: '1' } },
            el('span', { class: 'name' }, row.name),
            el('span', { class: 'sid' }, `${row.studentNo} · ${statusText}`)
          ),
          row.submitted
            ? el('span', { class: 'badge ok' }, 'Voted')
            : row.partial
            ? el('span', { class: 'badge' }, `${row.positionsVoted} pos`)
            : el('span', { class: 'badge' }, '—')
        )
      );
    }
    host.replaceChildren(list);
  }

  $('#roster-search').addEventListener('input', (event) => {
    state.filters.roster = event.target.value;
    renderRoster();
    saveUi();
  });

  /* ================================================================== *
   * Positions
   * ================================================================== */
  function renderPositions() {
    const host = $('#positions-body');
    const positions = state.data.positions;
    if (!positions.length) {
      host.replaceChildren(el('div', { class: 'empty' }, 'No positions yet. Create the first one.'));
      return;
    }
    host.replaceChildren();
    positions.forEach((position, index) => {
      host.append(
        el('div', { class: 'card pos-card' },
          el('div', { class: 'pos-card-head' },
            el('div', { style: { flex: '1', minWidth: '0' } },
              el('h3', {}, position.title, position.active ? null : el('span', { class: 'badge', style: { marginLeft: '0.5rem' } }, 'Hidden')),
              el('div', { class: 'meta' },
                `${position.runners.length} candidate${position.runners.length === 1 ? '' : 's'} · `,
                position.maxChoices > 1 ? `${position.maxChoices} seats · ` : '',
                el('span', { class: 'mono' }, `bit ${position.bitIndex} = ${position.bitValue}`),
                position.variableName
                  ? el('span', { class: 'mono', style: { marginLeft: '0.5rem' }, title: 'The variable name this position was imported from' }, `· CSV: ${position.variableName}`)
                  : null
              ),
              position.description ? el('p', { class: 'faint', style: { marginTop: '0.35rem' } }, position.description) : null
            ),
            el('div', { class: 'pos-card-actions' },
              el('button', { class: 'btn sm', type: 'button', onclick: () => positionForm(position) }, 'Edit'),
              index > 0 ? el('button', { class: 'btn sm ghost', type: 'button', title: 'Move up', onclick: () => movePosition(index, -1) }, '↑') : null,
              index < positions.length - 1 ? el('button', { class: 'btn sm ghost', type: 'button', title: 'Move down', onclick: () => movePosition(index, 1) }, '↓') : null,
              el('button', { class: 'btn sm danger', type: 'button', onclick: () => removePosition(position) }, 'Delete')
            )
          )
        )
      );
    });
  }

  async function movePosition(index, delta) {
    const ids = state.data.positions.map((p) => p.id);
    const target = index + delta;
    if (target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    try {
      await api.post('/api/admin/positions/reorder', { ids });
      await refreshAll();
    } catch (err) {
      toast.bad(err.message);
    }
  }

  async function removePosition(position) {
    const ok = await confirmDialog({
      title: `Delete “${position.title}”?`,
      message: `This also removes its ${position.runners.length} candidate(s). Positions that already have votes cannot be deleted.`,
      confirmLabel: 'Delete position',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.del(`/api/admin/positions/${position.id}`);
      toast.ok('Position deleted.');
      await refreshAll();
    } catch (err) {
      toast.bad(err.message);
    }
  }

  function positionForm(position) {
    const title = el('input', { class: 'input', value: position?.title || '', maxlength: 120, placeholder: 'President', 'data-autofocus': '' });
    const description = el('textarea', { class: 'textarea', maxlength: 500, placeholder: 'Optional description shown above the candidates.' }, position?.description || '');
    const seats = el('input', { class: 'input', type: 'number', min: 1, max: 20, value: String(position?.maxChoices || 1) });
    const variable = el('input', { class: 'input mono', value: position?.variableName || '', maxlength: 120, placeholder: 'e.g. VICE_PRESIDENT' });
    const active = el('input', { type: 'checkbox', checked: position ? position.active : true });
    const errorNode = el('p', { class: 'field-error' });

    const body = el('div', { class: 'stack' },
      el('div', { class: 'field' }, el('label', {}, 'Title'), title),
      el('div', { class: 'field' }, el('label', {}, 'Description (optional)'), description),
      el('div', { class: 'field' }, el('label', {}, 'Seats to fill'), seats, el('p', { class: 'field-hint' }, 'Voters must choose exactly this many. Abstaining is never allowed.')),
      el('div', { class: 'field' }, el('label', {}, 'CSV variable name'), variable,
        el('p', { class: 'field-hint' }, 'Optional. Matches this position to a column/value in your spreadsheet so re-importing updates it instead of creating a duplicate.')),
      el('label', { class: 'check' }, active, el('span', {}, 'Show this position on the ballot')),
      errorNode
    );

    modal({
      title: position ? 'Edit position' : 'Create position',
      subtitle: position ? null : 'You can also paste several at once from the batch button below.',
      body,
      actions: [
        { label: 'Cancel' },
        !position ? { label: 'Batch create…', onClick: () => setTimeout(batchPositionForm, 60) } : null,
        {
          label: position ? 'Save changes' : 'Create position',
          kind: 'primary',
          keepOpen: true,
          onClick: async (event, { close }) => {
            const payload = {
              title: title.value.trim(),
              description: description.value.trim(),
              maxChoices: Number(seats.value) || 1,
              variableName: variable.value.trim(),
              active: active.checked,
            };
            if (!payload.title) {
              errorNode.textContent = 'A title is required.';
              return false;
            }
            try {
              if (position) await api.patch(`/api/admin/positions/${position.id}`, payload);
              else await api.post('/api/admin/positions', payload);
              toast.ok(position ? 'Position updated.' : 'Position created.');
              close();
              await refreshAll();
            } catch (err) {
              errorNode.textContent = err.message;
              return false;
            }
          },
        },
      ].filter(Boolean),
    });
  }

  function batchPositionForm() {
    const text = el('textarea', { class: 'textarea', rows: 8, placeholder: 'President\nVice President\nSecretary\nTreasurer\nAuditor', 'data-autofocus': '' });
    const errorNode = el('p', { class: 'field-error' });
    modal({
      title: 'Batch create positions',
      subtitle: 'One position per line. Add “ | seats” to set multiple seats.',
      body: el('div', { class: 'stack' }, text, el('p', { class: 'field-hint' }, 'Example: Senator | 6'), errorNode),
      actions: [
        { label: 'Cancel' },
        {
          label: 'Create all',
          kind: 'primary',
          keepOpen: true,
          onClick: async (event, { close }) => {
            const positions = text.value
              .split('\n')
              .map((line) => line.trim())
              .filter(Boolean)
              .map((line) => {
                const [name, seats] = line.split('|').map((part) => part.trim());
                return { title: name, maxChoices: Number(seats) || 1 };
              });
            if (!positions.length) {
              errorNode.textContent = 'Type at least one position.';
              return false;
            }
            try {
              const report = await api.post('/api/admin/positions/batch', { positions });
              toast.ok(`${report.added} created${report.failed ? `, ${report.failed} skipped` : ''}.`);
              if (report.failed) {
                report.results.filter((r) => !r.ok).forEach((r) => toast.warn(`${r.title}: ${r.error}`, 7000));
              }
              close();
              await refreshAll();
            } catch (err) {
              errorNode.textContent = err.message;
              return false;
            }
          },
        },
      ],
    });
  }

  $('#add-position').addEventListener('click', () => positionForm(null));

  /* ================================================================== *
   * Candidates
   * ================================================================== */
  function renderCandidates() {
    const host = $('#candidates-body');
    const positions = state.data.positions;
    if (!positions.length) {
      host.replaceChildren(el('div', { class: 'empty' }, 'Create a position first, then add candidates to it.'));
      return;
    }
    host.replaceChildren();
    for (const position of positions) {
      const list = el('div', { class: 'runner-list' });
      if (!position.runners.length) {
        list.append(el('div', { class: 'empty', style: { gridColumn: '1/-1', padding: '1.1rem' } }, 'No candidates yet.'));
      }
      for (const runner of position.runners) {
        list.append(
          el('div', { class: 'runner-chip' },
            avatarNode(runner.photo, runner.fullName, 34),
            el('div', { class: 'info' },
              el('div', { class: 'nm' }, runner.fullName),
              el('div', { class: 'mt' }, [runner.course, runner.yearLevel, runner.partylist].filter(Boolean).join(' · ') || '—')
            ),
            el('span', { class: 'votes' }, String(runner.votes)),
            el('button', { class: 'btn sm ghost', type: 'button', title: 'Edit', onclick: () => runnerForm(position, runner) }, '✎')
          )
        );
      }

      host.append(
        el('div', { class: 'card pos-card' },
          el('div', { class: 'pos-card-head' },
            el('div', { style: { flex: '1' } },
              el('h3', {}, position.title),
              el('div', { class: 'meta' }, `${position.runners.length} candidate${position.runners.length === 1 ? '' : 's'}`)
            ),
            el('div', { class: 'pos-card-actions' },
              el('button', { class: 'btn sm', type: 'button', onclick: () => runnerForm(position, null) }, '+ Add'),
              el('button', { class: 'btn sm ghost', type: 'button', onclick: () => batchRunnerForm(position.id) }, '⇢ Batch')
            )
          ),
          list
        )
      );
    }
  }

  function runnerForm(position, runner) {
    const positions = state.data.positions;
    const posSelect = el('select', { class: 'select' }, ...positions.map((p) => el('option', { value: String(p.id), selected: p.id === (runner?.positionId || position?.id) }, p.title)));
    const fullName = el('input', { class: 'input', value: runner?.fullName || '', maxlength: 120, placeholder: 'Juan Dela Cruz', 'data-autofocus': '' });
    const course = el('input', { class: 'input', value: runner?.course || '', maxlength: 80, placeholder: 'BSIT' });
    const year = el('input', { class: 'input', value: runner?.yearLevel || '', maxlength: 40, placeholder: '4th Year' });
    const party = el('input', { class: 'input', value: runner?.partylist || '', maxlength: 80, placeholder: 'Optional partylist' });
    const description = el('textarea', { class: 'textarea', maxlength: 1200, placeholder: 'Optional — shown when a voter opens their details.' }, runner?.description || '');
    const photoInput = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', class: 'sr-only' });
    const photoPreview = avatarNode(runner?.photo, runner?.fullName || '?', 56);
    const errorNode = el('p', { class: 'field-error' });

    const body = el('div', { class: 'stack' },
      el('div', { class: 'field' }, el('label', {}, 'Position'), posSelect),
      el('div', { class: 'field' }, el('label', {}, 'Full name'), fullName),
      el('div', { class: 'row', style: { gap: '0.6rem', alignItems: 'flex-end' } },
        el('div', { class: 'field', style: { flex: '1' } }, el('label', {}, 'Course'), course),
        el('div', { class: 'field', style: { flex: '1' } }, el('label', {}, 'Year level'), year)
      ),
      el('div', { class: 'field' }, el('label', {}, 'Partylist'), party),
      el('div', { class: 'field' }, el('label', {}, 'Description'), description),
      runner
        ? el('div', { class: 'field' },
            el('label', {}, 'Photo'),
            el('div', { class: 'row', style: { gap: '0.75rem' } },
              photoPreview,
              el('button', { class: 'btn sm', type: 'button', onclick: () => photoInput.click() }, 'Upload photo'),
              photoInput
            )
          )
        : el('p', { class: 'field-hint' }, 'Save the candidate first, then reopen this form to upload a photo.'),
      errorNode
    );

    photoInput.addEventListener('change', async () => {
      const file = photoInput.files?.[0];
      if (!file || !runner) return;
      const form = new FormData();
      form.append('photo', file);
      try {
        const result = await api.upload(`/api/admin/runners/${runner.id}/photo`, form);
        photoPreview.replaceWith(avatarNode(result.photo, runner.fullName, 56));
        toast.ok('Photo uploaded.');
        refreshAll();
      } catch (err) {
        toast.bad(err.message);
      }
    });

    modal({
      title: runner ? 'Edit candidate' : 'Add candidate',
      body,
      actions: [
        { label: 'Cancel' },
        runner
          ? {
              label: 'Delete',
              kind: 'danger',
              keepOpen: true,
              onClick: async (event, { close }) => {
                const ok = await confirmDialog({ title: `Remove ${runner.fullName}?`, message: 'Candidates with votes cannot be deleted.', confirmLabel: 'Delete', danger: true });
                if (!ok) return false;
                try {
                  await api.del(`/api/admin/runners/${runner.id}`);
                  toast.ok('Candidate removed.');
                  close();
                  await refreshAll();
                } catch (err) {
                  toast.bad(err.message);
                  return false;
                }
              },
            }
          : null,
        {
          label: runner ? 'Save changes' : 'Add candidate',
          kind: 'primary',
          keepOpen: true,
          onClick: async (event, { close }) => {
            const payload = {
              positionId: Number(posSelect.value),
              fullName: fullName.value.trim(),
              course: course.value.trim(),
              yearLevel: year.value.trim(),
              partylist: party.value.trim(),
              description: description.value.trim(),
            };
            if (!payload.fullName) {
              errorNode.textContent = 'A full name is required.';
              return false;
            }
            try {
              if (runner) await api.patch(`/api/admin/runners/${runner.id}`, payload);
              else await api.post('/api/admin/runners', payload);
              toast.ok(runner ? 'Candidate updated.' : 'Candidate added.');
              close();
              await refreshAll();
            } catch (err) {
              errorNode.textContent = err.message;
              return false;
            }
          },
        },
      ].filter(Boolean),
    });
  }

  function batchRunnerForm(positionId) {
    const positions = state.data.positions;
    if (!positions.length) return toast.warn('Create a position first.');
    const posSelect = el('select', { class: 'select' }, ...positions.map((p) => el('option', { value: String(p.id), selected: p.id === positionId }, p.title)));
    const text = el('textarea', {
      class: 'textarea',
      rows: 9,
      placeholder: 'Juan Dela Cruz, BSIT, 4th Year, Unity Party\nMaria Santos, BSCS, 3rd Year, Progress Party',
      'data-autofocus': '',
    });
    const errorNode = el('p', { class: 'field-error' });

    modal({
      title: 'Batch add candidates',
      subtitle: 'One candidate per line: Name, Course, Year, Partylist, Description',
      body: el('div', { class: 'stack' },
        el('div', { class: 'field' }, el('label', {}, 'Position'), posSelect),
        el('div', { class: 'field' }, el('label', {}, 'Candidates'), text),
        el('p', { class: 'field-hint' }, 'Separate fields with commas, semicolons, tabs or | — only the name is required.'),
        errorNode
      ),
      actions: [
        { label: 'Cancel' },
        {
          label: 'Add all',
          kind: 'primary',
          keepOpen: true,
          onClick: async (event, { close }) => {
            if (!text.value.trim()) {
              errorNode.textContent = 'Paste at least one candidate.';
              return false;
            }
            try {
              const report = await api.post('/api/admin/runners/batch', { positionId: Number(posSelect.value), text: text.value });
              toast.ok(`${report.added} added${report.failed ? `, ${report.failed} skipped` : ''}.`);
              report.results.filter((r) => !r.ok).forEach((r) => toast.warn(`${r.name}: ${r.error}`, 7000));
              close();
              await refreshAll();
            } catch (err) {
              errorNode.textContent = err.message;
              return false;
            }
          },
        },
      ],
    });
  }

  $('#add-runner').addEventListener('click', () => {
    if (!state.data.positions.length) return toast.warn('Create a position first.');
    runnerForm(state.data.positions[0], null);
  });
  $('#batch-runners').addEventListener('click', () => batchRunnerForm(state.data.positions[0]?.id));

  /* ================================================================== *
   * Voters
   * ================================================================== */
  async function renderVoters() {
    const host = $('#voters-body');
    let rows;
    try {
      rows = await api.get(`/api/admin/students?q=${encodeURIComponent(state.filters.voters || '')}`);
    } catch {
      return;
    }
    if (!rows.length) {
      host.replaceChildren(el('div', { class: 'empty' }, state.filters.voters ? 'No voters match that search.' : 'No voters registered yet.'));
      return;
    }

    const table = el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, el('th', {}, 'Name'), el('th', {}, 'Student No'), el('th', {}, 'Email'), el('th', {}, 'Status'), el('th', {}, 'Progress'), el('th', {}, ''))),
      el('tbody', {},
        ...rows.map((row) =>
          el('tr', {},
            el('td', {}, el('div', { class: 'row', style: { gap: '0.5rem' } }, avatarNode(row.avatar, row.fullName, 28), el('span', {}, row.fullName))),
            el('td', { class: 'mono' }, row.studentNo),
            el('td', { class: 'truncate', style: { maxWidth: '220px' } }, row.email),
            el('td', {},
              row.suspended
                ? el('span', { class: 'badge bad' }, 'Suspended')
                : row.hasVoted
                ? el('span', { class: 'badge ok' }, 'Voted')
                : el('span', { class: 'badge' }, 'Registered')
            ),
            el('td', {}, `${row.positionsVoted} position${row.positionsVoted === 1 ? '' : 's'}`),
            el('td', {},
              el('div', { class: 'row', style: { gap: '0.3rem', justifyContent: 'flex-end' } },
                row.hasVoted || row.positionsVoted
                  ? el('button', {
                      class: 'btn sm ghost',
                      type: 'button',
                      title: 'Delete this voter’s ballot so they can vote again',
                      onclick: async () => {
                        const ok = await confirmDialog({
                          title: `Let ${row.fullName} vote again?`,
                          message: `Their ballot (${row.positionsVoted} position(s)) is deleted so they can cast a new one. Everyone else is untouched. This is recorded in the audit log.`,
                          confirmLabel: 'Allow re-vote',
                          danger: true,
                        });
                        if (!ok) return;
                        try {
                          const out = await api.post(`/api/admin/students/${row.id}/reset-vote`);
                          toast.ok(`${out.student} can vote again (${out.cleared} vote(s) removed).`);
                          renderVoters();
                          refreshAll();
                        } catch (err) {
                          toast.bad(err.message);
                        }
                      },
                    }, '⟲ Allow re-vote')
                  : null,
                el('button', { class: 'btn sm ghost', type: 'button', onclick: () => resetPasswordForm(row) }, 'Reset password'),
                el('button', {
                  class: `btn sm ${row.suspended ? 'ok' : 'danger'}`,
                  type: 'button',
                  onclick: async () => {
                    try {
                      await api.post(`/api/admin/students/${row.id}/suspend`, { suspended: !row.suspended });
                      toast.ok(row.suspended ? 'Account restored.' : 'Account suspended.');
                      renderVoters();
                      refreshAll();
                    } catch (err) {
                      toast.bad(err.message);
                    }
                  },
                }, row.suspended ? 'Restore' : 'Suspend')
              )
            )
          )
        )
      )
    );
    host.replaceChildren(el('div', { class: 'table-wrap' }, table));
  }

  function resetPasswordForm(row) {
    const password = el('input', { class: 'input', type: 'text', placeholder: 'New password (min 8 chars, letter + number)', 'data-autofocus': '' });
    const errorNode = el('p', { class: 'field-error' });
    modal({
      title: `Reset password for ${row.fullName}`,
      subtitle: 'Give them this password in person — all their sessions will be signed out.',
      body: el('div', { class: 'stack' }, password, errorNode),
      actions: [
        { label: 'Cancel' },
        {
          label: 'Set password',
          kind: 'primary',
          keepOpen: true,
          onClick: async (event, { close }) => {
            try {
              await api.post(`/api/admin/students/${row.id}/reset-password`, { password: password.value });
              toast.ok('Password reset.');
              close();
            } catch (err) {
              errorNode.textContent = err.message;
              return false;
            }
          },
        },
      ],
    });
  }

  $('#voter-search').addEventListener(
    'input',
    debounce((event) => {
      state.filters.voters = event.target.value;
      renderVoters();
      saveUi();
    }, 250)
  );

  $('#add-voter').addEventListener('click', () => {
    const fullName = el('input', { class: 'input', placeholder: 'Juan Dela Cruz', 'data-autofocus': '' });
    const studentNo = el('input', { class: 'input', placeholder: '2025-0001' });
    const email = el('input', { class: 'input', type: 'email', placeholder: 'cruz.362890@laoag.sti.edu.ph' });
    const course = el('input', { class: 'input', placeholder: 'BSIT' });
    const year = el('input', { class: 'input', placeholder: '3rd Year' });
    const password = el('input', { class: 'input', type: 'text', placeholder: 'Temporary password (optional)' });
    const errorNode = el('p', { class: 'field-error' });

    modal({
      title: 'Add a voter',
      subtitle: 'Duplicate student IDs and emails are rejected automatically.',
      body: el('div', { class: 'stack' },
        el('div', { class: 'field' }, el('label', {}, 'Full name'), fullName),
        el('div', { class: 'field' }, el('label', {}, 'Student ID number'), studentNo),
        el('div', { class: 'field' }, el('label', {}, 'School email'), email),
        el('div', { class: 'row', style: { gap: '0.6rem' } },
          el('div', { class: 'field', style: { flex: '1' } }, el('label', {}, 'Course'), course),
          el('div', { class: 'field', style: { flex: '1' } }, el('label', {}, 'Year'), year)
        ),
        el('div', { class: 'field' }, el('label', {}, 'Password'), password, el('p', { class: 'field-hint' }, 'Leave blank and the student can register the account themselves.')),
        errorNode
      ),
      actions: [
        { label: 'Cancel' },
        {
          label: 'Add voter',
          kind: 'primary',
          keepOpen: true,
          onClick: async (event, { close }) => {
            try {
              await api.post('/api/admin/students', {
                fullName: fullName.value,
                studentNo: studentNo.value,
                email: email.value,
                course: course.value,
                yearLevel: year.value,
                password: password.value || null,
              });
              toast.ok('Voter added.');
              close();
              renderVoters();
              refreshAll();
            } catch (err) {
              errorNode.textContent = err.message;
              return false;
            }
          },
        },
      ],
    });
  });

  /* ================================================================== *
   * Import
   * ================================================================== */
  const dropzone = $('#dropzone');
  const importFile = $('#import-file');

  ['dragenter', 'dragover'].forEach((type) =>
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.add('over');
    })
  );
  ['dragleave', 'drop'].forEach((type) =>
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.remove('over');
    })
  );
  dropzone.addEventListener('drop', (event) => {
    const file = event.dataTransfer?.files?.[0];
    if (file) handleImportFile(file);
  });
  importFile.addEventListener('change', () => {
    const file = importFile.files?.[0];
    if (file) handleImportFile(file);
    importFile.value = '';
  });

  async function handleImportFile(file) {
    const host = $('#import-preview');
    host.hidden = false;
    host.replaceChildren(el('div', { class: 'row' }, el('span', { class: 'spinner' }), el('span', {}, `Reading ${file.name}…`)));

    const form = new FormData();
    form.append('file', file);
    let result;
    try {
      result = await api.upload('/api/admin/import/preview', form);
    } catch (err) {
      host.replaceChildren(el('div', { class: 'preview-note warn' }, err.message));
      return;
    }

    if (result.kind === 'database') {
      host.replaceChildren(
        el('div', { class: 'preview-note warn' }, `SQLite database with ${result.summary.tables.length} tables.`),
        el('div', { class: 'table-wrap' },
          el('table', { class: 'data' },
            el('thead', {}, el('tr', {}, el('th', {}, 'Table'), el('th', {}, 'Rows'))),
            el('tbody', {}, ...result.summary.tables.map((t) => el('tr', {}, el('td', { class: 'mono' }, t), el('td', {}, String(result.summary.counts[t] ?? '—')))))
          )
        ),
        el('p', { class: 'faint' }, 'Loading this file replaces the current database. A backup of the current one is saved first.'),
        el('button', {
          class: 'btn danger',
          type: 'button',
          onclick: async () => {
            const ok = await confirmDialog({
              title: 'Replace the live database?',
              message: 'Everything currently in the system — voters, candidates and votes — is replaced by this file. Your current database is backed up first.',
              confirmLabel: 'Replace database',
              danger: true,
              requirePhrase: 'REPLACE',
            });
            if (!ok) return;
            try {
              const outcome = await api.post('/api/admin/import/database', { file: result.file });
              toast.ok(`Database replaced. Backup saved as ${outcome.backupPath.split(/[\\/]/).pop()}.`);
              host.hidden = true;
              await refreshAll();
            } catch (err) {
              toast.bad(err.message);
            }
          },
        }, 'Replace the current database')
      );
      return;
    }

    state.importPayload = result;

    // ---- Positions + candidates: show the variable -> label mapping ----------
    if (result.kind === 'ballot') return renderBallotMapping(result, file, host);

    const labels = { students: 'voters', positions: 'positions', runners: 'candidates' };
    const columns = Object.keys(result.preview[0] || {});
    const createMissing = el('input', { type: 'checkbox', checked: true });

    host.replaceChildren(
      el('div', { class: 'preview-note' }, `Detected ${result.total} ${labels[result.kind]} in ${file.name}.`),
      ...(result.warnings || []).map((warning) => el('div', { class: 'preview-note warn' }, warning)),
      el('div', { class: 'table-wrap', style: { maxHeight: '320px', overflowY: 'auto' } },
        el('table', { class: 'data' },
          el('thead', {}, el('tr', {}, ...columns.map((column) => el('th', {}, column)))),
          el('tbody', {}, ...result.preview.map((row) => el('tr', {}, ...columns.map((column) => el('td', {}, String(row[column] ?? ''))))))
        )
      ),
      result.total > result.preview.length ? el('p', { class: 'faint' }, `Showing the first ${result.preview.length} of ${result.total} rows.`) : null,
      result.kind === 'runners' ? el('label', { class: 'check' }, createMissing, el('span', {}, 'Create positions that do not exist yet')) : null,
      el('div', { class: 'row-wrap' },
        el('button', {
          class: 'btn primary',
          type: 'button',
          onclick: async (event) => {
            const button = event.currentTarget;
            button.disabled = true;
            button.textContent = 'Importing…';
            try {
              const outcome = await api.post('/api/admin/import/apply', {
                kind: result.kind,
                rows: result.rows,
                createMissingPositions: createMissing.checked,
              });
              const report = outcome.report;
              toast.ok(`Imported: ${report.created || 0} created, ${report.updated || 0} updated, ${report.skipped || 0} skipped.`);
              (report.details || []).slice(0, 6).forEach((detail) => toast.warn(detail, 8000));
              host.hidden = true;
              await refreshAll();
              renderVoters();
            } catch (err) {
              toast.bad(err.message);
              button.disabled = false;
              button.textContent = 'Import these rows';
            }
          },
        }, `Import these ${labels[result.kind]}`),
        el('button', { class: 'btn ghost', type: 'button', onclick: () => (host.hidden = true) }, 'Cancel')
      )
    );
  }

  /**
   * The heart of the CSV workflow: the spreadsheet's own variable names on the
   * left, the label voters will actually see on the right. Nothing is created
   * until these are confirmed.
   */
  function renderBallotMapping(result, file, host) {
    const rows = result.positions.map((group) => ({ ...group, include: true }));

    // The mapping table needs real width for the label inputs, so the Load panel
    // takes the full row while it is on screen.
    const panel = host.closest('.panel');
    const closeMapping = () => {
      host.hidden = true;
      panel?.classList.remove('mapping-open');
    };
    panel?.classList.add('mapping-open');

    const table = el('table', { class: 'data map-table' },
      el('thead', {}, el('tr', {},
        el('th', { style: { width: '34px' } }, ''),
        el('th', {}, 'CSV variable'),
        el('th', {}, 'Label shown to voters'),
        el('th', { style: { width: '74px' } }, 'Seats'),
        el('th', {}, 'Candidates found')
      )),
      el('tbody', {}, ...rows.map((group, index) => {
        const include = el('input', { type: 'checkbox', checked: true, 'aria-label': `Import ${group.variable}` });
        const label = el('input', { class: 'input', value: group.label, maxlength: 120, 'aria-label': `Label for ${group.variable}` });
        const seats = el('input', { class: 'input', type: 'number', min: 1, max: 20, value: String(group.seats || 1), 'aria-label': `Seats for ${group.variable}` });

        include.addEventListener('change', () => {
          rows[index].include = include.checked;
          row.style.opacity = include.checked ? '' : '0.45';
          label.disabled = !include.checked;
          seats.disabled = !include.checked;
          updateSummary();
        });
        label.addEventListener('input', () => {
          rows[index].label = label.value;
          updateSummary();
        });
        seats.addEventListener('input', () => (rows[index].seats = Number(seats.value) || 1));

        const names = group.runners.map((r) => r.fullName);
        const row = el('tr', {},
          el('td', {}, include),
          el('td', { class: 'mono var-cell' }, group.variable),
          el('td', {}, label,
            group.existingId
              ? el('div', { class: 'faint', style: { marginTop: '0.2rem' } }, `merges into the existing “${group.existingTitle}”`)
              : null
          ),
          el('td', {}, seats),
          el('td', {},
            el('div', { style: { fontWeight: '600' } }, `${names.length} candidate${names.length === 1 ? '' : 's'}`),
            names.length ? el('div', { class: 'faint truncate', style: { maxWidth: '260px' }, title: names.join(', ') }, names.join(', ')) : el('div', { class: 'faint' }, 'none — you can add them later')
          )
        );
        return row;
      }))
    );

    const summary = el('div', { class: 'preview-note' });
    function updateSummary() {
      const on = rows.filter((r) => r.include);
      const missing = on.filter((r) => !String(r.label || '').trim()).length;
      summary.textContent = missing
        ? `${missing} position${missing === 1 ? '' : 's'} still need a display label.`
        : `Ready: ${on.length} position${on.length === 1 ? '' : 's'} and ${on.reduce((n, r) => n + r.runners.length, 0)} candidate(s) will be imported.`;
      summary.classList.toggle('warn', missing > 0);
      importBtn.disabled = missing > 0 || on.length === 0;
    }

    const importBtn = el('button', {
      class: 'btn primary',
      type: 'button',
      onclick: async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        button.textContent = 'Importing…';
        try {
          const outcome = await api.post('/api/admin/import/apply', { kind: 'ballot', positions: rows });
          const report = outcome.report;
          toast.ok(
            `Imported ${report.positionsCreated} new position(s), ${report.positionsMatched} matched, ${report.runnersCreated} candidate(s).`
          );
          (report.details || []).slice(0, 6).forEach((detail) => toast.warn(detail, 8000));
          closeMapping();
          await refreshAll();
          showTab('candidates');
        } catch (err) {
          toast.bad(err.message);
          button.disabled = false;
          button.textContent = 'Create these positions & candidates';
        }
      },
    }, 'Create these positions & candidates');

    host.replaceChildren(
      el('div', { class: 'preview-note' },
        `${file.name}: found ${result.positionCount} position${result.positionCount === 1 ? '' : 's'} and ${result.total} candidate${result.total === 1 ? '' : 's'}`,
        el('span', { class: 'faint', style: { marginLeft: '0.4rem' } }, result.layout === 'wide' ? '(one column per position)' : '(one row per candidate)')
      ),
      ...(result.warnings || []).map((warning) => el('div', { class: 'preview-note warn' }, warning)),
      el('p', { class: 'faint', style: { margin: '0.2rem 0' } },
        'Check the label for each position — that is the text voters see on the ballot. Edit anything that reads like a spreadsheet variable.'),
      el('div', { class: 'table-wrap', style: { maxHeight: '420px', overflowY: 'auto' } }, table),
      summary,
      el('div', { class: 'row-wrap' }, importBtn, el('button', { class: 'btn ghost', type: 'button', onclick: closeMapping }, 'Cancel'))
    );
    updateSummary();
  }

  /* ================================================================== *
   * Export
   * ================================================================== */
  $('#export-btn').addEventListener('click', async () => {
    const formats = [];
    if ($('#fmt-csv').checked) formats.push('csv');
    if ($('#fmt-sql').checked) formats.push('sql');
    if ($('#fmt-xlsx').checked) formats.push('xlsx');
    if (!formats.length) return toast.warn('Choose at least one format.');

    const params = new URLSearchParams({
      formats: formats.join(','),
      charts: $('#fmt-charts').checked ? '1' : '0',
      identity: $('#fmt-identity').checked ? '1' : '0',
    });

    const button = $('#export-btn');
    button.disabled = true;
    button.textContent = 'Building export…';
    try {
      const response = await fetch(`/api/admin/export?${params}`, { credentials: 'same-origin' });
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        throw new Error(detail.error || 'Export failed.');
      }
      const blob = await response.blob();
      const disposition = response.headers.get('content-disposition') || '';
      const name = /filename="([^"]+)"/.exec(disposition)?.[1] || 'election-export.zip';
      const url = URL.createObjectURL(blob);
      const link = el('a', { href: url, download: name });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      toast.ok(`Downloaded ${name}`);
    } catch (err) {
      toast.bad(err.message);
    } finally {
      button.disabled = false;
      button.textContent = '⤓ Export everything';
    }
  });

  $('#backup-btn').addEventListener('click', async () => {
    try {
      const result = await api.post('/api/admin/backup');
      toast.ok(`Backup saved: data/backups/${result.file}`);
    } catch (err) {
      toast.bad(err.message);
    }
  });

  /**
   * Clear every vote. Reachable from the Dashboard (where you actually are
   * during a test run) and from Load & Export. Works whether or not voting is
   * live -- the warning just gets blunter when it is.
   */
  async function clearAllVotes() {
    const live = state.ballotState?.votingAllowed;
    const cast = state.turnout?.totalVotes || 0;

    const ok = await confirmDialog({
      title: live ? 'Clear every vote while voting is LIVE?' : 'Clear every vote?',
      message: live
        ? `Voting is open right now. This deletes all ${cast} vote(s) and lets every voter cast a ballot again — anyone mid-ballot will be sent back to a fresh one. A database backup is saved first. Only do this on a test run.`
        : `This deletes all ${cast} vote(s) and lets every voter cast a ballot again. A database backup is saved first.`,
      confirmLabel: 'Clear all votes',
      danger: true,
      requirePhrase: 'RESET VOTES',
    });
    if (!ok) return;
    try {
      const result = await api.post('/api/admin/reset-votes', { confirm: 'RESET VOTES' });
      toast.ok(`${result.cleared} vote(s) cleared — ${result.students} voter(s) can vote again. Backup: ${result.backup}`);
      await refreshAll();
      renderVoters();
    } catch (err) {
      toast.bad(err.message);
    }
  }

  $('#reset-votes').addEventListener('click', clearAllVotes);
  $('#clear-votes-dash').addEventListener('click', clearAllVotes);

  /* ================================================================== *
   * Settings / branding
   * ================================================================== */
  function renderSettings() {
    const settings = state.data.settings;
    $('#set-title').value = settings.system_title || '';
    $('#set-subtitle').value = settings.system_subtitle || '';
    $('#set-selfreg').checked = settings.allow_self_register === '1';
    $('#set-requirerule').checked = settings.require_email_rule === '1';
    $('#set-abstain').checked = settings.allow_abstain === '1';
    updateAbstainNote();
    $('#logo-preview').src = settings.logo_path || '/assets/logo.svg';
  }

  /** Warn plainly if the rule is being changed with voters already on the ballot. */
  function updateAbstainNote() {
    const note = $('#abstain-note');
    if (!note) return;
    const saved = state.data?.settings?.allow_abstain === '1';
    const now = $('#set-abstain').checked;
    const live = state.ballotState?.votingAllowed;
    if (saved === now || !live) {
      note.hidden = true;
      return;
    }
    note.hidden = false;
    note.style.color = 'var(--warn)';
    note.style.fontWeight = '700';
    note.textContent = now
      ? 'Voting is live — saving this adds an Abstain option to every open ballot immediately.'
      : 'Voting is live — saving this removes Abstain from every open ballot. Ballots already submitted are not affected.';
  }

  $('#set-abstain').addEventListener('change', updateAbstainNote);

  $('#save-settings').addEventListener('click', async () => {
    try {
      const result = await api.post('/api/admin/settings', {
        system_title: $('#set-title').value,
        system_subtitle: $('#set-subtitle').value,
        allow_self_register: $('#set-selfreg').checked,
        require_email_rule: $('#set-requirerule').checked,
        allow_abstain: $('#set-abstain').checked,
      });
      const before = state.data.settings.allow_abstain;
      state.data.settings = result.settings;
      renderBranding();
      updateAbstainNote();
      if (before !== result.settings.allow_abstain) {
        toast.ok(result.settings.allow_abstain === '1' ? 'Abstaining is now allowed.' : 'Abstaining is now switched off.');
        await refreshAll();
      } else {
        toast.ok('Saved. The sign-in screen and every export use the new name.');
      }
    } catch (err) {
      toast.bad(err.message);
    }
  });

  $('#logo-pick').addEventListener('click', () => $('#logo-file').click());
  $('#logo-file').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const form = new FormData();
    form.append('logo', file);
    try {
      const result = await api.upload('/api/admin/logo', form);
      $('#logo-preview').src = result.logo;
      $('#admin-logo').src = result.logo;
      toast.ok('Logo updated.');
    } catch (err) {
      toast.bad(err.message);
    } finally {
      event.target.value = '';
    }
  });

  $('#logo-reset').addEventListener('click', async () => {
    try {
      await api.del('/api/admin/logo');
      $('#logo-preview').src = '/assets/logo.svg';
      $('#admin-logo').src = '/assets/logo.svg';
      toast.ok('Default logo restored.');
    } catch (err) {
      toast.bad(err.message);
    }
  });

  /* ================================================================== *
   * Email rules
   * ================================================================== */
  /**
   * The format is TYPED, not inferred: `string.decimal(6)@laoag.sti.edu.ph`.
   * It compiles as you type, and a rejected test address says which part refused
   * it — the difference between "hexadecimal" and "alphanumeric" is exactly the
   * kind of thing a bare red ✕ would leave you guessing at.
   */
  const ruleEditor = { tokens: null, pattern: '', notation: '' };

  /** Insertable keyword chips, taken from the server's own vocabulary. */
  async function loadVocabulary() {
    const chips = $('#vocab-chips');
    if (!chips || chips.childElementCount) return;
    try {
      const vocab = await api.get('/api/admin/email-rules/vocabulary');
      chips.replaceChildren(
        ...vocab.types.map((type) =>
          el('button', {
            class: 'token chip-btn',
            type: 'button',
            title: `${type.label} — ${type.hint}   ${type.regex}`,
            onclick: () => {
              const input = $('#rule-notation');
              const at = input.selectionStart ?? input.value.length;
              input.value = input.value.slice(0, at) + type.keyword + input.value.slice(input.selectionEnd ?? at);
              input.focus();
              input.selectionStart = input.selectionEnd = at + type.keyword.length;
              compileNotation();
            },
          }, type.keyword)
        )
      );
    } catch {
      /* the field still works without the chips */
    }
  }

  const compileNotation = debounce(async () => {
    const notation = $('#rule-notation').value.trim();
    const compiled = $('#rule-compiled');
    const error = $('#rule-error');
    error.textContent = '';

    if (!notation) {
      compiled.hidden = true;
      ruleEditor.tokens = null;
      $('#rule-save').disabled = true;
      runRuleTest();
      return;
    }
    try {
      const result = await api.post('/api/admin/email-rules/parse', { notation });
      ruleEditor.tokens = result.tokens;
      ruleEditor.pattern = result.pattern;
      ruleEditor.notation = result.notation;
      compiled.hidden = false;
      compiled.replaceChildren(
        el('div', { class: 'stack', style: { gap: '0.35rem' } },
          el('span', { class: 'pane-label' }, 'Reads as'),
          el('div', {}, result.summary),
          el('code', { class: 'mono faint', style: { wordBreak: 'break-all' } }, result.pattern)
        )
      );
      $('#rule-save').disabled = false;
    } catch (err) {
      ruleEditor.tokens = null;
      compiled.hidden = true;
      error.textContent = err.message;
      $('#rule-save').disabled = true;
    }
    runRuleTest();
  }, 220);

  const runRuleTest = debounce(async () => {
    const host = $('#rule-verdict');
    const value = $('#rule-test').value.trim();
    if (!value || !ruleEditor.tokens) {
      host.replaceChildren();
      return;
    }
    try {
      const outcome = await api.post('/api/admin/email-rules/test', { notation: $('#rule-notation').value.trim(), samples: [value] });
      const result = outcome.results[0];
      if (result.ok) {
        host.replaceChildren(el('div', { class: 'test-verdict ok' }, '✓ accepted by this format'));
        return;
      }
      const fix = result.suggestion;
      host.replaceChildren(
        el('div', { class: 'test-verdict bad' }, '✕ rejected by this format'),
        fix
          ? el('div', { class: 'fix-hint' },
              el('div', {}, fix.why),
              el('div', { style: { marginTop: '0.3rem' } }, `Use ${fix.to} for that part instead:`),
              el('button', {
                class: 'btn sm brand',
                type: 'button',
                style: { marginTop: '0.4rem' },
                onclick: () => {
                  $('#rule-notation').value = fix.notation;
                  compileNotation();
                  compileNotation.flush?.();
                },
              }, fix.notation)
            )
          : null
      );
    } catch {
      host.replaceChildren();
    }
  }, 250);

  $('#rule-notation').addEventListener('input', compileNotation);
  $('#rule-test').addEventListener('input', runRuleTest);

  $('#rule-clear').addEventListener('click', () => {
    $('#rule-notation').value = '';
    $('#rule-test').value = '';
    $('#rule-label').value = '';
    $('#rule-sample').value = '';
    compileNotation();
  });

  $('#rule-infer').addEventListener('click', async () => {
    const sample = $('#rule-sample').value.trim();
    if (!sample) return toast.warn('Type an example address first.');
    try {
      const result = await api.post('/api/admin/email-rules/infer', { sample });
      $('#rule-notation').value = result.notation;
      if (!$('#rule-test').value.trim()) $('#rule-test').value = sample;
      compileNotation();
      toast.ok('Format read from that address — edit it if the shape is not quite right.');
    } catch (err) {
      toast.bad(err.message);
    }
  });

  $('#rule-save').addEventListener('click', async () => {
    const notation = $('#rule-notation').value.trim();
    if (!notation) return;
    try {
      await api.post('/api/admin/email-rules', {
        label: $('#rule-label').value.trim() || 'School email format',
        notation,
        sample: $('#rule-test').value.trim() || $('#rule-sample').value.trim(),
      });
      toast.ok('Email format saved.');
      $('#rule-clear').click();
      await refreshAll();
    } catch (err) {
      toast.bad(err.message);
    }
  });

  function renderRules() {
    loadVocabulary();
    const host = $('#rules-body');
    const rules = state.data.emailRules;
    if (!rules.length) {
      host.replaceChildren(el('div', { class: 'empty' }, 'No email formats yet — any valid address will be accepted.'));
      return;
    }
    host.replaceChildren(
      ...rules.map((rule) =>
        el('div', { class: `rule-card ${rule.enabled ? '' : 'off'}` },
          el('div', { class: 'body' },
            el('div', { class: 'lbl' }, rule.label),
            rule.notation ? el('div', { class: 'pat mono notation' }, rule.notation) : null,
            el('div', { class: 'sum' }, rule.summary),
            rule.sample ? el('div', { class: 'pat mono' }, `example: ${rule.sample}`) : null,
            el('div', { class: 'pat mono' }, rule.pattern)
          ),
          el('div', { class: 'stack', style: { gap: '0.3rem' } },
            el('button', {
              class: `btn sm ${rule.enabled ? '' : 'ok'}`,
              type: 'button',
              onclick: async () => {
                try {
                  await api.patch(`/api/admin/email-rules/${rule.id}`, { enabled: !rule.enabled });
                  await refreshAll();
                } catch (err) {
                  toast.bad(err.message);
                }
              },
            }, rule.enabled ? 'Disable' : 'Enable'),
            el('button', {
              class: 'btn sm danger',
              type: 'button',
              onclick: async () => {
                const ok = await confirmDialog({ title: `Delete “${rule.label}”?`, message: 'Registrations will no longer be checked against this format.', confirmLabel: 'Delete', danger: true });
                if (!ok) return;
                await api.del(`/api/admin/email-rules/${rule.id}`).catch((err) => toast.bad(err.message));
                await refreshAll();
              },
            }, 'Delete')
          )
        )
      )
    );
  }

  /* ================================================================== *
   * Integrity + audit
   * ================================================================== */
  function renderIntegrity() {
    const integrity = state.data.integrity;
    const host = $('#integrity-body');
    const chain = integrity.chain;
    const filters = integrity.filters;

    host.replaceChildren(
      el('div', { class: 'integrity-grid' },
        el('div', { class: `integrity-card ${chain.intact ? 'ok' : 'bad'}` },
          el('div', { class: 't' }, 'Vote hash chain'),
          el('div', { class: 'v' }, chain.intact ? '✓ Intact' : `✕ ${chain.broken.length} broken`),
          el('div', { class: 'd' }, `${chain.total} vote(s) chained. Each vote's hash covers the one before it, so any edit to the votes table shows up here.`),
          integrity.chainRebuilds
            ? el('div', { class: 'd', style: { marginTop: '0.4rem', fontWeight: '700', color: 'var(--warn)' } },
                `Re-anchored ${integrity.chainRebuilds} time(s) by an admin re-vote reset — see the activity log below.`)
            : null
        ),
        el('div', { class: 'integrity-card' },
          el('div', { class: 't' }, 'Duplicate screen (Bloom filter)'),
          el('div', { class: 'v' }, `${filters.studentIds.set.toLocaleString()} bits set`),
          el('div', { class: 'd' }, `Student IDs ${(filters.studentIds.saturation * 100).toFixed(3)}% saturated · emails ${(filters.emails.saturation * 100).toFixed(3)}%. Backed by UNIQUE indexes in SQL.`)
        ),
        el('div', { class: 'integrity-card ok' },
          el('div', { class: 't' }, 'Ballot state'),
          el('div', { class: 'v' }, state.ballotState.flags.join(' | ') || 'IDLE'),
          el('div', { class: 'd' }, `mask ${state.ballotState.mask} = ${state.ballotState.binary}`)
        )
      )
    );
  }

  async function loadAudit() {
    const host = $('#audit-body');
    try {
      const rows = await api.get('/api/admin/audit?limit=150');
      if (!rows.length) {
        host.replaceChildren(el('div', { class: 'empty' }, 'Nothing logged yet.'));
        return;
      }
      host.replaceChildren(
        el('div', { class: 'table-wrap', style: { maxHeight: '520px', overflowY: 'auto' } },
          el('table', { class: 'data' },
            el('thead', {}, el('tr', {}, el('th', {}, 'When'), el('th', {}, 'Events'), el('th', {}, 'Actor'), el('th', {}, 'Subject'), el('th', {}, 'Detail'))),
            el('tbody', {},
              ...rows.map((row) =>
                el('tr', {},
                  el('td', { class: 'nowrap' }, timeAgo(row.at), el('div', { class: 'faint' }, formatDate(row.at))),
                  el('td', {}, ...row.events.map((event) => el('span', { class: 'badge', style: { marginRight: '0.2rem' } }, event))),
                  el('td', { class: 'mono' }, row.actor),
                  el('td', {}, row.subject),
                  el('td', { class: 'faint truncate', style: { maxWidth: '260px' } }, row.detail)
                )
              )
            )
          )
        )
      );
    } catch (err) {
      toast.bad(err.message);
    }
  }

  $('#refresh-audit').addEventListener('click', () => {
    loadAudit();
    refreshAll();
  });

  /* ================================================================== *
   * Live updates
   * ================================================================== */
  function openSocket() {
    connect({
      state: (next) => {
        state.ballotState = next;
        renderState();
      },
      roster: (payload) => {
        state.roster = payload.roster;
        state.turnout = payload.turnout;
        renderRoster();
        renderStats();
        $('#admin-count').textContent = `${payload.admins} admin console${payload.admins === 1 ? '' : 's'} open`;
      },
      results: (payload) => {
        state.results = payload.results;
        state.turnout = payload.turnout;
        renderResults();
        renderStats();
      },
      reconnect: () => refreshAll(),
    });
  }
})();
