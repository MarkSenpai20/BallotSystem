# Ballot Voting System

An offline, self-hosted voting system for a student election. Runs from this folder on
one computer; voters join over the room's Wi-Fi. No internet, no CDN, no external
services — unplug the router from the internet and everything still works.

---

## Requirements

**Node.js 22.5 or newer — and nothing else.**

There is no `requirements.txt`, no Python, no XAMPP, no separate database server to
install. SQLite is built into Node itself (`node:sqlite`), so the database needs no
driver and no setup.

|                                  |                                                                             |
| -------------------------------- | --------------------------------------------------------------------------- |
| **Install**                | `npm install` — that is the whole setup                                  |
| **Downloads**              | 4 packages (express, socket.io, multer, jszip) · ~12 MB · pure JavaScript |
| **Compiler / build tools** | Not needed. No native modules, no`node-gyp`, no install scripts.          |
| **Database**               | `data/ballot.db`, created automatically on first run                      |
| **Internet**               | Only for`npm install`. After that the system runs fully offline.          |

Check your Node version with `node --version`. If it prints v22.5 or higher you are ready.

---

## Start it

```bash
npm install
```

```bash
npm start
```

The terminal prints the addresses and **the 6-digit admin PIN**:

```
┌──────────────────────────────────────────────────────────┐
│ STI Voting System                                        │
├──────────────────────────────────────────────────────────┤
│ Voting station   http://localhost:3000/                  │
│ Admin console    http://localhost:3000/admin             │
│ On this Wi-Fi    http://192.168.0.104:3000/              │
├──────────────────────────────────────────────────────────┤
│ ADMIN PIN        2 3 1 7 2 0                             │
└──────────────────────────────────────────────────────────┘
```

Give students the **On this Wi-Fi** address. Keep the PIN to yourself.

| Command                        | What it does                                             |
| ------------------------------ | -------------------------------------------------------- |
| `npm start`                  | Run the system                                           |
| `npm run show-pin`           | Print the PIN again (server must be stopped)             |
| `npm run reset-pin`          | Issue a brand-new PIN                                    |
| `node server.js --seed-demo` | Load sample positions, candidates and 8 test voters      |
| `npm start -- --port 3001`   | Use a different port (works in PowerShell, cmd and bash) |

---

## Running an election

1. **`/admin` → enter the PIN.**
2. **Positions** — create them (or paste several at once with *Batch create*). Each position
   can have more than one seat.
3. **Candidates** — add runners per position, one at a time or by pasting
   `Name, Course, Year, Partylist, Description` lines. Photos are optional.
4. **Branding & Email** — rename the system, upload your logo, set which email formats
   may register.
5. **Open ballot.** Candidates lock automatically while voting is live.
6. Watch the **Dashboard**: live turnout, live results, and a roster showing who is
   online, away or finished.
7. **Pause / Continue** whenever you need the room's attention.
8. **Close ballot** → results are final.
9. **Load & Export** → one download with every table.

### Ballot control

| Button                        | What it does                                                                                                                                                                                   | Available when                                                             |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **Open ballot**         | Starts voting. Reads**Start a new run** once a ballot has been closed.                                                                                                                   | Any time voting is not already open — including after a close or a cancel |
| **Pause**               | Halts voting. Voters keep their choices and see a waiting screen.                                                                                                                              | Voting is open                                                             |
| **Continue**            | Resumes a paused ballot.                                                                                                                                                                       | Voting is paused                                                           |
| **Close ballot**        | Ends voting. Results become final and exportable.                                                                                                                                              | Voting is open                                                             |
| **Cancel ballot**       | Voids the run: voting stops, the ballot returns to setup and candidates are editable again.**Votes already cast are kept** — use *Clear all votes* (below) if you want them gone too. | A run exists (open, paused or closed)                                      |
| **Re-open after close** | Undoes a close and continues the*same* run, every existing vote still counted.                                                                                                               | The ballot is closed                                                       |
| **Unlock for editing**  | Releases the candidate lock without starting a run.                                                                                                                                            | Closed and locked                                                          |

