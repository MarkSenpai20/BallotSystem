'use strict';
/**
 * build.js — one dataset definition, four output formats.
 *
 * Everything the admin can export comes from `collect()`, so the CSV bundle,
 * the .sql dump and the Excel workbook can never disagree with each other.
 * Sheets/tables produced: Summary, Students, Positions, Candidates, Results,
 * Winners, Vote Log, Audit Trail (+ a Charts sheet in Excel).
 */
const JSZip = require('jszip');
const db = require('../db');
const bits = require('../bitwise');
const ballot = require('../services/ballot');
const security = require('../security');
const { ACCOUNT, AUDIT, EXPORT } = require('../flags');
const { Workbook, STYLE } = require('./xlsx');

const stampFor = (date = new Date()) =>
  `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}-${String(
    date.getHours()
  ).padStart(2, '0')}${String(date.getMinutes()).padStart(2, '0')}`;

const iso = (ms) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) : '');

/** Stable pseudonym for a voter, so a vote log can be published without names. */
function ballotCode(studentId) {
  return 'BLT-' + security.hmac('ballot:' + studentId).slice(0, 10).toUpperCase();
}

/* ------------------------------------------------------------------ *
 * Dataset collection
 * ------------------------------------------------------------------ */
/**
 * @param {{includeVoterIdentity?:boolean}} options
 *   includeVoterIdentity=false (default) writes the pseudonymous ballot code in
 *   the vote log instead of the student's name/number, so the export can be
 *   shared without breaking ballot secrecy. The admin can opt in explicitly.
 */
