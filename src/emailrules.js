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

/**
 * One token -> its regex fragment.
 *
 * Character classes come from VOCAB so the keyword an admin types, the summary
 * they read back, and the regex that actually runs can never drift apart.
 * `digits` is kept as a synonym of `decimal` for rules saved by earlier versions.
 */
function tokenToRegex(token) {
  if (!token || typeof token !== 'object') return '';
  const raw = String(token.t || '').toLowerCase();
  const type = raw === 'digits' ? 'decimal' : raw;

  if (type === 'literal') return escapeRegex(token.v ?? '');

  if (type === 'regex') {
    const source = String(token.v || '');
    if (source.length > 200) throw new Error('Custom pattern is too long.');
    return `(?:${source})`;
  }

  const spec = VOCAB[type];
  if (!spec) return '';

  // "[A-Za-z]+" -> "[A-Za-z]"  so a length can be applied to the class
  const charClass = spec.regex.replace(/\+$/, '');
  const n = Number(token.n);
  if (Number.isInteger(n) && n > 0 && n <= 64) return `${charClass}{${n}}`;

  const min = Number.isInteger(Number(token.min)) ? Math.max(1, Number(token.min)) : null;
  const max = Number.isInteger(Number(token.max)) ? Number(token.max) : null;
  if (min !== null) return max !== null ? `${charClass}{${min},${max}}` : `${charClass}{${min},}`;

  return spec.regex;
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

/** Human-readable summary, using the same words as the notation keywords. */
function describeTokens(tokens) {
  if (!Array.isArray(tokens)) return '';
  return tokens
    .map((token) => {
      const raw = String(token.t || '').toLowerCase();
      const type = raw === 'digits' ? 'decimal' : raw;
      if (type === 'literal') return `"${token.v}"`;
      if (type === 'regex') return `pattern(${token.v})`;
      const label = VOCAB[type] ? VOCAB[type].label : type;
      if (token.n) return `${token.n} × ${label}`;
      if (token.min != null) return token.max != null ? `${token.min}–${token.max} × ${label}` : `${token.min}+ × ${label}`;
      return label;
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
 * Pattern notation — the format is TYPED, not guessed
 * ------------------------------------------------------------------ */
/**
 * Write the shape of an address directly:
 *
 *   string.decimal(6)@laoag.sti.edu.ph   ->  cruz.362890@laoag.sti.edu.ph
 *   string.alnum@laoag.sti.edu.ph        ->  cruz.angelo123@laoag.sti.edu.ph
 *   alnum.alnum.decimal@gmail.com        ->  ab1.cd2.34@gmail.com
 *
 * Any word that is NOT a known type keyword is literal text, which is why the
 * domain (laoag, sti, edu, ph) needs no escaping. Wrap a word in quotes to force
 * it literal when it collides with a keyword, e.g.  "string".com
 */
const VOCAB = {
  string: { regex: '[A-Za-z]+', label: 'String', hint: 'letters only' },
  alnum: { regex: '[A-Za-z0-9]+', label: 'Alphanumeric', hint: 'letters and numbers mixed' },
  decimal: { regex: '[0-9]+', label: 'Decimal', hint: 'digits 0-9 only' },
  hex: { regex: '[0-9A-Fa-f]+', label: 'Hexadecimal', hint: 'digits 0-9 and letters a-f only' },
  word: { regex: '[A-Za-z0-9_-]+', label: 'Word', hint: 'letters, numbers, _ and -' },
  any: { regex: '[^@\\s]+', label: 'Anything', hint: 'any run of non-space characters' },
};

/** Every spelling an admin might reasonably type. */
const ALIASES = {
  string: 'string', str: 'string', alpha: 'string', letter: 'string', letters: 'string', text: 'string',
  alnum: 'alnum', alphanum: 'alnum', alphanumeric: 'alnum', mixed: 'alnum',
  decimal: 'decimal', dec: 'decimal', int: 'decimal', integer: 'decimal', integers: 'decimal',
  number: 'decimal', numbers: 'decimal', num: 'decimal', digit: 'decimal', digits: 'decimal',
  hex: 'hex', hexa: 'hex', hexadecimal: 'hex',
  word: 'word',
  any: 'any', anything: 'any',
};

const QUOTE = String.fromCharCode(39);
const canonical = (word) => ALIASES[String(word || '').toLowerCase()] || null;

/**
 * Parse the notation into the same token list the rest of the engine already
 * speaks, so compiling, describing and matching are unchanged.
 */
function parsePattern(text) {
  const input = String(text || '').trim();
  if (!input) throw new Error('Type a format, for example: string.decimal(6)@laoag.sti.edu.ph');
  if (input.length > 400) throw new Error('That format is too long.');

  const tokens = [];
  let literal = '';
  const flushLiteral = () => {
    if (literal) {
      tokens.push({ t: 'literal', v: literal });
      literal = '';
    }
  };

  let i = 0;
  while (i < input.length) {
    const ch = input[i];

    // Quoted text is always literal, so a domain called "string" still works.
    if (ch === '"' || ch === QUOTE) {
      const close = input.indexOf(ch, i + 1);
      if (close < 0) throw new Error('There is an unclosed quote in that format.');
      literal += input.slice(i + 1, close);
      i = close + 1;
      continue;
    }

    if (/[A-Za-z]/.test(ch)) {
      const word = /^[A-Za-z]+/.exec(input.slice(i))[0];
      const type = canonical(word);
      if (!type) {
        literal += word; // ordinary text: laoag, sti, edu, ph
        i += word.length;
        continue;
      }

      let rest = i + word.length;
      let count = null;
      let min = null;
      let max = null;
      const quant = /^\(\s*(\d+)\s*(?:,\s*(\d*)\s*)?\)/.exec(input.slice(rest));
      if (quant) {
        const first = Number(quant[1]);
        if (quant[2] === undefined) {
          count = first;
        } else {
          min = first;
          max = quant[2] === '' ? null : Number(quant[2]);
          if (max !== null && max < min) throw new Error(`"${word}" has a maximum length lower than its minimum.`);
        }
        if (first > 64 || (max || 0) > 64) throw new Error('Lengths above 64 are not supported.');
        rest += quant[0].length;
      }

      flushLiteral();
      const token = { t: type };
      if (count !== null) token.n = count;
      if (min !== null) {
        token.min = min;
        if (max !== null) token.max = max;
      }
      tokens.push(token);
      i = rest;
      continue;
    }

    literal += ch;
    i += 1;
  }
  flushLiteral();

  if (!tokens.length) throw new Error('That format is empty.');
  if (!tokens.some((tok) => tok.t === 'literal' && String(tok.v).includes('@'))) {
    throw new Error('An email format needs an @ — for example string.decimal(6)@laoag.sti.edu.ph');
  }
  return tokens;
}

/** Tokens back to the notation, so an inferred format arrives editable. */
function tokensToNotation(tokens) {
  if (!Array.isArray(tokens)) return '';
  return tokens
    .map((token) => {
      const type = String(token.t || '').toLowerCase();
      if (type === 'literal') {
        const value = String(token.v ?? '');
        // Quote text that would otherwise be read back as a keyword.
        return /^[A-Za-z]+$/.test(value) && canonical(value) ? `"${value}"` : value;
      }
      if (type === 'regex') return `"${token.v}"`;
      const name = type === 'digits' ? 'decimal' : canonical(type) || type;
      if (token.n) return `${name}(${token.n})`;
      if (token.min != null) return `${name}(${token.min},${token.max ?? ''})`;
      return name;
    })
    .join('');
}

/**
 * When a test address is rejected, work out WHICH part rejected it and whether a
 * more permissive type would accept it. This is what turns "hexadecimal" into a
 * teachable moment rather than a dead end: `angelo123` is not hex, it is alnum.
 */
const LADDER = { string: ['alnum', 'any'], decimal: ['alnum', 'any'], hex: ['alnum', 'any'], alnum: ['any'], word: ['any'] };

function suggestFix(tokens, sample) {
  const value = String(sample || '').trim();
  if (!value || !Array.isArray(tokens)) return null;

  // Nothing to fix if the format already accepts it — never nag about a
  // "looser" alternative for an address that is already passing.
  try {
    if (new RegExp(compileTokens(tokens), 'i').test(value)) return null;
  } catch {
    return null;
  }

  for (let i = 0; i < tokens.length; i++) {
    const from = String(tokens[i].t || '').toLowerCase();
    for (const to of LADDER[from] || []) {
      const trial = tokens.map((tok, j) => (j === i ? { ...tok, t: to } : tok));
      try {
        if (new RegExp(compileTokens(trial), 'i').test(value)) {
          const fromInfo = VOCAB[from] || { label: from, hint: from };
          const toInfo = VOCAB[to] || { label: to };
          return {
            index: i,
            from: fromInfo.label,
            to: toInfo.label,
            keyword: to,
            notation: tokensToNotation(trial),
            why: `${fromInfo.label} means ${fromInfo.hint}.`,
          };
        }
      } catch {
        /* skip an unbuildable trial */
      }
    }
  }
  return null;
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

module.exports = {
  TOKEN_TYPES,
  VOCAB,
  ALIASES,
  compileTokens,
  describeTokens,
  inferTokens,
  parsePattern,
  tokensToNotation,
  suggestFix,
  matchEmail,
  looksLikeEmail,
  escapeRegex,
};
