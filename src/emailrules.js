'use strict';
/**
 * emailrules.js — the admin-editable "valid email format" engine.
 *
 * An admin describes a format as a list of tokens, exactly the way the spec
 * phrases it:
 *
 *   String + . + 6 integers + @ + String + . + String + . + String + . + String
 *
 * which compiles to:
 *
 *   ^[A-Za-z]+\.[0-9]{6}@[A-Za-z]+\.[A-Za-z]+\.[A-Za-z]+\.[A-Za-z]+$
 *   -> matches  cruz.362890@laoag.sti.edu.ph
 *
 * Tokens are stored as JSON so a rule stays editable; the compiled pattern is
 * stored alongside so matching never has to re-parse.
 */

const TOKEN_TYPES = {
  string: { label: 'String', regex: '[A-Za-z]+' },
  alnum: { label: 'Letters+Numbers', regex: '[A-Za-z0-9]+' },
  digits: { label: 'integers', regex: '[0-9]+' },
  word: { label: 'Word (any)', regex: '[A-Za-z0-9_-]+' },
  any: { label: 'Anything', regex: '[^@\\s]+' },
  literal: { label: 'Literal', regex: null },
};

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** One token -> its regex fragment. */
function tokenToRegex(token) {
  if (!token || typeof token !== 'object') return '';
  const type = String(token.t || '').toLowerCase();

  if (type === 'literal') return escapeRegex(token.v ?? '');

  if (type === 'digits') {
    const n = Number(token.n);
    if (Number.isInteger(n) && n > 0 && n <= 64) return `[0-9]{${n}}`;
    const min = Number.isInteger(Number(token.min)) ? Number(token.min) : 1;
    const max = Number.isInteger(Number(token.max)) ? Number(token.max) : null;
    return max ? `[0-9]{${min},${max}}` : `[0-9]{${Math.max(1, min)},}`;
  }

  if (type === 'string' || type === 'alnum' || type === 'word' || type === 'any') {
    const base = TOKEN_TYPES[type].regex;
    const n = Number(token.n);
    if (Number.isInteger(n) && n > 0 && n <= 64) {
      // e.g. exactly 4 letters -> [A-Za-z]{4}
      return base.replace(/\+$/, `{${n}}`);
    }
    return base;
  }

  if (type === 'regex') {
    const raw = String(token.v || '');
    if (raw.length > 200) throw new Error('Custom pattern is too long.');
    return `(?:${raw})`;
  }

  return '';
}

/** Whole token list -> anchored, case-insensitive RegExp source. */
function compileTokens(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) throw new Error('A format needs at least one part.');
  if (tokens.length > 64) throw new Error('That format has too many parts.');
  const body = tokens.map(tokenToRegex).join('');
  if (!body) throw new Error('That format compiled to nothing.');
  const source = `^${body}$`;
  new RegExp(source, 'i'); // throws early if malformed
  return source;
}

/** Human-readable summary, in the spec's own notation. */
function describeTokens(tokens) {
  if (!Array.isArray(tokens)) return '';
  return tokens
    .map((token) => {
      const type = String(token.t || '').toLowerCase();
      if (type === 'literal') return `"${token.v}"`;
      if (type === 'digits') return token.n ? `${token.n} integers` : 'integers';
      if (type === 'regex') return `pattern(${token.v})`;
      const label = TOKEN_TYPES[type]?.label || type;
      return token.n ? `${token.n} ${label}` : label;
    })
    .join(' + ');
}

/**
 * Infer a token list from one real example address.
 * "cruz.362890@laoag.sti.edu.ph" -> String + "." + 6 integers + "@" + String ...
 * Digit runs become fixed-length (that is almost always the intent: a 6-digit
 * student number), letter runs stay variable-length.
 */
function inferTokens(sample) {
  const text = String(sample || '').trim();
  if (!text) throw new Error('Type an example address first.');
  const tokens = [];
  const re = /([A-Za-z]+)|([0-9]+)|([^A-Za-z0-9]+)/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (match[1]) tokens.push({ t: 'string' });
    else if (match[2]) tokens.push({ t: 'digits', n: match[2].length });
    else tokens.push({ t: 'literal', v: match[3] });
  }
  if (!tokens.length) throw new Error('Could not read that example.');
  return tokens;
}

/* ------------------------------------------------------------------ *
 * Matching
 * ------------------------------------------------------------------ */
const cache = new Map();

function regexFor(pattern) {
  let re = cache.get(pattern);
  if (!re) {
    re = new RegExp(pattern, 'i');
    cache.set(pattern, re);
  }
  return re;
}

/** Basic sanity that applies before any admin rule. */
function looksLikeEmail(email) {
  const value = String(email || '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 254;
}

/**
 * @param {string} email
 * @param {Array<{id:number,label:string,pattern:string,flags:number}>} rules enabled rules only
 * @returns {{ok:boolean, rule?:object, reason?:string}}
 */
function matchEmail(email, rules) {
  const value = String(email || '').trim();
  if (!looksLikeEmail(value)) return { ok: false, reason: 'That does not look like an email address.' };
  if (!rules || rules.length === 0) return { ok: true, rule: null };
  for (const rule of rules) {
    try {
      if (regexFor(rule.pattern).test(value)) return { ok: true, rule };
    } catch {
      /* a broken rule never blocks the others */
    }
  }
  return { ok: false, reason: 'That email does not match any accepted school email format.' };
}

module.exports = { TOKEN_TYPES, compileTokens, describeTokens, inferTokens, matchEmail, looksLikeEmail, escapeRegex };
