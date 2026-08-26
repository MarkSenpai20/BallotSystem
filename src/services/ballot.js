'use strict';
/**
 * ballot.js — positions, runners, the ballot state machine, and vote casting.
 *
 * THE INTEGRITY RULE, in one line:
 *
 *     if (votedMask & submitMask) != 0  ->  reject, this student already voted
 *
 * Every position owns one permanent bit index. A student's `voted_mask` is the
 * OR of the bits they have already completed. Casting a ballot is therefore a
 * single AND test inside one IMMEDIATE transaction — there is no window where
 * two tabs, two devices, or a refresh mid-submit can both get through.
 */
const db = require('../db');
const bits = require('../bitwise');
const norm = require('../normalize');
const security = require('../security');
const { BALLOT, BALLOT_BLOCKING, ACCOUNT, POSITION, RUNNER, AUDIT } = require('../flags');
const { httpError } = require('./students');

/* ------------------------------------------------------------------ *
 * Ballot state machine
 * ------------------------------------------------------------------ */
function getState() {
  return Number(db.getSetting('ballot_state', String(BALLOT.DRAFT))) | 0;
}

function setState(mask, actor = 'admin', reason = '') {
  db.setSetting('ballot_state', String(mask >>> 0));
  db.audit(AUDIT.STATE, actor, 'ballot_state', { mask, flags: bits.describe(mask, BALLOT), reason });
  return mask;
}

/** Voting is allowed only when OPEN is set and no blocking bit is. */
function votingAllowed(state = getState()) {
  return bits.has(state, BALLOT.OPEN) && !bits.hasAny(state, BALLOT_BLOCKING);
}

/**
 * May voters leave a position blank? Off by default; the admin turns it on per
 * voting event. Read fresh on every submission so a change takes effect at once.
 */
function abstainAllowed() {
  return db.getSetting('allow_abstain', '0') === '1';
}

function stateInfo(state = getState()) {
  const info = {
    mask: state,
    binary: bits.toBinary(state, 8),
    flags: bits.describe(state, BALLOT),
    open: bits.has(state, BALLOT.OPEN),
    paused: bits.has(state, BALLOT.PAUSED),
    closed: bits.has(state, BALLOT.CLOSED),
    locked: bits.has(state, BALLOT.LOCKED),
    resultsVisible: bits.has(state, BALLOT.RESULTS),
    draft: bits.has(state, BALLOT.DRAFT),
    cancelled: bits.has(state, BALLOT.CANCELLED),
    votingAllowed: votingAllowed(state),
    allowAbstain: abstainAllowed(),
  };
  // The console and the server must never disagree about which buttons work,
  // so the server publishes the availability of every action and the UI simply
  // renders it. See `available()`.
  info.can = available(state);
  return info;
}

/**
 * Which actions are legal from this state? One source of truth, used to enable
 * the admin buttons AND to reject illegal transitions server-side.
 */
function available(state) {
  const open = bits.has(state, BALLOT.OPEN);
  const paused = bits.has(state, BALLOT.PAUSED);
  const closed = bits.has(state, BALLOT.CLOSED);
  const locked = bits.has(state, BALLOT.LOCKED);
  return {
    // Open works from any state that is not already open -- including after a
    // close or a cancel. Without this the console dead-ends the moment a
    // practice run is closed.
    open: !open,
    pause: open && !paused,
    resume: paused,
    close: open,
    // Re-open is the explicit "that close was a mistake" path.
    reopen: closed,
    // Cancel voids the current run and returns to setup, from anywhere that a
    // run exists to void.
    cancel: open || paused || closed,
    unlock: locked && !open,
  };
}