function collect(options = {}) {
  const includeIdentity = !!options.includeVoterIdentity;
  const settings = db.allSettings();
  const state = ballot.stateInfo();
  const turnout = ballot.turnout();
  const results = ballot.results();
  const chain = security.verifyChain();

  const summary = {
    name: 'Summary',
    columns: ['Item', 'Value'],
    rows: [
      ['System title', settings.system_title || 'STI Voting System'],
      ['Subtitle', settings.system_subtitle || ''],
      ['Exported at', iso(Date.now())],
      ['Ballot state', state.flags.join(' | ') || 'IDLE'],
      ['Ballot state mask', `${state.mask} (${state.binary})`],
      ['Registered students', turnout.totalStudents],
      ['Students who completed the ballot', turnout.voted],
      ['Students partially voted', turnout.partial],
      ['Students who have not voted', turnout.notVoted],
      ['Turnout %', turnout.percent],
      ['Total votes cast', turnout.totalVotes],
      ['Abstentions recorded', turnout.totalAbstentions],
      ['Abstaining allowed', db.getSetting('allow_abstain', '0') === '1' ? 'YES' : 'NO'],
      ['Positions', db.get('SELECT COUNT(*) AS n FROM positions').n],
      ['Candidates', db.get('SELECT COUNT(*) AS n FROM runners').n],
      ['Vote chain intact', chain.intact ? 'YES' : `NO (${chain.broken.length} broken)`],
    ],
  };

  const studentRows = db.all('SELECT * FROM students ORDER BY full_name COLLATE NOCASE');
  const students = {
    name: 'Students',
    columns: ['ID', 'Student No', 'Full Name', 'School Email', 'Course', 'Year', 'Status', 'Voted', 'Positions Voted', 'Voted Mask', 'Registered', 'Last Seen'],
    rows: studentRows.map((row) => {
      const mask = new bits.BitMask(row.voted_mask);
      return [
        row.id,
        row.student_no,
        row.full_name,
        row.email,
        row.course,
        row.year_level,
        bits.describe(row.flags, ACCOUNT).join(' | '),
        bits.has(row.flags, ACCOUNT.VOTED_ALL) ? 'COMPLETE' : bits.has(row.flags, ACCOUNT.VOTED_ANY) ? 'PARTIAL' : 'NOT VOTED',
        mask.count(),
        '0x' + mask.toHex().toUpperCase(),
        iso(row.created_at),
        iso(row.last_seen_at),
      ];
    }),
  };

  const positionRows = db.all('SELECT * FROM positions ORDER BY sort_order, id');
  const positions = {
    name: 'Positions',
    columns: ['ID', 'Title', 'Description', 'Bit Index', 'Bit Value', 'Seats', 'Candidates', 'Votes Cast', 'Abstentions', 'Order', 'Status'],
    rows: positionRows.map((row) => [
      row.id,
      row.title,
      row.description,
      row.bit_index,
      '0x' + (1n << BigInt(row.bit_index)).toString(16).toUpperCase(),
      row.max_choices,
      db.get('SELECT COUNT(*) AS n FROM runners WHERE position_id = ?', row.id).n,
      db.get('SELECT COUNT(*) AS n FROM votes WHERE position_id = ?', row.id).n,
      db.get('SELECT COUNT(*) AS n FROM abstentions WHERE position_id = ?', row.id).n,
      row.sort_order,
      row.flags & 1 ? 'ACTIVE' : 'HIDDEN',
    ]),
  };

  const candidateRows = db.all(
    `SELECT r.*, p.title AS position_title, p.sort_order AS position_order,
            (SELECT COUNT(*) FROM votes v WHERE v.runner_id = r.id) AS votes
     FROM runners r JOIN positions p ON p.id = r.position_id
     ORDER BY p.sort_order, p.id, votes DESC, r.full_name`
  );
  const candidates = {
    name: 'Candidates',
    columns: ['ID', 'Position', 'Full Name', 'Course', 'Year', 'Partylist', 'Description', 'Photo', 'Votes', 'Status'],
    rows: candidateRows.map((row) => [
      row.id,
      row.position_title,
      row.full_name,
      row.course,
      row.year_level,
      row.partylist,
      row.description,
      row.photo,
      row.votes,
      row.flags & 1 ? 'ACTIVE' : 'WITHDRAWN',
    ]),
  };

  const resultRows = [];
  for (const result of results) {
    for (const runner of result.runners) {
      resultRows.push([
        result.title,
        runner.fullName,
        runner.course,
        runner.yearLevel,
        runner.partylist,
        runner.votes,
        runner.share / 100,
        runner.isWinner ? 'WINNER' : '',
      ]);
    }
    // Abstentions are reported alongside the candidates, never folded into them.
    if (result.abstentions) {
      resultRows.push([result.title, '(abstained)', '', '', '', result.abstentions, 0, 'ABSTAIN']);
    }
  }
  const resultsTable = {
    name: 'Results',
    columns: ['Position', 'Candidate', 'Course', 'Year', 'Partylist', 'Votes', 'Share', 'Outcome'],
    rows: resultRows,
    percentColumns: [6],
  };

  const winners = {
    name: 'Winners',
    columns: ['Position', 'Winner', 'Votes', 'Total Votes for Position', 'Share', 'Note'],
    rows: results.flatMap((result) =>
      result.winners.length
        ? result.winners.map((winner) => [
            result.title,
            winner.fullName,
            winner.votes,
            result.totalVotes,
            result.totalVotes ? winner.votes / result.totalVotes : 0,
            result.tie ? 'TIE — needs resolution' : '',
          ])
        : [[result.title, '(no votes cast)', 0, 0, 0, '']]
    ),
    percentColumns: [4],
  };

  const voteRows = db.all(
    `SELECT v.id, v.student_id, v.cast_at, v.receipt, v.hash, s.student_no, s.full_name AS voter,
            p.title AS position, r.full_name AS candidate
     FROM votes v
     JOIN students s ON s.id = v.student_id
     JOIN positions p ON p.id = v.position_id
     JOIN runners  r ON r.id = v.runner_id
     ORDER BY v.id`
  );
  const abstentionRows = db.all(
    `SELECT a.id, a.student_id, a.cast_at, a.receipt, s.student_no, s.full_name AS voter, p.title AS position
     FROM abstentions a
     JOIN students s ON s.id = a.student_id
     JOIN positions p ON p.id = a.position_id
     ORDER BY a.id`
  );
  for (const row of abstentionRows) {
    voteRows.push({
      id: 'A' + row.id,
      student_id: row.student_id,
      cast_at: row.cast_at,
      receipt: row.receipt,
      hash: '',
      student_no: row.student_no,
      voter: row.voter,
      position: row.position,
      candidate: '(abstained)',
    });
  }

  const voteLog = {
    name: 'Vote Log',
    columns: includeIdentity
      ? ['Vote ID', 'Student No', 'Voter', 'Position', 'Candidate', 'Cast At', 'Receipt', 'Chain Hash']
      : ['Vote ID', 'Ballot Code', 'Position', 'Candidate', 'Cast At', 'Receipt', 'Chain Hash'],
    rows: voteRows.map((row) =>
      includeIdentity
        ? [row.id, row.student_no, row.voter, row.position, row.candidate, iso(row.cast_at), row.receipt, (row.hash || '').slice(0, 16)]
        : [row.id, ballotCode(row.student_id), row.position, row.candidate, iso(row.cast_at), row.receipt, (row.hash || '').slice(0, 16)]
    ),
    note: includeIdentity
      ? 'Voter identities included at the administrator’s request.'
      : 'Voter identities replaced with stable ballot codes to preserve ballot secrecy.',
  };

  const auditRows = db.all('SELECT * FROM audit ORDER BY id DESC LIMIT 5000');
  const audit = {
    name: 'Audit Trail',
    columns: ['ID', 'At', 'Events', 'Actor', 'Subject', 'Detail'],
    rows: auditRows.map((row) => [row.id, iso(row.at), bits.describe(row.event_flags, AUDIT).join(' | '), row.actor, row.subject, row.detail]),
  };

  return {
    meta: {
      title: settings.system_title || 'STI Voting System',
      subtitle: settings.system_subtitle || '',
      exportedAt: Date.now(),
      state,
      turnout,
      chain,
      includeIdentity,
    },
    results,
    tables: [summary, students, positions, candidates, resultsTable, winners, voteLog, audit],
  };
}

