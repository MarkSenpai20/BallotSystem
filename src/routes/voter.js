'use strict';
/**
 * voter.js — the ballot itself.
 */
const express = require('express');
const ballot = require('../services/ballot');
const realtime = require('../realtime');
const { requireVoter } = require('./auth');

const router = express.Router();

router.get('/state', (req, res) => {
  res.json(ballot.stateInfo());
});

router.get('/ballot', requireVoter, (req, res) => {
  res.json({ ...ballot.ballotPayload(req.student), state: ballot.stateInfo() });
});

/**
 * Draft autosave. Called on every selection change (debounced client-side), so
 * a browser crash costs at most a second of work — and the draft lives in SQL,
 * meaning the voter can even resume from a different device.
 */
router.post('/draft', requireVoter, (req, res, next) => {
  try {
    ballot.saveDraft(req.student.id, {
      selections: req.body?.selections || {},
      activePosition: req.body?.activePosition ?? null,
      stage: req.body?.stage || 'voting',
      savedAt: Date.now(),
    });
    res.json({ ok: true, savedAt: Date.now() });
  } catch (err) {
    next(err);
  }
});

router.get('/draft', requireVoter, (req, res) => {
  res.json(ballot.loadDraft(req.student.id) || { payload: null });
});

/** Server-side confirmation preview — the names shown must come from the DB. */
router.post('/review', requireVoter, (req, res, next) => {
  try {
    const selections = req.body?.selections || {};
    const groups = ballot.votablePositions();
    const out = [];
    let missing = 0;
    for (const { position, runners } of groups) {
      const chosen = (selections[String(position.id)] || []).map(Number);
      const picked = runners.filter((runner) => chosen.includes(runner.id));
      if (picked.length !== position.max_choices) missing += 1;
      out.push({
        positionId: position.id,
        title: position.title,
        maxChoices: position.max_choices,
        complete: picked.length === position.max_choices,
        runners: picked.map((runner) => ({
          id: runner.id,
          fullName: runner.full_name,
          course: runner.course,
          yearLevel: runner.year_level,
          partylist: runner.partylist,
          photo: runner.photo,
        })),
      });
    }
    res.json({ ok: missing === 0, missing, positions: out });
  } catch (err) {
    next(err);
  }
});

router.post('/submit', requireVoter, (req, res, next) => {
  try {
    const result = ballot.submitBallot(req.student.id, req.body?.selections || []);
    realtime.pushResults();
    res.json({ ok: true, ...result });
  } catch (err) {
    next(err);
  }
});

router.get('/receipt', requireVoter, (req, res) => {
  const receipt = ballot.receiptFor(req.student.id);
  if (!receipt) return res.status(404).json({ error: 'No ballot has been cast yet.' });
  res.json(receipt);
});

module.exports = { router };