### Resetting between test runs

| Where                                                | What it does                                                                                                                                                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Dashboard → Test reset → Clear all votes** | Deletes every vote and lets everyone vote again. Works**even while voting is live** — that is when you need it during a rehearsal. Stations sitting on the receipt screen are put back on a fresh ballot automatically. |
| **Voters → Allow re-vote**                    | Clears**one** voter's ballot so that account can vote again. Everyone else is untouched. Handy when you are testing with a single login.                                                                                 |

Both take a database backup first, require confirmation, and are written to the audit
log. `Clear all votes` asks you to type `RESET VOTES`.

> Clearing one voter removes rows from the middle of the vote hash chain, which would
> otherwise read as tampering. The chain is re-anchored and the **Integrity** tab shows
> how many times that has happened, so an authorised reset is never mistaken for — nor
> able to hide as — a silent edit.

The server decides which of these are legal and publishes that with the state; the
console just renders it. That is deliberate — when the console re-derived the rule
itself the two drifted apart, and a closed ballot could not be opened again.

---

## What voters see

Sign in (or register) → the ballot → confirm → receipt.

Each candidate card has **two touch zones**, which is the interaction the brief asked for:

| Where they tap                      | What happens                                                  |
| ----------------------------------- | ------------------------------------------------------------- |
| The**photo / banner**         | Opens their full details — course, year, partylist, platform |
| **Anywhere else on the card** | Marks them as that voter's choice                             |

Every position must be **decided** before the ballot can be submitted — the server
rejects an incomplete ballot even if the page is bypassed.

Before anything is counted, the voter sees a confirmation screen listing every candidate
they picked, built from the database rather than from the browser.

### Abstaining

**Branding & Email → Allow abstaining** turns this on for the current voting event.
It is **off by default**, which is the original behaviour: every position must have a
candidate chosen.

| Toggle | What a voter sees |
|---|---|
| **Off** (default) | Exactly as before. A blank position is refused, with "Abstaining is not allowed". |
| **On** | Every position gains an explicit **Abstain** card. They may also under-fill a multi-seat race (pick 1 of 2 senators), or abstain on everything. |

Abstaining is a **deliberate choice on the ballot, not a blank space** — a card you tap,
styled grey so it can never be mistaken for the yellow "this is my candidate". A blank
card cannot tell the difference between declining and forgetting; this can.

Two things stay true either way:

- **A ballot is still all-or-nothing.** Every position must be decided — candidate *or*
  abstention — in one submission. That is what keeps the position's bit set in
  `voted_mask`, so nobody can abstain now and quietly come back to vote in that race later.
- **Abstentions are recorded, not merely absent.** They live in their own `abstentions`
  table, so "abstained" and "never voted" stay different numbers in every report.

Abstentions appear as their own line in the live results, as a bar in the Excel charts,
and as `Abstentions` columns in the Positions, Results and Vote Log sheets. They are never
folded into any candidate's total.

The toggle can be flipped while voting is live — open ballots gain or lose the Abstain
option immediately, without anyone reloading, and ballots already submitted are untouched.
The console warns you before saving a change mid-election.

---

## If something goes wrong

| Situation                                                  | What happens                                                                                                                                        |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A voter refreshes the page**                       | They return to their session automatically. Their name and their choices are remembered — and they cannot vote twice.                              |
| **A voter's phone locks or drops Wi-Fi**             | They stay on the roster, greyed out as**Away**, and reconnect on their own.                                                                   |
| **You refresh the admin page**                       | You come straight back to the dashboard, on the same tab, with the roster intact. The PIN is remembered.                                            |
| **The server crashes or you close the terminal**     | Run`npm start` again. The event, candidates, photos and votes are all restored from disk. Voters reconnect automatically — nobody is signed out. |
| **A student walks away without pressing Next Voter** | The station resets by itself after 25 seconds.                                                                                                      |
| **You load the wrong database file**                 | The current one is backed up to`data/backups/` first, and your admin session survives the swap.                                                   |