const transitions = {
  open(state) {
    // OPEN on; setup/pause/close/cancel off; LOCKED on (structure frozen while live).
    let next = bits.add(state, BALLOT.OPEN | BALLOT.LOCKED);
    next = bits.remove(next, BALLOT.DRAFT | BALLOT.PAUSED | BALLOT.CLOSED | BALLOT.RESULTS | BALLOT.CANCELLED);
    return next;
  },
  pause(state) {
    if (!bits.has(state, BALLOT.OPEN)) throw httpError(409, 'The ballot is not open.');
    return bits.add(state, BALLOT.PAUSED);
  },
  resume(state) {
    if (!bits.has(state, BALLOT.PAUSED)) throw httpError(409, 'The ballot is not paused.');
    return bits.remove(state, BALLOT.PAUSED);
  },
  close(state) {
    if (!bits.has(state, BALLOT.OPEN)) throw httpError(409, 'The ballot is not open.');
    let next = bits.add(state, BALLOT.CLOSED | BALLOT.LOCKED | BALLOT.RESULTS);
    next = bits.remove(next, BALLOT.OPEN | BALLOT.PAUSED);
    return next;
  },
  reopen(state) {
    if (!bits.has(state, BALLOT.CLOSED)) throw httpError(409, 'The ballot is not closed.');
    let next = bits.add(state, BALLOT.OPEN | BALLOT.LOCKED);
    next = bits.remove(next, BALLOT.CLOSED | BALLOT.PAUSED | BALLOT.RESULTS | BALLOT.CANCELLED);
    return next;
  },
  /**
   * Cancel: this run is void. Voting stops, the ballot returns to setup and is
   * unlocked for editing again. Votes already cast are deliberately KEPT --
   * discarding them is a separate, explicitly-typed action ("Clear all votes"),
   * because a mis-click here must never destroy a real election.
   */
  cancel(state) {
    let next = bits.add(state, BALLOT.DRAFT | BALLOT.CANCELLED);
    next = bits.remove(next, BALLOT.OPEN | BALLOT.PAUSED | BALLOT.CLOSED | BALLOT.LOCKED | BALLOT.RESULTS);
    return next;
  },
  unlock(state) {
    if (bits.has(state, BALLOT.OPEN)) throw httpError(409, 'Close the ballot before editing it.');
    return bits.remove(state, BALLOT.LOCKED);
  },
};

function transition(action, actor = 'admin') {
  const fn = transitions[action];
  if (!fn) throw httpError(400, `Unknown ballot action "${action}".`);
  const before = getState();
  if (!available(before)[action]) {
    throw httpError(409, `"${action}" is not available while the ballot is ${bits.describe(before, BALLOT).join(' | ') || 'idle'}.`);
  }
  const after = fn(before);
  setState(after, actor, action);
  return stateInfo(after);
}

/** Structure edits are refused while the ballot is locked. */
function assertEditable() {
  const state = getState();
  if (bits.has(state, BALLOT.LOCKED)) {
    throw httpError(409, 'The ballot is locked. Close the ballot and unlock it before editing candidates.');
  }
}

/* ------------------------------------------------------------------ *
 * Positions
 * ------------------------------------------------------------------ */
/** Bit indexes are handed out monotonically and never reused. */
function nextBitIndex() {
  const row = db.get('SELECT MAX(bit_index) AS m FROM positions');
  const used = Number(db.getSetting('bit_cursor', '-1'));
  const next = Math.max(row && row.m != null ? Number(row.m) : -1, used) + 1;
  db.setSetting('bit_cursor', String(next));
  return next;
}

function listPositions({ activeOnly = false } = {}) {
  const sql = `SELECT * FROM positions ${activeOnly ? 'WHERE (flags & 1) = 1' : ''} ORDER BY sort_order, id`;
  return db.all(sql);
}

