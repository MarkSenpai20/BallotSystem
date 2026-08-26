'use strict';
/**
 * server.js — start here.
 *
 *   npm start              run the system
 *   npm run reset-pin      issue a new 6-digit admin PIN
 *   npm run show-pin       print the current PIN again
 *   node server.js --seed-demo   load sample positions, candidates and voters
 *
 * Nothing here reaches the network: no CDN, no fonts, no telemetry. The whole
 * app is served from this folder, which is what makes it work on a room's Wi-Fi
 * with the internet unplugged.
 */
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');

const config = require('./src/config');
const netopt = require('./src/netopt');
const db = require('./src/db');
const security = require('./src/security');
const students = require('./src/services/students');
const ballot = require('./src/services/ballot');
const emailRules = require('./src/emailrules');
const realtime = require('./src/realtime');
const authRoutes = require('./src/routes/auth');
const voterRoutes = require('./src/routes/voter');
const adminRoutes = require('./src/routes/admin');

const args = new Set(process.argv.slice(2));

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */
db.open();
students.primeFilters();
seedDefaultEmailRule();
if (args.has('--seed-demo')) seedDemo();

const pin = security.ensurePin({ reset: args.has('--reset-pin') });
security.purgeExpiredSessions();

/* ---- Precompress everything the browser will ask for ---------------- */
netopt.loadDir(config.PUBLIC_DIR);
loadSocketClient();
// HTML is compressed last, after its asset links have been content-stamped.
for (const name of ['index.html', 'ballot.html', 'admin.html']) {
  const entry = netopt.assets.get(`/${name}`);
  if (entry) netopt.addAsset(`/${name}`, Buffer.from(netopt.versionHtml(entry.raw.toString('utf8')), 'utf8'), 'text/html; charset=utf-8', { immutable: false });
}

if (args.has('--show-pin')) {
  process.stdout.write(`\nAdmin PIN: ${pin}\n\n`);
  process.exit(0);
}

/* ------------------------------------------------------------------ *
 * App
 * ------------------------------------------------------------------ */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));

// Everything is same-origin and offline; the CSP says exactly that.
app.use((req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws: wss:; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'"
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

app.use((req, res, next) => {
  security.attachSession(req);
  next();
});

/* ---- API ----------------------------------------------------------- */
// JSON responses are compressed before the routes ever see res.json().
app.use('/api', netopt.compressJson);
app.use('/api', authRoutes.router);
app.use('/api', voterRoutes.router);
app.use('/api/admin', adminRoutes.router);

app.get('/api/health', (req, res) => {
  res.json({ ok: true, uptime: Math.round(process.uptime()), state: ballot.stateInfo() });
});

/* ---- Static -------------------------------------------------------- */
// Precompressed, content-hashed assets (CSS/JS/SVG + the Socket.IO client).
app.use(netopt.serveAssets);

app.use(
  '/uploads',
  express.static(config.UPLOAD_DIR, {
    // Upload filenames carry a timestamp and random suffix, so a URL's bytes
    // never change: a photo is downloaded once per device, ever.
    immutable: true,
    maxAge: '365d',
    setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff'),
  })
);
// index:false is load-bearing — with the default directory index, this handler
// would answer "/" from disk and quietly bypass the compressed page() below.
app.use(express.static(config.PUBLIC_DIR, { index: false }));

/**
 * Pages are served from memory with their asset links content-stamped, and are
 * themselves never cached — a refresh must always reach the current ballot.
 */
const page = (name) => (req, res) => {
  const entry = netopt.assets.get(`/${name}`);
  res.setHeader('Cache-Control', 'no-store');
  if (!entry) return res.sendFile(path.join(config.PUBLIC_DIR, name));
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Vary', 'Accept-Encoding');
  const accept = String(req.headers['accept-encoding'] || '').toLowerCase();
  if (entry.br && accept.includes('br')) {
    res.setHeader('Content-Encoding', 'br');
    return res.end(entry.br);
  }
  if (entry.gzip && accept.includes('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    return res.end(entry.gzip);
  }
  res.end(entry.raw);
};
app.get('/', page('index.html'));
app.get('/ballot', page('ballot.html'));
app.get('/admin', page('admin.html'));
app.get('/host', page('admin.html'));

/* ---- Errors -------------------------------------------------------- */
app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found.' });
  res.status(404).sendFile(path.join(config.PUBLIC_DIR, 'index.html'));
});

app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error('[error]', err);
  res.status(status).json({
    error: err.expose || status < 500 ? err.message : 'Something went wrong on the server.',
    field: err.field || undefined,
  });
});

/* ------------------------------------------------------------------ *
 * Listen
 * ------------------------------------------------------------------ */
const server = http.createServer(app);
realtime.attach(server);