Draft choices are saved **twice** — to the browser and to the database — so a voter can
even resume on a different device. Whichever copy is newer wins.

---

## How votes are protected

### One bit per position

Every position is assigned a permanent bit index the moment it is created. A student's
`voted_mask` column is the OR of the positions they have already completed, so the
duplicate check is a single AND inside one `BEGIN IMMEDIATE` transaction:

```js
if (voted.intersects(submit)) reject();   // (votedMask & submitMask) != 0
voted = voted.or(submit);                 // votedMask |= submitMask
```

Bit indexes are never reused, so an old mask can never be reinterpreted as a different
position. Masks are arbitrary-width `BigInt`s stored as hex, so the number of positions
is not capped at 32 or 64.

Verified against: re-submitting, submitting a partial ballot to slip past the check, and
five simultaneous submissions racing each other. All rejected; the vote count never moved.

### No duplicate accounts

Three layers, in order of cost:

1. A **Bloom filter** (bitwise, in memory) answers "definitely new?" in a few bit tests.
2. A lookup on the **normalised key** — `2025-0001`, `20250001` and ` 2025 0001` all
   reduce to the same key; emails are lower-cased.
3. **UNIQUE indexes** inside the transaction, which are the actual guarantee. Two
   simultaneous registrations of the same student cannot both commit.

### Tamper evidence

Each vote's hash covers the previous vote's hash. Editing or deleting any row later
breaks every hash after it, and the **Integrity** tab reports it.

### Ballot state as a bitmask

```
OPEN=1  PAUSED=2  CLOSED=4  LOCKED=8  RESULTS=16  DRAFT=32  CANCELLED=64
```

Voting is allowed only when `OPEN` is set and no blocking bit is. `LOCKED` freezes the
candidate list while voting is live without blocking votes. The live mask is shown in the
console — e.g. `state = 9 0b0000_1001 → OPEN | LOCKED`.

Every reachable state has been walked to prove there are no dead ends and that the
console and server never disagree about which action is legal.

---

## Export

**Load & Export → Export everything** produces one file containing, in separate
sheets/files/tables:

Summary · Students · Positions · Candidates · Results · Winners · Vote Log · Audit Trail

| Format                    | Notes                                                                                                                                                                   |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Excel `.xlsx`** | One sheet per table, frozen headers, auto-filters, plus a**Charts** sheet with a turnout pie and a bar chart per position. These are real, editable Excel charts. |
| **CSV bundle**      | One`.csv` per table.                                                                                                                                                  |
| **SQL dump**        | Full schema + data + ready-made`v_results` / `v_turnout` views. Restore with `sqlite3 restored.db < dump.sql`.                                                    |

Tick more than one and you get a single `.zip` with all of them.

> **Ballot secrecy.** The Vote Log identifies voters by a stable anonymous ballot code by
> default, so the export can be shared without revealing who voted for whom. Tick
> *"Name voters in the vote log"* to include real identities — it is off deliberately, and
> it is your call.

---

## Email formats

Write the shape of an accepted address directly, using type keywords:

```
string.decimal(6)@laoag.sti.edu.ph    ->  cruz.362890@laoag.sti.edu.ph
string.alnum@laoag.sti.edu.ph         ->  cruz.angelo123@laoag.sti.edu.ph
string.alnum.decimal@gmail.com        ->  cruz.angelo123.99@gmail.com
```

| Keyword | Matches | Also accepts |
|---|---|---|
| `string` | letters only, `A–Z a–z` | `str`, `alpha`, `letters`, `text` |
| `alnum` | **letters and numbers mixed** | `alphanumeric`, `alphanum`, `mixed` |
| `decimal` | digits `0–9` | `int`, `integer`, `number`, `digits`, `num` |
| `hex` | digits **and only** `a–f` | `hexa`, `hexadecimal` |
| `word` | letters, numbers, `_` and `-` | |
| `any` | any run of non-space characters | `anything` |

Add a length in brackets: `decimal(6)` is exactly six digits, `decimal(4,8)` is four to
eight, `string(3)` is exactly three letters.