function createPosition({ title, description = '', maxChoices = 1, sortOrder = null, variableName = '' }) {
  assertEditable();
  const cleanTitle = norm.clean(title, 120);
  if (!cleanTitle) throw httpError(400, 'Position title is required.', 'title');
  const key = norm.titleKey(cleanTitle);
  if (db.get('SELECT id FROM positions WHERE title_key = ?', key)) {
    throw httpError(409, `A position called "${cleanTitle}" already exists.`, 'title');
  }
  const max = Math.min(Math.max(1, Number(maxChoices) || 1), 20);
  const now = Date.now();
  const order = sortOrder == null ? (db.get('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM positions').n || 0) : Number(sortOrder);

  const id = db.tx(() => {
    const bit = nextBitIndex();
    const res = db.run(
      `INSERT INTO positions(title, title_key, description, bit_index, variable_name, max_choices, sort_order, flags, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      cleanTitle,
      key,
      norm.cleanText(description, 500),
      bit,
      norm.clean(variableName, 120),
      max,
      order,
      POSITION.ACTIVE,
      now,
      now
    );
    return res.lastInsertRowid;
  });
  db.audit(AUDIT.ADMIN, 'admin', 'position:create', { id, title: cleanTitle });
  return db.get('SELECT * FROM positions WHERE id = ?', id);
}

function updatePosition(id, patch) {
  assertEditable();
  const row = db.get('SELECT * FROM positions WHERE id = ?', id);
  if (!row) throw httpError(404, 'Position not found.');

  const title = patch.title != null ? norm.clean(patch.title, 120) : row.title;
  if (!title) throw httpError(400, 'Position title is required.', 'title');
  const key = norm.titleKey(title);
  const clash = db.get('SELECT id FROM positions WHERE title_key = ? AND id <> ?', key, id);
  if (clash) throw httpError(409, `A position called "${title}" already exists.`, 'title');

  const description = patch.description != null ? norm.cleanText(patch.description, 500) : row.description;
  const maxChoices = patch.maxChoices != null ? Math.min(Math.max(1, Number(patch.maxChoices) || 1), 20) : row.max_choices;
  const sortOrder = patch.sortOrder != null ? Number(patch.sortOrder) : row.sort_order;
  const flags = patch.active != null ? bits.set(row.flags, POSITION.ACTIVE, !!patch.active) : row.flags;

  db.run(
    `UPDATE positions SET title = ?, title_key = ?, description = ?, variable_name = ?, max_choices = ?, sort_order = ?, flags = ?, updated_at = ?
     WHERE id = ?`,
    title,
    key,
    description,
    patch.variableName != null ? norm.clean(patch.variableName, 120) : row.variable_name || '',
    maxChoices,
    sortOrder,
    flags,
    Date.now(),
    id
  );
  db.audit(AUDIT.ADMIN, 'admin', 'position:update', { id, title });
  return db.get('SELECT * FROM positions WHERE id = ?', id);
}

function deletePosition(id) {
  assertEditable();
  const row = db.get('SELECT * FROM positions WHERE id = ?', id);
  if (!row) throw httpError(404, 'Position not found.');
  const votes = db.get('SELECT COUNT(*) AS n FROM votes WHERE position_id = ?', id).n;
  if (votes > 0) throw httpError(409, `That position already has ${votes} vote(s) and cannot be deleted.`);
  db.run('DELETE FROM positions WHERE id = ?', id); // runners cascade
  db.audit(AUDIT.ADMIN, 'admin', 'position:delete', { id, title: row.title });
  return { deleted: true };
}

function reorderPositions(ids) {
  assertEditable();
  db.tx(() => {
    ids.forEach((id, index) => db.run('UPDATE positions SET sort_order = ?, updated_at = ? WHERE id = ?', index, Date.now(), Number(id)));
  });
  return listPositions();
}

/* ------------------------------------------------------------------ *
 * Runners
 * ------------------------------------------------------------------ */
function listRunners(positionId = null) {
  return positionId
    ? db.all('SELECT * FROM runners WHERE position_id = ? ORDER BY sort_order, id', positionId)
    : db.all('SELECT * FROM runners ORDER BY position_id, sort_order, id');
}

function createRunner(input) {
  assertEditable();
  const positionId = Number(input.positionId);
  const position = db.get('SELECT * FROM positions WHERE id = ?', positionId);
  if (!position) throw httpError(404, 'That position does not exist.', 'positionId');

  const fullName = norm.clean(input.fullName, 120);
  if (!fullName) throw httpError(400, 'Runner full name is required.', 'fullName');
  const key = norm.nameKey(fullName);
  if (db.get('SELECT id FROM runners WHERE position_id = ? AND name_key = ?', positionId, key)) {
    throw httpError(409, `"${fullName}" is already running for ${position.title}.`, 'fullName');
  }

  const now = Date.now();
  const order =
    input.sortOrder != null
      ? Number(input.sortOrder)
      : db.get('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM runners WHERE position_id = ?', positionId).n || 0;

  const res = db.run(
    `INSERT INTO runners(position_id, full_name, name_key, course, year_level, partylist, description, photo, sort_order, flags, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    positionId,
    fullName,
    key,
    norm.clean(input.course, 80),
    norm.clean(input.yearLevel, 40),
    norm.clean(input.partylist, 80),
    norm.cleanText(input.description, 1200),
    norm.clean(input.photo, 300),
    order,
    RUNNER.ACTIVE,
    now,
    now
  );
  return db.get('SELECT * FROM runners WHERE id = ?', res.lastInsertRowid);
}

/**
 * Batch add — one transaction, per-row outcome reported back.
 * A single bad row never loses the whole paste.
 */
function batchAddRunners(rows) {
  assertEditable();
  const results = [];
  db.tx(() => {
    for (const row of rows) {
      try {
        const created = createRunnerInner(row);
        results.push({ ok: true, name: created.full_name, id: created.id });
      } catch (err) {
        results.push({ ok: false, name: norm.clean(row.fullName, 120) || '(blank)', error: err.message });
      }
    }
  });
  const added = results.filter((r) => r.ok).length;
  db.audit(AUDIT.ADMIN, 'admin', 'runner:batch', { added, failed: results.length - added });
  return { added, failed: results.length - added, results };
}

/** createRunner without the transaction/lock checks — used inside batch. */
function createRunnerInner(input) {
  const positionId = Number(input.positionId);
  const position = db.get('SELECT * FROM positions WHERE id = ?', positionId);
  if (!position) throw new Error('position does not exist');
  const fullName = norm.clean(input.fullName, 120);
  if (!fullName) throw new Error('full name is required');
  const key = norm.nameKey(fullName);
  if (db.get('SELECT id FROM runners WHERE position_id = ? AND name_key = ?', positionId, key)) {
    throw new Error(`already running for ${position.title}`);
  }
  const now = Date.now();
  const order =
    input.sortOrder != null
      ? Number(input.sortOrder)
      : db.get('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM runners WHERE position_id = ?', positionId).n || 0;
  const res = db.run(
    `INSERT INTO runners(position_id, full_name, name_key, course, year_level, partylist, description, photo, sort_order, flags, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    positionId,
    fullName,
    key,
    norm.clean(input.course, 80),
    norm.clean(input.yearLevel, 40),
    norm.clean(input.partylist, 80),
    norm.cleanText(input.description, 1200),
    norm.clean(input.photo, 300),
    order,
    RUNNER.ACTIVE,
    now,
    now
  );
  return db.get('SELECT * FROM runners WHERE id = ?', res.lastInsertRowid);
}

function updateRunner(id, patch) {
  assertEditable();
  const row = db.get('SELECT * FROM runners WHERE id = ?', id);
  if (!row) throw httpError(404, 'Runner not found.');

  const fullName = patch.fullName != null ? norm.clean(patch.fullName, 120) : row.full_name;
  if (!fullName) throw httpError(400, 'Runner full name is required.', 'fullName');
  const positionId = patch.positionId != null ? Number(patch.positionId) : row.position_id;
  const key = norm.nameKey(fullName);
  const clash = db.get('SELECT id FROM runners WHERE position_id = ? AND name_key = ? AND id <> ?', positionId, key, id);
  if (clash) throw httpError(409, `"${fullName}" is already running for that position.`, 'fullName');

  db.run(
    `UPDATE runners SET position_id = ?, full_name = ?, name_key = ?, course = ?, year_level = ?,
            partylist = ?, description = ?, photo = ?, sort_order = ?, flags = ?, updated_at = ?
     WHERE id = ?`,
    positionId,
    fullName,
    key,
    patch.course != null ? norm.clean(patch.course, 80) : row.course,
    patch.yearLevel != null ? norm.clean(patch.yearLevel, 40) : row.year_level,
    patch.partylist != null ? norm.clean(patch.partylist, 80) : row.partylist,
    patch.description != null ? norm.cleanText(patch.description, 1200) : row.description,
    patch.photo != null ? norm.clean(patch.photo, 300) : row.photo,
    patch.sortOrder != null ? Number(patch.sortOrder) : row.sort_order,
    patch.active != null ? bits.set(row.flags, RUNNER.ACTIVE, !!patch.active) : row.flags,
    Date.now(),
    id
  );
  return db.get('SELECT * FROM runners WHERE id = ?', id);
}

/**
 * Set a candidate's photo. Deliberately NOT behind assertEditable: a photo
 * cannot change who is running or alter a vote, and "the picture is missing"
 * is exactly the kind of thing you discover once voting has already started.
 * Every change is audited.
 */
function setRunnerPhoto(id, photo) {
  const row = db.get('SELECT * FROM runners WHERE id = ?', id);
  if (!row) throw httpError(404, 'Runner not found.');
  const value = norm.clean(photo, 300);
  db.run('UPDATE runners SET photo = ?, updated_at = ? WHERE id = ?', value, Date.now(), id);
  db.audit(AUDIT.ADMIN, 'admin', 'runner:photo', { id, name: row.full_name, photo: value });
  return db.get('SELECT * FROM runners WHERE id = ?', id);
}

function deleteRunner(id) {
  assertEditable();
  const row = db.get('SELECT * FROM runners WHERE id = ?', id);
  if (!row) throw httpError(404, 'Runner not found.');
  const votes = db.get('SELECT COUNT(*) AS n FROM votes WHERE runner_id = ?', id).n;
  if (votes > 0) throw httpError(409, `${row.full_name} already has ${votes} vote(s) and cannot be deleted.`);
  db.run('DELETE FROM runners WHERE id = ?', id);
  return { deleted: true };
}

/* ------------------------------------------------------------------ *
 * Ballot payload for voters
 * ------------------------------------------------------------------ */
/**
 * Only positions that are active AND have at least one active runner can be
 * required — you cannot ask someone to vote in a race with no candidates.
 */
function votablePositions() {
  const positions = listPositions({ activeOnly: true });
  const out = [];
  for (const position of positions) {
    const runners = db.all('SELECT * FROM runners WHERE position_id = ? AND (flags & 1) = 1 ORDER BY sort_order, id', position.id);
    if (runners.length > 0) out.push({ position, runners });
  }
  return out;
}

/** The mask every voter must complete. No abstaining: all bits required. */
function requiredMask() {
  return bits.BitMask.fromBits(votablePositions().map((entry) => entry.position.bit_index));
}

function ballotPayload(student = null) {
  const groups = votablePositions();
  const voted = new bits.BitMask(student ? student.voted_mask : 0n);
  return {
    positions: groups.map(({ position, runners }) => ({
      id: position.id,
      title: position.title,
      description: position.description,
      bitIndex: position.bit_index,
      maxChoices: position.max_choices,
      completed: voted.test(position.bit_index),
      runners: runners.map((runner) => ({
        id: runner.id,
        positionId: runner.position_id,
        fullName: runner.full_name,
        course: runner.course,
        yearLevel: runner.year_level,
        partylist: runner.partylist,
        description: runner.description,
        photo: runner.photo,
      })),
    })),
    requiredMask: requiredMask().toHex(),
    votedMask: voted.toHex(),
    totalPositions: groups.length,
    allowAbstain: abstainAllowed(),
  };
}

/* ------------------------------------------------------------------ *
 * Casting a ballot
 * ------------------------------------------------------------------ */
/**
 * @param {number} studentId
 * @param {Array<{positionId:number, runnerIds:number[]}>} selections
 */
function submitBallot(studentId, selections) {
  const state = getState();
  if (!votingAllowed(state)) {
    const info = stateInfo(state);
    if (info.paused) throw httpError(409, 'Voting is paused. Please wait for the administrator.');
    if (info.closed) throw httpError(409, 'The ballot is closed. No further votes can be cast.');
    throw httpError(409, 'The ballot is not open yet.');
  }
  if (!Array.isArray(selections) || selections.length === 0) {
    throw httpError(400, 'No selections were received.');
  }

  const groups = votablePositions();
  const byId = new Map(groups.map((entry) => [entry.position.id, entry]));
  const required = bits.BitMask.fromBits(groups.map((entry) => entry.position.bit_index));
  const allowAbstain = abstainAllowed();

  // --- validate the shape of the submission before touching the database ---
  const submit = new bits.BitMask();
  const normalised = [];
  for (const selection of selections) {
    const entry = byId.get(Number(selection.positionId));
    if (!entry) throw httpError(400, 'Your ballot refers to a position that is no longer available. Please refresh.');

    const runnerIds = [...new Set((selection.runnerIds || []).map(Number).filter(Boolean))];
    const need = entry.position.max_choices;

    if (allowAbstain) {
      // Blank is a legitimate answer; anything else must still fit the seat count.
      if (runnerIds.length > need) {
        throw httpError(400, `You may choose at most ${need} candidate(s) for ${entry.position.title}.`);
      }
    } else if (runnerIds.length !== need) {
      throw httpError(
        400,
        need === 1
          ? `Choose one candidate for ${entry.position.title}. Abstaining is not allowed.`
          : `Choose exactly ${need} candidates for ${entry.position.title}.`
      );
    }
    const valid = new Set(entry.runners.map((runner) => runner.id));
    for (const runnerId of runnerIds) {
      if (!valid.has(runnerId)) throw httpError(400, `An invalid candidate was selected for ${entry.position.title}.`);
    }
    if (submit.test(entry.position.bit_index)) {
      throw httpError(400, `${entry.position.title} appears twice in your ballot.`);
    }
    submit.setBit(entry.position.bit_index);
    normalised.push({ position: entry.position, runnerIds });
  }

  // --- every position must be DECIDED, whether that decision is a candidate or
  // an abstention. The mask covering `required` is what guarantees a ballot is
  // finalised in one submission, so nobody can "abstain" now and quietly come
  // back to vote in that race later.
  if (!submit.contains(required)) {
    const missing = required.without(submit).bits();
    const names = groups.filter((entry) => missing.includes(entry.position.bit_index)).map((entry) => entry.position.title);
    throw httpError(
      400,
      allowAbstain
        ? `Your ballot is missing: ${names.join(', ')}. Choose a candidate or tick "Abstain" for each one.`
        : `You still need to choose for: ${names.join(', ')}. Abstaining is not allowed.`
    );
  }

  // --- the atomic part ---
  return db.tx(() => {
    const student = db.get('SELECT * FROM students WHERE id = ?', studentId);
    if (!student) throw httpError(404, 'Your account was not found.');
    if (bits.has(student.flags, ACCOUNT.SUSPENDED)) throw httpError(403, 'This account has been suspended.');

    const voted = new bits.BitMask(student.voted_mask);

    // THE duplicate-vote check: any overlap at all is a rejection.
    if (voted.intersects(submit)) {
      const overlap = voted.and(submit).bits();
      const names = groups.filter((entry) => overlap.includes(entry.position.bit_index)).map((entry) => entry.position.title);
      db.audit(AUDIT.SECURITY | AUDIT.VOTE, student.student_no, 'duplicate-vote-blocked', { positions: names });
      throw httpError(409, `You have already voted for: ${names.join(', ')}. Each ballot can only be cast once.`);
    }

    const now = Date.now();
    const receipt = security.makeReceipt();
    let prevHash = security.lastChainHash();

    for (const { position, runnerIds } of normalised) {
      if (runnerIds.length === 0) {
        // An abstention carries no hash-chain entry: there is no vote to protect,
        // only a decision to record so the position cannot be revisited.
        db.run(
          'INSERT INTO abstentions(student_id, position_id, cast_at, receipt) VALUES (?, ?, ?, ?)',
          student.id,
          position.id,
          now,
          receipt
        );
        continue;
      }
      for (const runnerId of runnerIds) {
        const payload = { s: student.id, p: position.id, r: runnerId, t: now };
        const hash = security.chainHash(prevHash, payload);
        db.run(
          `INSERT INTO votes(student_id, position_id, runner_id, cast_at, receipt, prev_hash, hash)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          student.id,
          position.id,
          runnerId,
          now,
          receipt,
          prevHash,
          hash
        );
        prevHash = hash;
      }
    }

    // votedMask |= submitMask
    const nextMask = voted.or(submit);
    let flags = bits.add(student.flags, ACCOUNT.VOTED_ANY);
    if (nextMask.contains(required)) flags = bits.add(flags, ACCOUNT.VOTED_ALL);

    db.run('UPDATE students SET voted_mask = ?, flags = ?, updated_at = ? WHERE id = ?', nextMask.toHex(), flags, now, student.id);
    db.run('DELETE FROM drafts WHERE student_id = ?', student.id);
    db.audit(AUDIT.VOTE, student.student_no, 'ballot-cast', {
      receipt,
      positions: normalised.length,
      mask: nextMask.toHex(),
    });

    return {
      receipt,
      castAt: now,
      votedMask: nextMask.toHex(),
      complete: nextMask.contains(required),
      positions: normalised.map(({ position, runnerIds }) => ({
        positionId: position.id,
        title: position.title,
        abstained: runnerIds.length === 0,
        runners: runnerIds.map((id) => {
          const runner = db.get('SELECT full_name, course, year_level FROM runners WHERE id = ?', id);
          return { id, fullName: runner?.full_name || '', course: runner?.course || '', yearLevel: runner?.year_level || '' };
        }),
      })),
    };
  });
}