server.listen(config.PORT, () => {
  printBanner(pin, config.PORT);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${config.PORT} is already in use.`);
    console.error(`  Close the other server, or start this one on a different port:\n`);
    console.error("      npm start -- --port "+(config.PORT+1)+"\n");
    process.exit(1);
  }
  throw err;
});

/* ---- Shutdown ------------------------------------------------------ */
let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`\n  ${signal} received — saving and shutting down…`);
  try {
    db.conn().exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    /* already closed */
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  console.error('[uncaught]', err);
});
process.on('unhandledRejection', (err) => {
  console.error('[unhandled]', err);
});

/**
 * Serve the MINIFIED Socket.IO client from our own compressed cache.
 *
 * Socket.IO's built-in `serveClient` hands out the 156 KB development build
 * uncompressed — on a slow link that single file was more than half of
 * everything a voter downloaded. The minified build is 47 KB, and ~14 KB once
 * compressed. Only the file server is disabled; the transport is untouched.
 */
function loadSocketClient() {
  try {
    // socket.io's package "exports" map does not expose client-dist, so resolve
    // the package root and walk to the file rather than require.resolve()-ing it.
    const pkg = path.dirname(require.resolve('socket.io/package.json'));
    const file = path.join(pkg, 'client-dist', 'socket.io.min.js');
    if (!fs.existsSync(file)) throw new Error('client build missing');
    // Served from /vendor/, NOT /socket.io/: Socket.IO's engine claims that
    // whole prefix for its transport and answers anything else there with
    // "Transport unknown".
    netopt.addAsset('/vendor/socket.io.min.js', fs.readFileSync(file), 'text/javascript; charset=utf-8');
  } catch (err) {
    console.warn('  Could not preload the Socket.IO client:', err.message);
  }
}

/* ------------------------------------------------------------------ *
 * Terminal banner — this is where the admin PIN comes from
 * ------------------------------------------------------------------ */
function lanAddresses() {
  const out = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) out.push(entry.address);
    }
  }
  return out;
}

function printBanner(adminPin, port) {
  const line = '─'.repeat(58);
  const state = ballot.stateInfo();
  const title = db.getSetting('system_title', 'STI Voting System');
  const pad = (text, width = 56) => text + ' '.repeat(Math.max(0, width - text.length));

  console.log(`\n┌${line}┐`);
  console.log(`│ ${pad(title)} │`);
  console.log(`├${line}┤`);
  console.log(`│ ${pad(`Voting station   http://localhost:${port}/`)} │`);
  console.log(`│ ${pad(`Admin console    http://localhost:${port}/admin`)} │`);
  for (const address of lanAddresses()) {
    console.log(`│ ${pad(`On this Wi-Fi    http://${address}:${port}/`)} │`);
  }
  console.log(`├${line}┤`);
  console.log(`│ ${pad(`ADMIN PIN        ${adminPin.split('').join(' ')}`)} │`);
  console.log(`│ ${pad('This PIN survives restarts. Reset it with:')} │`);
  console.log(`│ ${pad('  npm run reset-pin')} │`);
  console.log(`├${line}┤`);
  console.log(`│ ${pad(`Ballot state     ${state.flags.join(' | ') || 'IDLE'}  ${state.binary}`)} │`);
  console.log(`│ ${pad(`Database         ${path.relative(process.cwd(), config.DB_FILE)}`)} │`);

  // A voter on a weak link cares about exactly one number.
  const voterPages = ['/index.html', '/css/base.css', '/css/auth.css', '/js/common.js', '/js/auth.js', '/assets/logo.svg', '/ballot.html', '/css/ballot.css', '/js/ballot.js', '/vendor/socket.io.min.js'];
  const weight = netopt.weigh(voterPages);
  const kb = (n) => (n / 1024).toFixed(0) + ' KB';
  console.log(`├${line}┤`);
  console.log(`│ ${pad(`First visit      ${kb(weight.wire)} compressed  (${kb(weight.raw)} raw)`)} │`);
  console.log(`│ ${pad('Return visit     ~2 KB — assets are cached for a year')} │`);
  console.log(`└${line}┘\n`);
}

/* ------------------------------------------------------------------ *
 * Seeds
 * ------------------------------------------------------------------ */
/** The format from the brief: cruz.362890@laoag.sti.edu.ph */
function seedDefaultEmailRule() {
  const existing = db.get('SELECT COUNT(*) AS n FROM email_rules').n;
  if (existing > 0) return;
  // The format from the brief, written in the notation the console now uses.
  const notation = 'string.decimal(6)@laoag.sti.edu.ph';
  const tokens = emailRules.parsePattern(notation);
  const now = Date.now();
  db.run(
    `INSERT INTO email_rules(label, tokens, notation, pattern, sample, flags, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)`,
    'STI school email',
    JSON.stringify(tokens),
    notation,
    emailRules.compileTokens(tokens),
    'cruz.362890@laoag.sti.edu.ph',
    now,
    now
  );
  console.log('  Seeded the default email format:', notation);
}

function seedDemo() {
  if (db.get('SELECT COUNT(*) AS n FROM positions').n > 0) {
    console.log('  --seed-demo skipped: positions already exist.');
    return;
  }
  const demo = {
    President: ['Juan Dela Cruz|BSIT|4th Year|Unity Party', 'Maria Santos|BSCS|3rd Year|Progress Party'],
    'Vice President': ['Ana Reyes|BSIT|3rd Year|Unity Party', 'Mark Villanueva|BSBA|4th Year|Progress Party'],
    Secretary: ['Liza Mendoza|BSCS|2nd Year|Unity Party', 'Paolo Ramos|BSIT|2nd Year|Independent'],
    Treasurer: ['Grace Lim|BSA|3rd Year|Progress Party', 'Kevin Cruz|BSBA|3rd Year|Unity Party'],
  };
  for (const [title, runners] of Object.entries(demo)) {
    const position = ballot.createPosition({ title, description: `Candidates running for ${title}.` });
    for (const raw of runners) {
      const [fullName, course, yearLevel, partylist] = raw.split('|');
      ballot.createRunner({
        positionId: position.id,
        fullName,
        course,
        yearLevel,
        partylist,
        description: `${fullName} is running for ${title} under ${partylist}.`,
      });
    }
  }
  for (let i = 1; i <= 8; i++) {
    students.upsertImported({
      studentNo: `2025${String(i).padStart(4, '0')}`,
      fullName: `Demo Student ${i}`,
      email: `demo.${String(100000 + i)}@laoag.sti.edu.ph`,
      course: 'BSIT',
      yearLevel: `${((i % 4) + 1)}th Year`,
      password: 'demo12345',
    });
  }
  console.log('  Demo data seeded. Sample login: 20250001 / demo12345');
}