**Anything that is not a keyword is literal text** — which is why `@`, `.` and the whole
domain `laoag.sti.edu.ph` need no escaping. If a literal word collides with a keyword,
quote it: `"string".com`.

> ### `hex` really does mean hexadecimal
>
> `cruz.angelo123@…` is **not** hexadecimal — `n`, `g`, `l` and `o` are not hex digits.
> For a local part that mixes letters and numbers you want `alnum`.
>
> The editor catches this for you. Type a format, try a real address against it, and a
> rejection names the part that refused it and offers the fix as a button:
>
> ```
> ✕ rejected by this format
>   Hexadecimal means digits 0-9 and letters a-f only.
>   Use Alphanumeric for that part instead:  [ string.alnum@laoag.sti.edu.ph ]
> ```

The format compiles as you type, showing both the plain-English reading and the regex it
becomes. If you would rather not work the shape out by hand, *"Start from a real address"*
reads one example and fills the box for you to edit.

Rules are editable, can be enabled or disabled, and you can keep several at once.

---

## Running it over a slow connection

Built for a weak link — a VS Code port forward, a tethered phone, patchy campus Wi-Fi.

| | Before | Now |
|---|---|---|
| **A voter's first visit** | 272 KB | **42 KB** (85% less) |
| **Every visit after that** | 272 KB again | **~2 KB** — assets are cached for a year |

What does the work:

- **Everything text is precompressed at boot** (brotli quality 11, gzip 9) and held in
  memory. Compressing per request would be either slow or weak; doing it once at startup
  is both fast and maximal. CSS and JS drop by ~80%.
- **The Socket.IO client is the minified build, compressed** — 156 KB → 13 KB. Socket.IO
  normally serves its 156 KB development build uncompressed, which was more than half of
  everything a voter downloaded.
- **Assets are content-hashed** (`/js/ballot.js?v=8f2a…`) and cached `immutable` for a
  year. Change a file and the URL changes with it, so there is no stale-cache risk and no
  revalidation round trip. Pages themselves are never cached.
- **API responses are compressed** once they are worth it.
- **Photos are shrunk in the browser before upload** — a 4 MB phone snap becomes ~40 KB.
  That saves the *uploader's* bandwidth too, which is the slower direction on mobile.
- **The live roster is only sent when it changes**, instead of every 10 seconds
  regardless. In an idle room that is now zero traffic.
- **WebSocket is tried first**, skipping the long-polling handshake that costs several
  round trips before anything appears.

The terminal banner prints the real first-visit weight at startup, so you can see it.

> Port-forwarding from VS Code: forward port **3000** and share the forwarded URL. The
> compression and caching above apply to the tunnel exactly as they do on the LAN.

---

## Loading data

Drag a file onto **Load & Export → Load DB / CSV** (or click to browse). The layout is
detected automatically and **nothing is written until you approve the preview**.

### Ballot sheets: variable names → ballot labels

Transform your data in Excel first so each position has a clean variable name in the
header, then drop the CSV. Both shapes work:

**One column per position** — the usual Excel transform:

```csv
PRESIDENT,VICE_PRESIDENT,SECRETARY,TREASURER,PIO,BSIT_REP
Juan Dela Cruz,Ana Reyes,Liza Mendoza,Grace Lim,Sam Lopez,Rico Reyes
Maria Santos,Mark Villanueva,Paolo Ramos,Kevin Cruz,,Bea Cruz
Angelo Bautista,,,,,
```

A ready-made example is included as **`sample-ballot.csv`** in this folder — drag it
onto the dropzone to see the whole flow.

**One row per candidate** — when you have extra details:

```csv
Position,Name,Course,Year,Partylist
AUDITOR,Rico Reyes,BSA,3rd Year,Unity
AUDITOR,Bea Cruz,BSCS,2nd Year,Progress
PIO,Sam Lopez,BSIT,4th Year,
```

Either way the system reads the **position variables** and their **candidates**, then
shows you a mapping table:

