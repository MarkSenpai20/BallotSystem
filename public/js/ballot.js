/* ballot.js — the voting screen.

   RECOVERY MODEL (accidental refresh / closed tab / dead Wi-Fi):
     · every selection is written to the server (`POST /api/draft`) and to
       localStorage, debounced;
     · on load, `GET /api/session` returns identity + ballot + draft + receipt,
       so the screen rebuilds itself in one round trip;
     · the server draft wins over the local one when it is newer, which is what
       lets a voter resume on a different device;
     · if the ballot was already submitted, the receipt screen is shown instead
       and no amount of refreshing produces a second vote.
*/
(function () {
  'use strict';
  const { $, $$, el, api, toast, modal, confirmDialog, applyTheme, currentTheme, initTheme, store, connect, debounce, avatarNode, shrinkImage } = App;

  const LOCAL_KEY = 'ballot.draft';
  const state = {
    student: null,
    ballot: null,
    ballotState: null,
    /** positionId -> [runnerId, …] */
    selections: {},
    /** positionIds the voter deliberately declined (only when the event allows it) */
    abstained: new Set(),
    allowAbstain: false,
    activePosition: null,
    submitted: false,
    stationResetMs: 25000,
    socket: null,
  };

  /* ================================================================== *
   * Boot
   * ================================================================== */
  initTheme();

  (async function boot() {
    let session;
    try {
      session = await api.get('/api/session');
    } catch {
      showFatal('Cannot reach the voting server', 'The server may have been closed. Ask the administrator to start it again, then reload this page.');
      return;
    }

    if (!session.authenticated) {
      location.replace('/');
      return;
    }

    state.student = session.student;
    state.ballot = session.ballot;
    state.ballotState = session.state;
    state.allowAbstain = !!session.ballot?.allowAbstain;
    state.stationResetMs = session.stationResetMs || 25000;

    applyTheme(session.student.theme || currentTheme());
    await loadBranding();
    renderProfile();

    if (session.hasVoted && session.receipt) {
      showReceipt(session.receipt, { auto: false });
      finishBoot();
      openSocket();
      return;
    }

    restoreSelections(session.draft, session.draftUpdatedAt);
    renderBallot();
    applyBallotState(session.state);
    finishBoot();
    openSocket();
  })();

  function finishBoot() {
    const boot = $('#boot');
    boot.classList.add('out');
    setTimeout(() => boot.remove(), 260);
  }

  function showFatal(title, message) {
    $('#boot').innerHTML = '';
    $('#boot').append(
      el('div', { class: 'boot-inner', style: { textAlign: 'center', maxWidth: '30rem', padding: '1rem' } },
        el('div', { style: { fontSize: '2.4rem' } }, '⚠'),
        el('h2', {}, title),
        el('p', { class: 'muted' }, message),
        el('button', { class: 'btn primary', onclick: () => location.reload() }, 'Try again')
      )
    );
  }

  async function loadBranding() {
    try {
      const config = await api.get('/api/public-config');
      document.title = `${config.title} — Ballot`;
      $('#app-title').textContent = config.title;
      $('#app-subtitle').textContent = config.subtitle || '';
      if (config.logo) $('#app-logo').src = config.logo;
      $('#ballot-heading').textContent = 'Cast your ballot';
      const note = $('#abstain-note');
      if (note) {
        note.textContent = state.allowAbstain
          ? 'Every position must be decided — choose a candidate, or tap Abstain.'
          : 'Every position must have a choice — abstaining is not allowed.';
      }
    } catch {
      /* branding is cosmetic — never block voting on it */
    }
  }

  /* ================================================================== *
   * Draft restore
   * ================================================================== */
  function restoreSelections(serverDraft, serverUpdatedAt) {
    const local = store.get(LOCAL_KEY);
    let chosen = null;

    if (serverDraft && serverDraft.selections) {
      chosen = serverDraft;
    }
    // Prefer whichever draft is newer; the local one covers the seconds
    // between the last autosave and a crash.
    if (local && local.studentId === state.student.id) {
      const localAt = local.savedAt || 0;
      const serverAt = serverUpdatedAt || 0;
      if (!chosen || localAt > serverAt) chosen = local;
    }
    if (!chosen) return;

    // Drop anything that no longer exists on the ballot (candidate withdrawn, etc.)
    const valid = {};
    for (const position of state.ballot.positions) {
      const ids = (chosen.selections?.[String(position.id)] || []).map(Number);
      const allowed = new Set(position.runners.map((runner) => runner.id));
      const keep = ids.filter((id) => allowed.has(id)).slice(0, position.maxChoices);
      if (keep.length) valid[String(position.id)] = keep;
    }
    state.selections = valid;
    const live = new Set(state.ballot.positions.map((p) => p.id));
    state.abstained = new Set((chosen.abstained || []).map(Number).filter((id) => live.has(id)));
    if (!state.allowAbstain) state.abstained.clear();
    state.activePosition = chosen.activePosition ?? null;

    const count = Object.keys(valid).length + state.abstained.size;
    if (count) {
      setTimeout(() => toast.ok(`Welcome back — ${count} choice${count === 1 ? '' : 's'} restored.`), 400);
    }
  }

  /* ================================================================== *
   * Rendering
   * ================================================================== */
  function renderProfile() {
    const student = state.student;
    $('#pane-avatar').replaceChildren(avatarNode(student.avatar, student.fullName, 84));
    $('#bar-avatar').replaceChildren(avatarNode(student.avatar, student.fullName, 36));
    $('#pane-name').textContent = student.fullName;
    $('#pane-email').textContent = student.email;
    $('#pane-studentno').textContent = student.studentNo;
    $('#avatar-remove-wrap').hidden = !student.avatar;
    syncThemeButtons();
    updateProgress();
  }

  function renderBallot() {
    const strip = $('#strip-track');
    const panels = $('#position-panels');
    strip.replaceChildren();
    panels.replaceChildren();

    if (!state.ballot.positions.length) {
      $('#ballot-main').hidden = false;
      panels.append(
        el('div', { class: 'empty' },
          el('p', { style: { fontWeight: '700', marginBottom: '0.35rem' } }, 'No candidates have been published yet.'),
          el('p', {}, 'The administrator is still setting up the ballot. This page updates automatically.')
        )
      );
      $('#ballot-end').hidden = true;
      $('#action-bar').hidden = true;
      return;
    }

    for (const position of state.ballot.positions) {
      strip.append(buildTab(position));
      panels.append(buildPanel(position));
    }

    $('#ballot-main').hidden = false;
    $('#action-bar').hidden = false;
    $('#ballot-end').hidden = false;
    // Paint restored selections onto the freshly built cards — without this a
    // recovered draft would count correctly but look untouched.
    repaintAll();
    updateProgress();

    if (state.activePosition) {
      const target = document.getElementById(`pos-${state.activePosition}`);
      if (target) setTimeout(() => target.scrollIntoView({ block: 'start', behavior: 'auto' }), 60);
    }
    observePanels();
  }

  function buildTab(position) {
    const tab = el(
      'button',
      {
        class: 'pos-tab',
        type: 'button',
        role: 'tab',
        dataset: { positionId: String(position.id) },
        onclick: () => {
          document.getElementById(`pos-${position.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        },
      },
      el('span', { class: 'tick' }, '✓'),
      position.title
    );
    return tab;
  }

  function buildPanel(position) {
    const grid = el('div', { class: 'runner-grid' });
    for (const runner of position.runners) grid.append(buildCard(position, runner));
    if (state.allowAbstain) grid.append(buildAbstainCard(position));

    const note = state.allowAbstain
      ? position.maxChoices > 1
        ? `Choose ${position.maxChoices} candidates, or abstain`
        : 'Choose one candidate, or abstain'
      : position.maxChoices > 1
        ? `Choose ${position.maxChoices} candidates`
        : 'Choose one candidate';

    return el(
      'section',
      { class: 'pos-panel', id: `pos-${position.id}`, dataset: { positionId: String(position.id) } },
      el('div', { class: 'pos-head' },
        el('h2', {}, position.title),
        el('span', { class: 'pos-note' }, note),
        el('span', { class: 'badge', dataset: { chosenBadge: String(position.id) } }, 'Not chosen')
      ),
      position.description ? el('p', { class: 'pos-desc' }, position.description) : null,
      grid
    );
  }

  function buildCard(position, runner) {
    // Zone 1 — the banner/photo. Click = read more about this candidate.
    const banner = el(
      'button',
      {
        class: 'runner-banner',
        type: 'button',
        'aria-label': `View details for ${runner.fullName}`,
        onclick: (event) => {
          event.stopPropagation();
          showDetails(position, runner);
        },
      },
      runner.photo
        ? el('img', { src: runner.photo, alt: '', loading: 'lazy' })
        : el('div', { class: 'no-photo' }, App.initials(runner.fullName)),
      el('span', { class: 'info-hint' }, 'ⓘ View details')
    );

    // Zone 2 — everything outside the banner. Click = choose this candidate.
    const pick = el(
      'button',
      {
        class: 'runner-pick',
        type: 'button',
        'aria-pressed': 'false',
        onclick: () => toggleChoice(position, runner),
      },
      el('span', { class: 'runner-name' }, runner.fullName),
      el('span', { class: 'runner-meta' }, [runner.course, runner.yearLevel].filter(Boolean).join(' · ') || '—'),
      runner.partylist ? el('span', { class: 'runner-party' }, runner.partylist) : null,
      el('span', { class: 'pick-cta' }, el('span', { class: 'box' }, '✓'), el('span', { class: 'pick-label' }, 'Tap to choose'))
    );

    return el('article', { class: 'runner-card', dataset: { runnerId: String(runner.id), positionId: String(position.id) } }, banner, pick);
  }

  /**
   * The abstain option is a real, deliberate choice on the ballot -- never just
   * "leave it blank". A blank card cannot tell the difference between declining
   * and forgetting; this can, and the server records it as a decision.
   */
  function buildAbstainCard(position) {
    const on = state.abstained.has(position.id);
    return el(
      'article',
      { class: `runner-card abstain-card ${on ? 'selected' : ''}`, dataset: { abstainFor: String(position.id) } },
      el(
        'button',
        {
          class: 'abstain-pick',
          type: 'button',
          'aria-pressed': String(on),
          onclick: () => toggleAbstain(position),
        },
        el('span', { class: 'abstain-mark', 'aria-hidden': 'true' }, '⊘'),
        el('span', { class: 'abstain-title' }, 'Abstain'),
        el('span', { class: 'abstain-sub' }, `No choice for ${position.title}`),
        el('span', { class: 'pick-cta' }, el('span', { class: 'box' }, '✓'), el('span', { class: 'pick-label' }, on ? 'Abstaining' : 'Tap to abstain'))
      )
    );
  }

  function toggleAbstain(position) {
    if (state.submitted) return;
    if (!state.ballotState?.votingAllowed) {
      toast.warn(state.ballotState?.paused ? 'Voting is paused right now.' : 'The ballot is not open.');
      return;
    }
    const key = String(position.id);
    if (state.abstained.has(position.id)) {
      state.abstained.delete(position.id);
    } else {
      // Abstaining and choosing are mutually exclusive.
      state.abstained.add(position.id);
      delete state.selections[key];
    }
    state.activePosition = position.id;
    paintPosition(position);
    updateProgress();
    persist();
  }

  /* ================================================================== *
   * Choosing
   * ================================================================== */
  function toggleChoice(position, runner) {
    if (state.submitted) return;
    if (!state.ballotState?.votingAllowed) {
      toast.warn(state.ballotState?.paused ? 'Voting is paused right now.' : 'The ballot is not open.');
      return;
    }

    const key = String(position.id);
    state.abstained.delete(position.id);
    const current = state.selections[key] || [];
    const already = current.includes(runner.id);

    if (already) {
      const next = current.filter((id) => id !== runner.id);
      if (next.length) state.selections[key] = next;
      else delete state.selections[key];
    } else if (position.maxChoices === 1) {
      state.selections[key] = [runner.id];
    } else if (current.length < position.maxChoices) {
      state.selections[key] = [...current, runner.id];
    } else {
      toast.warn(`You can only choose ${position.maxChoices} for ${position.title}. Unpick one first.`);
      return;
    }

    state.activePosition = position.id;
    paintPosition(position);
    updateProgress();
    persist();
  }

  function paintPosition(position) {
    const chosen = state.selections[String(position.id)] || [];
    const abstained = state.abstained.has(position.id);
    const panel = document.getElementById(`pos-${position.id}`);
    if (!panel) return;

    $$('.runner-card[data-runner-id]', panel).forEach((card) => {
      const id = Number(card.dataset.runnerId);
      const on = chosen.includes(id);
      card.classList.toggle('selected', on);
      const pick = $('.runner-pick', card);
      pick.setAttribute('aria-pressed', String(on));
      $('.pick-label', pick).textContent = on ? 'Your choice' : 'Tap to choose';
    });

    const abstainCard = $(`[data-abstain-for="${position.id}"]`, panel);
    if (abstainCard) {
      abstainCard.classList.toggle('selected', abstained);
      const pick = $('.abstain-pick', abstainCard);
      pick.setAttribute('aria-pressed', String(abstained));
      $('.pick-label', pick).textContent = abstained ? 'Abstaining' : 'Tap to abstain';
    }

    const complete = abstained || chosen.length === position.maxChoices;
    const badge = $(`[data-chosen-badge="${position.id}"]`);
    if (badge) {
      badge.textContent = abstained
        ? 'Abstained'
        : complete
          ? 'Chosen'
          : chosen.length
            ? `${chosen.length} of ${position.maxChoices}`
            : 'Not chosen';
      badge.className = `badge ${abstained ? 'muted-badge' : complete ? 'accent' : ''}`;
    }
    const tab = $(`.pos-tab[data-position-id="${position.id}"]`);
    if (tab) {
      tab.classList.toggle('done', complete);
      tab.classList.toggle('abstained', abstained);
    }
  }

  function repaintAll() {
    for (const position of state.ballot.positions) paintPosition(position);
  }

  /** A position is decided when it has its full pick OR a deliberate abstention. */
  function isDecided(position) {
    if (state.abstained.has(position.id)) return true;
    return (state.selections[String(position.id)] || []).length === position.maxChoices;
  }

  function completedCount() {
    return state.ballot.positions.filter(isDecided).length;
  }

  function updateProgress() {
    if (!state.ballot) return;
    const total = state.ballot.positions.length;
    const done = completedCount();
    $('#progress-text').textContent = `${done} of ${total} chosen`;
    const fill = $('#progress-fill');
    fill.style.width = total ? `${(done / total) * 100}%` : '0%';
    fill.classList.toggle('full', done === total && total > 0);

    const ready = total > 0 && done === total && state.ballotState?.votingAllowed;
    $('#action-review').disabled = !ready;
    $('#review-btn').disabled = !ready;
    const abstaining = state.abstained.size;
    $('#end-summary').textContent = ready
      ? abstaining
        ? `Every position is decided (${abstaining} abstained). Review before submitting.`
        : 'All positions have a choice. Review them before submitting.'
      : state.allowAbstain
        ? `Choose a candidate or abstain for every position — ${total - done} still to go.`
        : `Choose a candidate for every position — ${total - done} still to go.`;
    $('#pane-progress').textContent = `${done} of ${total} positions`;
  }

  /* ---- persistence ------------------------------------------------- */
  const persistNow = async () => {
    const payload = {
      studentId: state.student.id,
      selections: state.selections,
      abstained: [...state.abstained],
      activePosition: state.activePosition,
      stage: 'voting',
      savedAt: Date.now(),
    };
    store.set(LOCAL_KEY, payload);
    const label = $('#save-state');
    label.textContent = 'Saving…';
    label.classList.add('saving');
    try {
      await api.post('/api/draft', payload);
      label.textContent = 'Saved';
    } catch {
      label.textContent = 'Saved on this device';
    } finally {
      label.classList.remove('saving');
    }
  };
  const persist = debounce(persistNow, 450);

  /* ================================================================== *
   * Candidate details
   * ================================================================== */
  function showDetails(position, runner) {
    const chosen = (state.selections[String(position.id)] || []).includes(runner.id);
    const hero = el('div', { class: 'detail-hero' },
      runner.photo ? el('img', { src: runner.photo, alt: '' }) : el('div', { class: 'no-photo' }, App.initials(runner.fullName))
    );

    const rows = el('dl', { class: 'detail-grid' },
      el('div', { class: 'kv' }, el('dt', {}, 'Running for'), el('dd', {}, position.title)),
      el('div', { class: 'kv' }, el('dt', {}, 'Course'), el('dd', {}, runner.course || '—')),
      el('div', { class: 'kv' }, el('dt', {}, 'Year level'), el('dd', {}, runner.yearLevel || '—')),
      runner.partylist ? el('div', { class: 'kv' }, el('dt', {}, 'Partylist'), el('dd', {}, runner.partylist)) : null
    );

    const body = el('div', {}, hero, rows,
      runner.description ? el('div', { style: { marginTop: '1rem' } }, el('p', { class: 'detail-bio' }, runner.description)) : null
    );

    modal({
      title: runner.fullName,
      subtitle: `Candidate for ${position.title}`,
      body,
      actions: [
        { label: 'Close' },
        {
          label: chosen ? 'Remove my choice' : 'Choose this candidate',
          kind: chosen ? 'danger' : 'primary',
          onClick: () => toggleChoice(position, runner),
        },
      ],
    });
  }

  /* ================================================================== *
   * Review + submit
   * ================================================================== */
  async function openReview() {
    let review;
    try {
      review = await api.post('/api/review', { selections: state.selections, abstained: [...state.abstained] });
    } catch (err) {
      toast.bad(err.message);
      return;
    }

    const list = el('div', { class: 'review-list' });
    for (const item of review.positions) {
      if (item.abstained) {
        list.append(
          el('div', { class: 'review-item abstained' },
            el('span', { class: 'abstain-mark', 'aria-hidden': 'true' }, '⊘'),
            el('div', { class: 'stack', style: { gap: '0.1rem' } },
              el('span', { class: 'rv-pos' }, item.title),
              el('span', { class: 'rv-name' }, 'Abstained'),
              el('span', { class: 'rv-meta' }, 'You chose not to vote for this position.')
            )
          )
        );
        continue;
      }
      if (!item.complete) {
        list.append(
          el('div', { class: 'review-item missing' },
            el('div', { class: 'stack', style: { gap: '0.1rem' } },
              el('span', { class: 'rv-pos' }, item.title),
              el('span', { class: 'rv-name' }, 'No choice made'),
              el('span', { class: 'rv-meta' }, review.allowAbstain ? 'Choose a candidate, or tick Abstain.' : 'Abstaining is not allowed — go back and choose.')
            )
          )
        );
        continue;
      }
      for (const runner of item.runners) {
        list.append(
          el('div', { class: 'review-item' },
            avatarNode(runner.photo, runner.fullName, 42),
            el('div', { class: 'stack', style: { gap: '0.1rem', minWidth: 0 } },
              el('span', { class: 'rv-pos' }, item.title),
              el('span', { class: 'rv-name' }, runner.fullName),
              el('span', { class: 'rv-meta' }, [runner.course, runner.yearLevel, runner.partylist].filter(Boolean).join(' · ') || '—')
            )
          )
        );
      }
    }

    const body = el('div', {});
    if (!review.ok) {
      body.append(el('div', { class: 'review-warn' }, `${review.missing} position${review.missing === 1 ? '' : 's'} still need a choice.`));
    } else if (review.abstained === review.positions.length && review.positions.length) {
      body.append(el('div', { class: 'review-warn' }, `You are abstaining on all ${review.positions.length} position(s). Nothing will be counted for you.`));
    } else if (review.abstained) {
      body.append(
        el('p', { class: 'muted', style: { marginBottom: '0.9rem' } },
          `These are your choices. You are abstaining on ${review.abstained} position(s). Once submitted, your ballot cannot be changed.`)
      );
    } else {
      body.append(el('p', { class: 'muted', style: { marginBottom: '0.9rem' } }, 'These are the candidates you are voting for. Once submitted, your ballot cannot be changed.'));
    }
    body.append(list);

    modal({
      title: 'Confirm your ballot',
      subtitle: review.ok ? 'Check every name before you submit' : 'Your ballot is not complete yet',
      size: '620px',
      body,
      actions: [
        { label: 'Go back' },
        review.ok
          ? {
              label: 'Submit my ballot',
              kind: 'primary',
              onClick: async (event, { close }) => {
                const button = event.currentTarget;
                button.disabled = true;
                button.textContent = 'Submitting…';
                const ok = await submitBallot();
                if (!ok) {
                  button.disabled = false;
                  button.textContent = 'Submit my ballot';
                  return false;
                }
                close();
              },
              keepOpen: true,
            }
          : null,
      ].filter(Boolean),
    });
  }

  async function submitBallot() {
    // Abstained positions are sent with an EMPTY runner list -- they must still
    // appear, because that is what tells the server the position was decided.
    const selections = state.ballot.positions
      .map((position) => ({ positionId: position.id, runnerIds: state.selections[String(position.id)] || [] }))
      .filter((entry) => entry.runnerIds.length || state.abstained.has(entry.positionId));

    try {
      const result = await api.post('/api/submit', { selections });
      state.submitted = true;
      store.remove(LOCAL_KEY);
      state.socket?.emit?.('presence', { stage: 'done' });
      showReceipt(
        {
          receipt: result.receipt,
          castAt: result.castAt,
          entries: result.positions.flatMap((position) =>
            position.abstained
              ? [{ position: position.title, runner: '', course: '', year_level: '', abstained: 1 }]
              : position.runners.map((runner) => ({
                  position: position.title,
                  runner: runner.fullName,
                  course: runner.course,
                  year_level: runner.yearLevel,
                  abstained: 0,
                }))
          ),
        },
        { auto: true }
      );
      return true;
    } catch (err) {
      toast.bad(err.message, 8000);
      // The server is the authority: if it says "already voted", refresh into
      // the receipt screen rather than leaving a stale ballot on screen.
      if (err.status === 409) setTimeout(() => location.reload(), 1600);
      return false;
    }
  }

  /* ================================================================== *
   * Receipt + station reset
   * ================================================================== */
  let resetTimer = null;

  function showReceipt(receipt, { auto }) {
    state.submitted = true;
    $('#ballot-main').hidden = true;
    $('#action-bar').hidden = true;
    $('#curtain').hidden = true;
    $('#done-screen').hidden = false;
    $('#pane-status').textContent = 'Ballot submitted';
    $('#pane-status').classList.add('voted');

    $('#receipt-code').textContent = receipt.receipt || '—';
    const list = $('#receipt-list');
    list.replaceChildren();
    for (const entry of receipt.entries || []) {
      list.append(
        el('div', { class: 'receipt-row' },
          el('div', { class: 'stack', style: { gap: '0.1rem' } },
            el('span', { class: 'pos' }, entry.position),
            el('span', { class: entry.abstained ? 'who abstained-text' : 'who' }, entry.abstained ? 'Abstained' : entry.runner),
            el('span', { class: 'faint' }, entry.abstained ? 'no choice made' : [entry.course, entry.year_level].filter(Boolean).join(' · '))
          )
        )
      );
    }

    if (auto) startStationReset();
    else {
      $('.reset-row').hidden = true;
    }
  }

  function startStationReset() {
    const seconds = Math.round(state.stationResetMs / 1000);
    let left = seconds;
    const ring = $('#reset-ring');
    const count = $('#reset-count');
    const label = $('#reset-label');
    const CIRC = 2 * Math.PI * 17;
    ring.style.strokeDasharray = String(CIRC);

    const tick = () => {
      count.textContent = String(left);
      ring.style.strokeDashoffset = String(CIRC * (1 - left / seconds));
      label.textContent = `Ready for the next voter in ${left} second${left === 1 ? '' : 's'}.`;
      if (left <= 0) {
        clearInterval(resetTimer);
        signOut(true);
        return;
      }
      left -= 1;
    };
    tick();
    resetTimer = setInterval(tick, 1000);
  }

  function stopStationReset() {
    clearInterval(resetTimer);
    resetTimer = null;
    $('#reset-label').textContent = 'Automatic reset cancelled — press “Next voter” when ready.';
    $('#reset-count').textContent = '–';
    $('#reset-ring').style.strokeDashoffset = '0';
  }

  async function signOut(silent) {
    clearInterval(resetTimer);
    store.remove(LOCAL_KEY);
    try {
      await api.post('/api/logout');
    } catch {
      /* leaving anyway */
    }
    location.replace('/');
    if (!silent) toast.ok('Signed out.');
  }

  /* ================================================================== *
   * Ballot state / curtain
   * ================================================================== */
  function applyBallotState(next) {
    const prevAbstain = state.allowAbstain;
    state.ballotState = next;

    // The admin can flip the abstain rule mid-event. Rebuild the ballot so the
    // Abstain options appear or disappear without anyone reloading.
    if (typeof next.allowAbstain === 'boolean' && next.allowAbstain !== prevAbstain) {
      state.allowAbstain = next.allowAbstain;
      if (!state.allowAbstain && state.abstained.size) {
        state.abstained.clear();
        toast.warn('Abstaining was turned off. Please choose a candidate for every position.', 7000);
      } else if (state.allowAbstain) {
        toast.ok('You may now abstain on any position.', 6000);
      }
      if (!state.submitted && state.ballot?.positions?.length) {
        renderBallot();
        persist();
      }
    }
    const pill = $('#state-pill');
    const text = $('#state-text');
    pill.className = 'state-pill';

    if (next.votingAllowed) {
      pill.classList.add('live');
      text.textContent = 'Voting open';
    } else if (next.paused) {
      pill.classList.add('paused');
      text.textContent = 'Paused';
    } else if (next.closed) {
      pill.classList.add('closed');
      text.textContent = 'Closed';
    } else {
      text.textContent = 'Not open';
    }

    if (state.submitted) {
      $('#curtain').hidden = true;
      updateProgress();
      return;
    }

    const curtain = $('#curtain');
    if (next.paused) {
      $('#curtain-icon').textContent = '⏸';
      $('#curtain-title').textContent = 'Voting is paused';
      $('#curtain-text').textContent = 'The administrator paused the ballot. Your choices are saved — this screen clears itself when voting resumes.';
      curtain.hidden = false;
    } else if (next.closed) {
      $('#curtain-icon').textContent = '🔒';
      $('#curtain-title').textContent = 'The ballot is closed';
      $('#curtain-text').textContent = 'Voting has ended. If you did not submit in time, please speak to the administrator.';
      curtain.hidden = false;
      $('.curtain-card .row')?.remove();
    } else if (next.cancelled) {
      $('#curtain-icon').textContent = '⊘';
      $('#curtain-title').textContent = 'This ballot was cancelled';
      $('#curtain-text').textContent =
        'The administrator cancelled this run. Nothing you selected has been submitted. Please wait — this screen clears itself if voting opens again.';
      curtain.hidden = false;
    } else if (!next.open) {
      $('#curtain-icon').textContent = '⏳';
      $('#curtain-title').textContent = 'The ballot has not opened yet';
      $('#curtain-text').textContent = 'Please wait — this screen clears itself the moment voting opens.';
      curtain.hidden = false;
    } else {
      curtain.hidden = true;
    }
    updateProgress();
  }

  /* ================================================================== *
   * Socket
   * ================================================================== */
  function openSocket() {
    state.socket = connect({
      state: (next) => applyBallotState(next),
      'ballot:changed': async () => {
        if (state.submitted) return;
        try {
          const fresh = await api.get('/api/ballot');
          state.ballot = fresh;
          state.allowAbstain = !!fresh.allowAbstain;
          if (!state.allowAbstain) state.abstained.clear();
          renderBallot();
          repaintAll();
          toast.warn('The ballot was updated by the administrator.');
        } catch {
          /* keep the current ballot on screen */
        }
      },
      // The admin cleared votes (a test reset). Return this station to a fresh
      // ballot instead of leaving it stuck on "your ballot has been cast".
      'votes:reset': async () => {
        clearInterval(resetTimer);
        resetTimer = null;
        store.remove(LOCAL_KEY);
        state.selections = {};
        state.abstained = new Set();
        state.submitted = false;
        try {
          const session = await api.get('/api/session');
          if (!session.authenticated) return location.replace('/');
          state.ballot = session.ballot;
          state.ballotState = session.state;
          state.allowAbstain = !!session.ballot?.allowAbstain;
          $('#done-screen').hidden = true;
          $('#pane-status').textContent = 'Ready to vote';
          $('#pane-status').classList.remove('voted');
          $('.reset-row').hidden = false;
          renderBallot();
          applyBallotState(session.state);
          toast.warn('The administrator reset the ballot. You can vote again.', 7000);
        } catch {
          location.reload();
        }
      },
      signout: (payload) => {
        toast.bad(payload?.reason || 'Your session was ended.');
        setTimeout(() => signOut(true), 1500);
      },
      connect: (socket) => socket.emit('presence', { stage: state.submitted ? 'done' : 'voting' }),
      reconnect: async () => {
        // Re-sync after a drop: the ballot may have opened, paused or closed.
        try {
          const session = await api.get('/api/session');
          if (!session.authenticated) return location.replace('/');
          applyBallotState(session.state);
          if (session.hasVoted && session.receipt && !state.submitted) {
            showReceipt(session.receipt, { auto: false });
          }
        } catch {
          /* the banner already tells the user */
        }
      },
    });
  }

  /* ================================================================== *
   * Panel observer — keeps the position strip in sync with scrolling
   * ================================================================== */
  function observePanels() {
    const tabs = $$('.pos-tab');
    if (!tabs.length || !('IntersectionObserver' in window)) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((entry) => entry.isIntersecting).sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
        if (!visible) return;
        const id = visible.target.dataset.positionId;
        state.activePosition = Number(id);
        tabs.forEach((tab) => {
          const on = tab.dataset.positionId === id;
          tab.classList.toggle('active', on);
          if (on) tab.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'smooth' });
        });
      },
      { rootMargin: '-30% 0px -55% 0px', threshold: [0, 0.25, 0.6] }
    );
    $$('.pos-panel').forEach((panel) => observer.observe(panel));
  }

  /* ================================================================== *
   * Profile pane
   * ================================================================== */
  const pane = $('#profile-pane');
  const scrim = $('#pane-scrim');

  function openPane(open) {
    pane.classList.toggle('open', open);
    pane.setAttribute('aria-hidden', String(!open));
    scrim.hidden = !open;
    $('#pane-open').setAttribute('aria-expanded', String(open));
    document.body.style.overflow = open ? 'hidden' : '';
    if (open) setTimeout(() => $('#pane-close').focus(), 80);
  }

  $('#pane-open').addEventListener('click', () => openPane(true));
  $('#avatar-btn').addEventListener('click', () => openPane(true));
  $('#pane-close').addEventListener('click', () => openPane(false));
  scrim.addEventListener('click', () => openPane(false));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && pane.classList.contains('open')) openPane(false);
  });

  /* ---- theme ---- */
  function syncThemeButtons() {
    const theme = currentTheme();
    $$('[data-theme-set]').forEach((btn) => btn.setAttribute('aria-checked', String(btn.dataset.themeSet === theme)));
  }

  async function setTheme(theme) {
    applyTheme(theme);
    syncThemeButtons();
    try {
      await api.post('/api/profile/theme', { theme });
    } catch {
      /* the local preference already applied */
    }
  }

  $$('[data-theme-set]').forEach((btn) => btn.addEventListener('click', () => setTheme(btn.dataset.themeSet)));
  $('#quick-theme').addEventListener('click', () => setTheme(currentTheme() === 'dark' ? 'light' : 'dark'));

  /* ---- avatar ---- */
  $('#avatar-edit').addEventListener('click', () => $('#avatar-input').click());
  $('#avatar-input').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    // Resized in the browser, not on the server: it saves the voter's upload
    // too, which is the slower direction on a mobile connection.
    const small = await shrinkImage(file, { maxSize: 512 });
    if (small.size > 4 * 1024 * 1024) return toast.bad('That image is larger than 4 MB.');
    const form = new FormData();
    form.append('avatar', small);
    try {
      const result = await api.upload('/api/profile/avatar', form);
      state.student.avatar = result.avatar;
      renderProfile();
      toast.ok('Profile picture updated.');
    } catch (err) {
      toast.bad(err.message);
    } finally {
      event.target.value = '';
    }
  });

  $('#avatar-remove').addEventListener('click', async () => {
    try {
      await api.del('/api/profile/avatar');
      state.student.avatar = '';
      renderProfile();
      toast.ok('Profile picture removed.');
    } catch (err) {
      toast.bad(err.message);
    }
  });

  /* ---- logout ---- */
  $('#logout').addEventListener('click', async () => {
    const hasWork = !state.submitted && (Object.keys(state.selections).length > 0 || state.abstained.size > 0);
    const ok = await confirmDialog({
      title: 'Log out of this session?',
      message: hasWork
        ? 'Your choices are saved and will be waiting when you sign back in — but your ballot will not be counted until you submit it.'
        : 'You can sign back in at any time while the ballot is open.',
      confirmLabel: 'Log out',
      danger: true,
    });
    if (ok) signOut();
  });

  /* ---- review buttons ---- */
  $('#action-review').addEventListener('click', openReview);
  $('#review-btn').addEventListener('click', openReview);

  /* ---- station reset buttons ---- */
  $('#reset-stay').addEventListener('click', stopStationReset);
  $('#reset-now').addEventListener('click', () => signOut(true));

  /* ================================================================== *
   * Accidental-close guard
   * ================================================================== */
  window.addEventListener('beforeunload', (event) => {
    if (state.submitted) return;
    if (!Object.keys(state.selections).length && !state.abstained.size) return;
    persist.flush?.();
    event.preventDefault();
    event.returnValue = '';
  });

  // A tab going to the background is the most common "closed by accident"
  // precursor — flush the draft immediately rather than waiting on the debounce.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && !state.submitted && (Object.keys(state.selections).length || state.abstained.size)) {
      store.set(LOCAL_KEY, {
        studentId: state.student?.id,
        selections: state.selections,
        abstained: [...state.abstained],
        activePosition: state.activePosition,
        savedAt: Date.now(),
      });
      navigator.sendBeacon?.(
        '/api/draft',
        new Blob([JSON.stringify({ selections: state.selections, abstained: [...state.abstained], activePosition: state.activePosition, stage: 'voting' })], {
          type: 'application/json',
        })
      );
    }
  });
})();
