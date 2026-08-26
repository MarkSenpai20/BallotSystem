'use strict';
/**
 * netopt.js — make the site usable over a slow link (VS Code port forward,
 * tethered phone, weak campus Wi-Fi).
 *
 * Four things happen here:
 *
 *   1. Every text asset is compressed ONCE at boot, at maximum brotli/gzip
 *      quality, and held in memory. Per-request compression would either be
 *      slow (high quality) or weak (low quality); precompressing gets both.
 *   2. Assets are content-hashed and their URLs versioned, so they can be
 *      cached for a year. A returning voter downloads nothing but the HTML.
 *   3. API responses are compressed on the fly once they are worth it.
 *   4. Uploaded photos are cached immutably — their filenames already contain
 *      a timestamp and random suffix, so a given URL never changes content.
 *
 * Everything still works with the internet unplugged: node:zlib is built in.
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const TEXT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};

/** Below this, the encoding headers cost more than the compression saves. */
const MIN_COMPRESS_BYTES = 512;

const BROTLI_OPTS = {
  params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
    [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
  },
};

/** urlPath -> { raw, gzip, br, etag, hash, type, immutable } */
const assets = new Map();

function shortHash(buffer) {
  return crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 10);
}

function compressBoth(buffer) {
  if (buffer.length < MIN_COMPRESS_BYTES) return { gzip: null, br: null };
  const gzip = zlib.gzipSync(buffer, { level: 9 });
  const br = zlib.brotliCompressSync(buffer, BROTLI_OPTS);
  // Only keep an encoding if it actually helps.
  return {
    gzip: gzip.length < buffer.length ? gzip : null,
    br: br.length < buffer.length ? br : null,
  };
}

function addAsset(urlPath, buffer, type, { immutable = true } = {}) {
  const hash = shortHash(buffer);
  const { gzip, br } = compressBoth(buffer);
  assets.set(urlPath, { raw: buffer, gzip, br, hash, etag: `"${hash}"`, type, immutable });
  return hash;
}

/** Walk a directory and precompress everything textual inside it. */
function loadDir(dir, urlPrefix = '') {
  let count = 0;
  let raw = 0;
  let sent = 0;
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const url = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(full, url);
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      const type = TEXT_TYPES[ext];
      if (!type) continue;
      const buffer = fs.readFileSync(full);
      addAsset(url, buffer, type, { immutable: ext !== '.html' });
      count += 1;
      raw += buffer.length;
      const best = assets.get(url);
      sent += (best.br || best.gzip || best.raw).length;
    }
  };
  walk(dir, urlPrefix);
  return { count, raw, sent };
}

/** The `?v=` an asset should be requested with. */
function version(urlPath) {
  const entry = assets.get(urlPath);
  return entry ? entry.hash : '';
}

/**
 * Stamp every local asset link in an HTML document with its content hash, so
 * the browser may cache it forever and still pick up a change instantly.
 */
function versionHtml(html) {
  return html.replace(/(src|href)="(\/(?:css|js|assets|vendor)\/[^"?#]+)"/g, (match, attr, url) => {
    const v = version(url);
    return v ? `${attr}="${url}?v=${v}"` : match;
  });
}

/** Pick the best encoding this client actually accepts. */
function negotiate(req, entry) {
  const accept = String(req.headers['accept-encoding'] || '').toLowerCase();
  if (entry.br && accept.includes('br')) return { body: entry.br, encoding: 'br' };
  if (entry.gzip && accept.includes('gzip')) return { body: entry.gzip, encoding: 'gzip' };
  return { body: entry.raw, encoding: null };
}

/**
 * Serve a precompressed asset. Runs before express.static, so the static
 * handler only ever sees things we did not precompress.
 */
function serveAssets(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const urlPath = req.path;
  const entry = assets.get(urlPath);
  if (!entry) return next();

  res.setHeader('Vary', 'Accept-Encoding');
  res.setHeader('Content-Type', entry.type);
  res.setHeader('ETag', entry.etag);

  // A versioned request can be cached for a year: the URL changes when the
  // bytes change. An unversioned one revalidates, which is a 304 and ~150 bytes.
  const versioned = req.query && req.query.v === entry.hash;
  res.setHeader('Cache-Control', entry.immutable && versioned ? 'public, max-age=31536000, immutable' : 'no-cache');

  if (req.headers['if-none-match'] === entry.etag) {
    res.status(304).end();
    return;
  }

  const { body, encoding } = negotiate(req, entry);
  if (encoding) res.setHeader('Content-Encoding', encoding);
  res.setHeader('Content-Length', body.length);
  if (req.method === 'HEAD') return res.end();
  res.end(body);
}

/**
 * Compress JSON API responses on the fly. Small ones are left alone — the
 * round trip dominates below a couple of packets anyway.
 */
function compressJson(req, res, next) {
  const originalJson = res.json.bind(res);
  res.json = (payload) => {
    let text;
    try {
      text = JSON.stringify(payload);
    } catch {
      return originalJson(payload);
    }
    const buffer = Buffer.from(text, 'utf8');
    if (buffer.length < MIN_COMPRESS_BYTES) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Length', buffer.length);
      return res.end(buffer);
    }

    const accept = String(req.headers['accept-encoding'] || '').toLowerCase();
    let body = buffer;
    let encoding = null;
    // Quality 5 for brotli / level 6 for gzip: near-max ratio on JSON at a
    // fraction of the CPU, which matters when 200 phones poll at once.
    if (accept.includes('br')) {
      body = zlib.brotliCompressSync(buffer, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT },
      });
      encoding = 'br';
    } else if (accept.includes('gzip')) {
      body = zlib.gzipSync(buffer, { level: 6 });
      encoding = 'gzip';
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Vary', 'Accept-Encoding');
    if (encoding) res.setHeader('Content-Encoding', encoding);
    res.setHeader('Content-Length', body.length);
    res.end(body);
  };
  next();
}

/** Total bytes a first-time visitor pulls for a given list of URLs. */
function weigh(urls) {
  let raw = 0;
  let wire = 0;
  for (const url of urls) {
    const entry = assets.get(url);
    if (!entry) continue;
    raw += entry.raw.length;
    wire += (entry.br || entry.gzip || entry.raw).length;
  }
  return { raw, wire };
}

function stats() {
  let raw = 0;
  let wire = 0;
  for (const entry of assets.values()) {
    raw += entry.raw.length;
    wire += (entry.br || entry.gzip || entry.raw).length;
  }
  return { files: assets.size, raw, wire, saved: raw ? Math.round((1 - wire / raw) * 100) : 0 };
}

module.exports = { loadDir, addAsset, assets, version, versionHtml, serveAssets, compressJson, weigh, stats, TEXT_TYPES };