/** What a voter already cast — shown on the "you have voted" screen. */
function receiptFor(studentId) {
  const rows = db.all(
    `SELECT v.receipt, v.cast_at, p.title AS position, p.sort_order, p.id AS pid,
            r.full_name AS runner, r.course, r.year_level, 0 AS abstained
     FROM votes v
     JOIN positions p ON p.id = v.position_id
     JOIN runners  r ON r.id = v.runner_id
     WHERE v.student_id = ?
     UNION ALL
     SELECT a.receipt, a.cast_at, p.title AS position, p.sort_order, p.id AS pid,
            '' AS runner, '' AS course, '' AS year_level, 1 AS abstained
     FROM abstentions a
     JOIN positions p ON p.id = a.position_id
     WHERE a.student_id = ?
     ORDER BY sort_order, pid`,
    studentId,
    studentId
  );
  if (!rows.length) return null;
  return { receipt: rows[0].receipt, castAt: rows[0].cast_at, entries: rows };
}

/* ------------------------------------------------------------------ *
 * Drafts (refresh / accidental-close recovery)
 * ------------------------------------------------------------------ */
function saveDraft(studentId, payload) {
  db.run(
    `INSERT INTO drafts(student_id, payload, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(student_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
    studentId,
    JSON.stringify(payload || {}),
    Date.now()
  );
}

function loadDraft(studentId) {
  const row = db.get('SELECT payload, updated_at FROM drafts WHERE student_id = ?', studentId);
  if (!row) return null;
  try {
    return { payload: JSON.parse(row.payload), updatedAt: row.updated_at };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Clearing votes (test runs and re-votes)
 * ------------------------------------------------------------------ */
/**
 * Wipe every vote and let everyone vote again.
 *
 * Deliberately allowed while the ballot is OPEN: the moment you need this is
 * mid-test-run, and forcing a close first is what made the button useless.
 * The guard rails are the typed confirmation in the UI, an automatic database
 * backup, and a loud audit entry -- not an artificial state restriction.
 */
function clearAllVotes() {
  const before = db.get('SELECT COUNT(*) AS n FROM votes').n;
  db.tx(() => {
    db.run('DELETE FROM votes');
    db.run('DELETE FROM abstentions');
    db.run('DELETE FROM drafts');
    db.run(
      'UPDATE students SET voted_mask = ?, flags = (flags & ~?), updated_at = ?',
      '00',
      ACCOUNT.VOTED_ANY | ACCOUNT.VOTED_ALL,
      Date.now()
    );
  });
  // No rows left, so the chain restarts from genesis on its own.
  db.setSetting('chain_rebuilds', db.getSetting('chain_rebuilds', '0'));
  db.audit(AUDIT.ADMIN | AUDIT.SECURITY, 'admin', 'votes:cleared-all', { cleared: before });
  return { cleared: before, students: db.get('SELECT COUNT(*) AS n FROM students').n };
}

/**
 * Clear one student's ballot so they can vote again — the usual thing you want
 * while testing with a single account.
 */
function clearVotesFor(studentId) {
  const student = db.get('SELECT * FROM students WHERE id = ?', studentId);
  if (!student) throw httpError(404, 'Student not found.');
  const before =
    db.get('SELECT COUNT(*) AS n FROM votes WHERE student_id = ?', studentId).n +
    db.get('SELECT COUNT(*) AS n FROM abstentions WHERE student_id = ?', studentId).n;
  if (!before) throw httpError(409, `${student.full_name} has not cast a ballot yet.`);

  db.tx(() => {
    db.run('DELETE FROM votes WHERE student_id = ?', studentId);
    db.run('DELETE FROM abstentions WHERE student_id = ?', studentId);
    db.run('DELETE FROM drafts WHERE student_id = ?', studentId);
    db.run(
      'UPDATE students SET voted_mask = ?, flags = (flags & ~?), updated_at = ? WHERE id = ?',
      '00',
      ACCOUNT.VOTED_ANY | ACCOUNT.VOTED_ALL,
      Date.now(),
      studentId
    );
  });

  // Removing rows from the middle of the chain breaks every link after them, so
  // re-anchor it. The rebuild is counted and audited: the Integrity tab shows it.
  const chain = security.rebuildChain();
  db.audit(AUDIT.ADMIN | AUDIT.SECURITY, 'admin', 'votes:cleared-one', {
    student: student.student_no,
    name: student.full_name,
    cleared: before,
    chainRebuilds: chain.rebuilds,
  });
  return { cleared: before, student: student.full_name, studentNo: student.student_no, chain };
}

/* ------------------------------------------------------------------ *
 * Results
 * ------------------------------------------------------------------ */
function results() {
  const positions = listPositions();
  const out = [];
  for (const position of positions) {
    const rows = db.all(
      `SELECT r.id, r.full_name, r.course, r.year_level, r.partylist, r.photo,
              (SELECT COUNT(*) FROM votes v WHERE v.runner_id = r.id) AS votes
       FROM runners r
       WHERE r.position_id = ?
       ORDER BY votes DESC, r.full_name ASC`,
      position.id
    );
    const total = rows.reduce((sum, row) => sum + row.votes, 0);
    const abstentions = db.get('SELECT COUNT(*) AS n FROM abstentions WHERE position_id = ?', position.id).n;
    const seats = position.max_choices;

    // Winners are the top `seats` candidates with at least one vote — not just
    // those matching the single highest score, which would under-fill a
    // multi-seat race (a 2-seat position with 2/1/1 has two winners, not one).
    const ranked = rows.filter((row) => row.votes > 0);
    const winners = ranked.slice(0, seats);

    // A tie only matters when it straddles the cut line: the last winner and
    // the first loser hold the same number of votes, so the seat is undecided.
    const lastIn = winners.length ? winners[winners.length - 1].votes : 0;
    const firstOut = ranked.length > seats ? ranked[seats].votes : null;
    const tie = firstOut !== null && firstOut === lastIn;

    const winnerIds = new Set(winners.map((row) => row.id));
    out.push({
      positionId: position.id,
      title: position.title,
      bitIndex: position.bit_index,
      maxChoices: seats,
      totalVotes: total,
      abstentions,
      tie,
      winners: winners.map((row) => ({ id: row.id, fullName: row.full_name, votes: row.votes })),
      runners: rows.map((row) => ({
        id: row.id,
        fullName: row.full_name,
        course: row.course,
        yearLevel: row.year_level,
        partylist: row.partylist,
        votes: row.votes,
        share: total ? Math.round((row.votes / total) * 1000) / 10 : 0,
        isWinner: winnerIds.has(row.id),
      })),
    });
  }
  return out;
}

function turnout() {
  const totalStudents = db.get('SELECT COUNT(*) AS n FROM students').n;
  const voted = db.get('SELECT COUNT(*) AS n FROM students WHERE (flags & ?) <> 0', ACCOUNT.VOTED_ALL).n;
  const partial = db.get('SELECT COUNT(*) AS n FROM students WHERE (flags & ?) <> 0 AND (flags & ?) = 0', ACCOUNT.VOTED_ANY, ACCOUNT.VOTED_ALL).n;
  const totalVotes = db.get('SELECT COUNT(*) AS n FROM votes').n;
  const totalAbstentions = db.get('SELECT COUNT(*) AS n FROM abstentions').n;
  return {
    totalStudents,
    voted,
    partial,
    notVoted: Math.max(0, totalStudents - voted - partial),
    totalVotes,
    totalAbstentions,
    percent: totalStudents ? Math.round((voted / totalStudents) * 1000) / 10 : 0,
  };
}

module.exports = {
  getState,
  setState,
  stateInfo,
  available,
  votingAllowed,
  abstainAllowed,
  transition,
  assertEditable,
  listPositions,
  createPosition,
  updatePosition,
  deletePosition,
  reorderPositions,
  listRunners,
  createRunner,
  batchAddRunners,
  updateRunner,
  setRunnerPhoto,
  deleteRunner,
  votablePositions,
  requiredMask,
  ballotPayload,
  submitBallot,
  receiptFor,
  saveDraft,
  loadDraft,
  clearAllVotes,
  clearVotesFor,
  results,
  turnout,
};