| CSV variable       | Label shown to voters      | Seats | Candidates found                                   |
| ------------------ | -------------------------- | ----- | -------------------------------------------------- |
| `PRESIDENT`      | President                  | 1     | 3 — Juan Dela Cruz, Maria Santos, Angelo Bautista |
| `VICE_PRESIDENT` | Vice President             | 1     | 2 — Ana Reyes, Mark Villanueva                    |
| `PIO`            | Public Information Officer | 1     | 1 — Sam Lopez                                     |
| `BSIT_REP`       | BSIT Representative        | 1     | 2 — Rico Reyes, Bea Cruz                          |

The label is only a **suggestion** — `VICE_PRESIDENT` becomes "Vice President", `PIO`
becomes "Public Information Officer", `BSIT_REP` keeps the course code. Edit any of them,
set the number of seats, untick anything you do not want, then create. **Voters only ever
see the label**; the variable is kept alongside it so re-importing the same spreadsheet
updates those positions instead of duplicating them.

After importing you can add more candidates by hand from the **Candidates** tab, and
**candidate photos are added there too** — edit a candidate and upload their picture.
Photos can be changed even while voting is live (a photo cannot alter a vote); names and
positions stay locked.

### Other files

| File           | Expected columns                               |
| -------------- | ---------------------------------------------- |
| Voters         | `Student No, Full Name, Email, Course, Year` |
| Positions only | `Title, Description, Seats`                  |

Header names are matched loosely — *Student ID*, *ID Number* and *student_no* all work.
Imported rows obey exactly the same duplicate rules as a self-registration.

A `.db` / `.sqlite` file replaces the whole database instead (current one backed up first,
and your admin session survives the swap).

---

## The database

Plain SQLite at **`data/ballot.db`** — open it in VS Code with the *SQLite Viewer* or
*SQLTools* extension, or any SQLite client.

```
settings  students  positions  runners  votes  abstentions
sessions  drafts    admin_state  email_rules  audit
```

`positions.variable_name` holds the CSV header/value a position was imported from, so a
re-import maps onto the same row. The schema upgrades itself on open, so a database made
by an earlier version keeps working.

Uses Node's built-in `node:sqlite` driver, so there is no native build step.

```
data/
  ballot.db          the database
  admin-pin.txt      the current PIN (kept so a crash cannot lock you out)
  secret.key         signs session cookies
  uploads/           logos, candidate photos, profile pictures
  backups/           automatic before every restore or vote reset
```

`data/` is the whole system state. Copy that folder and you have copied the election.

---

## Design

Blue and yellow on a **60 / 30 / 10** split:

- **60% blue** — the page canvas, the app bar, the position strip: the field everything sits on.
- **30% neutral** — white (or deep navy) cards and panels: the reading surfaces.
- **10% yellow** — reserved for one job: the primary action and the selected candidate.

Yellow is rationed deliberately. Because nothing else on the ballot is yellow, *"yellow
means I chose this"* is learnable at a glance. Both light and dark themes keep the same
ratio; the theme toggle lives in the voter's profile pane and is saved to their account.

The layout is responsive from 320 px phones to desktop: the position headers become a
horizontally scrolling strip, the candidate grid reflows to two columns, and the profile
pane pins open beside the ballot on wide screens.

---

## Project layout

```
server.js               start-up, terminal banner, routes, shutdown
src/
  bitwise.js            BitMask (BigInt), BitSet, Bloom filter, popcount
  flags.js              every bit constant in one place
  db.js                 schema, transactions, settings, backups
  security.js           scrypt passwords, signed cookies, sessions, PIN, hash chain
  emailrules.js         the token DSL -> regex compiler
  normalize.js          canonical keys for duplicate detection
  importer.js           CSV parsing/classification and .db restore
  realtime.js           Socket.IO presence and live push
  services/
    students.js         registration, login, duplicate prevention
    ballot.js           positions, runners, state machine, vote casting
  routes/               auth, voter, admin APIs
  export/
    xlsx.js             OOXML writer with native Excel charts
    build.js            datasets -> CSV / SQL / XLSX / zip
public/                 the three pages, CSS and client JS (all offline)
```