/* ------------------------------------------------------------------ *
 * CSV
 * ------------------------------------------------------------------ */
function csvCell(value) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  // Neutralise spreadsheet formula injection from imported free text.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(table) {
  const lines = [table.columns.map(csvCell).join(',')];
  for (const row of table.rows) lines.push(row.map(csvCell).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

/* ------------------------------------------------------------------ *
 * SQL
 * ------------------------------------------------------------------ */
function sqlLiteral(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** Full portable dump: schema + data, restorable with `sqlite3 new.db < dump.sql`. */
function toSql(data) {
  const tables = ['settings', 'students', 'positions', 'runners', 'votes', 'abstentions', 'email_rules', 'audit'];
  const out = [
    '-- ' + data.meta.title + ' — SQL export',
    '-- Generated ' + iso(data.meta.exportedAt),
    '-- Restore with:  sqlite3 restored.db < this-file.sql',
    'PRAGMA foreign_keys = OFF;',
    'BEGIN TRANSACTION;',
    '',
    '-- ---------- schema ----------',
    db.SCHEMA.trim(),
    '',
    '-- ---------- data ----------',
  ];

  for (const table of tables) {
    const rows = db.all(`SELECT * FROM ${table}`);
    out.push(`-- ${table}: ${rows.length} row(s)`);
    out.push(`DELETE FROM ${table};`);
    for (const row of rows) {
      const cols = Object.keys(row);
      out.push(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => sqlLiteral(row[c])).join(', ')});`);
    }
    out.push('');
  }

  // Convenience views so the dump is useful the moment it is restored.
  out.push('-- ---------- reporting views ----------');
  out.push(`DROP VIEW IF EXISTS v_results;
CREATE VIEW v_results AS
SELECT p.title AS position, r.full_name AS candidate, r.course, r.year_level,
       COUNT(v.id) AS votes
FROM positions p
JOIN runners r ON r.position_id = p.id
LEFT JOIN votes v ON v.runner_id = r.id
GROUP BY p.id, r.id
ORDER BY p.sort_order, votes DESC;`);
  out.push(`DROP VIEW IF EXISTS v_turnout;
CREATE VIEW v_turnout AS
SELECT COUNT(*) AS registered,
       SUM(CASE WHEN (flags & 8) <> 0 THEN 1 ELSE 0 END) AS completed,
       SUM(CASE WHEN (flags & 4) <> 0 AND (flags & 8) = 0 THEN 1 ELSE 0 END) AS partial
FROM students;`);
  out.push('');
  out.push('COMMIT;');
  out.push('PRAGMA foreign_keys = ON;');
  return out.join('\n');
}

/* ------------------------------------------------------------------ *
 * XLSX
 * ------------------------------------------------------------------ */
async function toXlsx(data, { withCharts = true } = {}) {
  const wb = new Workbook();

  for (const table of data.tables) {
    const sheet = wb.addSheet(table.name);
    sheet.setColumns(
      table.columns.map((col) => ({
        width: Math.min(46, Math.max(12, String(col).length + 6, ...table.rows.slice(0, 200).map((r, i) => String(r[table.columns.indexOf(col)] ?? '').length + 2))),
      }))
    );
    sheet.addRow([{ v: `${data.meta.title} — ${table.name}`, s: STYLE.TITLE }]);
    sheet.addRow([{ v: `Exported ${iso(data.meta.exportedAt)}${table.note ? ' · ' + table.note : ''}`, s: STYLE.MUTED }]);
    sheet.addBlank(1);
    const headerRow = sheet.addRow(table.columns.map((col) => ({ v: col, s: STYLE.HEADER })), { height: 20 });
    for (const row of table.rows) {
      sheet.addRow(
        row.map((value, i) => {
          if (table.percentColumns && table.percentColumns.includes(i)) return { v: Number(value) || 0, s: STYLE.PERCENT };
          if (String(row[row.length - 1]) === 'WINNER' && i <= 1) return { v: value, s: STYLE.WINNER };
          return { v: value, s: STYLE.BODY };
        })
      );
    }
    sheet.freezeRows(headerRow);
    sheet.setAutoFilter(headerRow, table.columns.length);
  }

  if (withCharts) {
    const chartData = wb.addSheet('Chart Data');
    chartData.setColumns([{ width: 34 }, { width: 12 }]);
    chartData.addRow([{ v: 'Chart source data', s: STYLE.TITLE }]);
    chartData.addRow([{ v: 'Feeds the charts on the Charts sheet — edit here and the charts follow.', s: STYLE.MUTED }]);
    chartData.addBlank(1);

    const charts = wb.addSheet('Charts');
    charts.setColumns([{ width: 12 }]);
    charts.addRow([{ v: `${data.meta.title} — Charts`, s: STYLE.TITLE }]);
    charts.addRow([{ v: `Turnout and per-position results as of ${iso(data.meta.exportedAt)}`, s: STYLE.MUTED }]);

    let anchorRow = 3;

    // --- turnout pie ---
    const turnout = data.meta.turnout;
    chartData.addRow([{ v: 'Turnout', s: STYLE.HEADER }, { v: 'Students', s: STYLE.HEADER }]);
    const turnoutFrom = chartData.rowCount + 1;
    chartData.addRow([{ v: 'Completed ballot', s: STYLE.BODY }, { v: turnout.voted, s: STYLE.BODY }]);
    chartData.addRow([{ v: 'Partially voted', s: STYLE.BODY }, { v: turnout.partial, s: STYLE.BODY }]);
    chartData.addRow([{ v: 'Not yet voted', s: STYLE.BODY }, { v: turnout.notVoted, s: STYLE.BODY }]);
    const turnoutTo = chartData.rowCount;

    wb.addChart({
      sheet: 'Charts',
      type: 'pie',
      title: `Voter turnout — ${turnout.percent}% completed`,
      categories: { sheet: 'Chart Data', col: 0, from: turnoutFrom, to: turnoutTo, values: ['Completed ballot', 'Partially voted', 'Not yet voted'] },
      values: { sheet: 'Chart Data', col: 1, from: turnoutFrom, to: turnoutTo, values: [turnout.voted, turnout.partial, turnout.notVoted], name: 'Students' },
      anchor: { col: 0, row: anchorRow, width: 9, height: 18 },
    });
    anchorRow += 19;
    chartData.addBlank(1);

    // --- one bar chart per position ---
    for (const result of data.results) {
      if (!result.runners.length) continue;
      chartData.addRow([{ v: result.title, s: STYLE.HEADER }, { v: 'Votes', s: STYLE.HEADER }]);
      const from = chartData.rowCount + 1;
      for (const runner of result.runners) {
        chartData.addRow([{ v: runner.fullName, s: STYLE.BODY }, { v: runner.votes, s: STYLE.BODY }]);
      }
      if (result.abstentions) {
        chartData.addRow([{ v: '(abstained)', s: STYLE.BODY }, { v: result.abstentions, s: STYLE.BODY }]);
      }
      const to = chartData.rowCount;
      const highlight = result.runners.map((runner, i) => (runner.isWinner ? i : -1)).filter((i) => i >= 0);

      wb.addChart({
        sheet: 'Charts',
        type: 'bar',
        title: `${result.title} — ${result.totalVotes} vote(s)`,
        horizontal: result.runners.length > 6,
        highlight,
        categories: {
          sheet: 'Chart Data', col: 0, from, to,
          values: result.runners.map((r) => r.fullName).concat(result.abstentions ? ['(abstained)'] : []),
        },
        values: {
          sheet: 'Chart Data', col: 1, from, to,
          values: result.runners.map((r) => r.votes).concat(result.abstentions ? [result.abstentions] : []),
          name: 'Votes',
        },
        anchor: { col: 0, row: anchorRow, width: 9, height: 18 },
      });
      anchorRow += 19;
      chartData.addBlank(1);
    }
  }

  return wb.toBuffer();
}

/* ------------------------------------------------------------------ *
 * Bundle
 * ------------------------------------------------------------------ */
function slug(text) {
  return String(text || 'export')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'export';
}

/**
 * @param {number} formatMask bitmask of EXPORT.CSV | EXPORT.SQL | EXPORT.XLSX | EXPORT.CHARTS
 * @returns {{filename:string, mime:string, buffer:Buffer}}
 */
async function bundle(formatMask, options = {}) {
  const data = collect(options);
  const stamp = stampFor();
  const base = slug(data.meta.title);
  const wantCsv = bits.has(formatMask, EXPORT.CSV);
  const wantSql = bits.has(formatMask, EXPORT.SQL);
  const wantXlsx = bits.has(formatMask, EXPORT.XLSX);
  const withCharts = bits.has(formatMask, EXPORT.CHARTS);
  const selected = [wantCsv, wantSql, wantXlsx].filter(Boolean).length;

  // Single format, single file — no pointless zip around one document.
  if (selected === 1 && wantXlsx) {
    return {
      filename: `${base}-${stamp}.xlsx`,
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: await toXlsx(data, { withCharts }),
    };
  }
  if (selected === 1 && wantSql) {
    return { filename: `${base}-${stamp}.sql`, mime: 'application/sql', buffer: Buffer.from(toSql(data), 'utf8') };
  }

  const zip = new JSZip();
  const readme = [
    `${data.meta.title} — election export`,
    `Generated: ${iso(data.meta.exportedAt)}`,
    `Ballot state: ${data.meta.state.flags.join(' | ') || 'IDLE'} (mask ${data.meta.state.mask}, ${data.meta.state.binary})`,
    `Turnout: ${data.meta.turnout.voted}/${data.meta.turnout.totalStudents} completed (${data.meta.turnout.percent}%)`,
    `Vote chain: ${data.meta.chain.intact ? 'intact' : 'BROKEN — ' + data.meta.chain.broken.length + ' row(s)'}`,
    `Vote log identities: ${data.meta.includeIdentity ? 'included' : 'pseudonymous ballot codes'}`,
    '',
    'Contents:',
  ];

  if (wantCsv) {
    for (const table of data.tables) {
      zip.file(`csv/${slug(table.name)}.csv`, toCsv(table));
      readme.push(`  csv/${slug(table.name)}.csv — ${table.rows.length} row(s)`);
    }
  }
  if (wantSql) {
    zip.file(`sql/${base}-${stamp}.sql`, toSql(data));
    readme.push(`  sql/${base}-${stamp}.sql — schema + data + reporting views`);
  }
  if (wantXlsx) {
    zip.file(`excel/${base}-${stamp}.xlsx`, await toXlsx(data, { withCharts }));
    readme.push(`  excel/${base}-${stamp}.xlsx — one sheet per table${withCharts ? ' + native charts' : ''}`);
  }
  zip.file('README.txt', readme.join('\n'));

  return {
    filename: `${base}-export-${stamp}.zip`,
    mime: 'application/zip',
    buffer: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
  };
}

module.exports = { collect, toCsv, toSql, toXlsx, bundle, ballotCode, iso, stampFor };
