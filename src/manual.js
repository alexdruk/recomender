'use strict';
// Books I add by link on the page "My scores" (books that were never in "Recommended").
//
//   1. I paste Flibusta links (or bare book numbers), one per line, and press "Find".
//      Each line gives a book id. The details (author, title, series, year) come from my own
//      tables when the book is there already, otherwise from the catalog (data/catalog.db),
//      otherwise from the FB2 file, downloaded in the background.
//   2. I score a book with 1 to 5. The score is stored at once in "answers" with
//      source = 'manual' and kind = 'read': it counts like a score given after reading.
//      The book gets a row in "manual_books" and is never recommended again, nor any
//      other edition of it (view already_read_books).
//   3. In the background, one book at a time: download the FB2 file (first mirror, then the
//      second one) through the polite queue (src/net.js), parse it, save the text to
//      data/manual/text/<id>.txt, measure its style and look up its reader ratings. Then the
//      Python job model/manual.py makes the embeddings and lets the reading model read it.
//      The state of a book: waiting -> downloading -> reading -> ready, or failed (with the
//      reason in plain words; "Retry" starts again). A book of my library needs nothing: it is
//      ready at once. A book of the daily updates whose text is still on disk is not downloaded again.
//   A score of 5 does not put the book into my library files.

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const c = require('./common');
const { parseFb2 } = require('./parse-fb2');
const { getFb2 } = require('./fetch-books');
const { measure } = require('./stylometry');
const ratings = require('./ratings');

const MAX_LINES = 200;

// ---------------------------------------------------------------- the links

// The book id in one pasted line: https://flibusta.is/b/123, https://flibusta.site/b/123/read,
// .../fb2, .../epub, .../download, http instead of https, or a bare number. Any mirror name is
// accepted, because the mirrors change. Returns { id } or { error }.
function readLine(line) {
  const s = line.trim();
  if (/^\d+$/.test(s)) return Number(s) > 0 ? { id: String(Number(s)) } : { error: 'the number 0 is not a book' };
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?[a-z0-9.-]+\.[a-z]{2,}\/b\/(\d+)(?:\/(?:read|fb2|epub|download|mobi|txt|html|rtf)?)?\/?(?:[?#]\S*)?$/i);
  if (m && Number(m[1]) > 0) return { id: String(Number(m[1])) };
  if (/^(?:https?:\/\/)?(?:www\.)?[a-z0-9.-]+\.[a-z]{2,}\//i.test(s)) {
    return { error: 'this link does not lead to a book: a book link looks like https://flibusta.is/b/123' };
  }
  return { error: 'there is no book number in this line' };
}

// The typed or pasted text -> one entry per number or link. Numbers and links may be separated by
// new lines, spaces, commas or semicolons. A book named twice is listed once.
function readLines(text) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text || '').split(/[\s,;]+/)) {
    const line = raw.trim();
    if (!line) continue;
    const r = readLine(line);
    if (r.id && seen.has(r.id)) continue;
    if (r.id) seen.add(r.id);
    out.push({ line: line.slice(0, 300), id: r.id || null, error: r.error || null });
    if (out.length >= MAX_LINES) break;
  }
  return out;
}

// ---------------------------------------------------------------- errors in plain words

function plainError(e) {
  const msg = String((e && e.message) || e);
  if (e && e.code === 'BUSY') return 'the computer is downloading update files right now; it tries again in a few minutes';
  if (/no \.fb2 file inside/.test(msg)) return 'the download has no FB2 file inside';
  if (/All mirrors failed/.test(msg)) {
    const why = msg.split('\n').slice(1).map((l) => {
      const host = (l.match(/^https?:\/\/([^\s:/]+)/) || [])[1] || 'a mirror';
      if (/not the expected type/.test(l)) return `${host} sent a web page instead of the book file (the book may not exist, or it was removed or blocked)`;
      if (/HTTP 404/.test(l)) return `${host} does not have this book (404)`;
      if (/HTTP \d+/.test(l)) return `${host} answered with an error (${(l.match(/HTTP \d+/) || [''])[0]})`;
      if (/timeout|aborted/i.test(l)) return `${host} did not answer in time`;
      return `${host} could not be reached`;
    });
    return 'could not download the book: ' + why.join('; ');
  }
  return msg.split('\n')[0].slice(0, 300);
}

// ---------------------------------------------------------------- the module

function create({ db, cfg, log, onReadyToRead, onChange }) {
  const textDir = path.join(cfg.dataDir, 'manual', 'text');
  fs.mkdirSync(textDir, { recursive: true });
  const fileMeta = new Map(); // id -> details read from a downloaded FB2 file (books the catalog does not know)
  const lookups = new Map(); // id -> { state: 'queued' | 'looking' | 'failed', error }
  let working = false;

  const byKey = (table, id) => db.prepare(`SELECT * FROM ${table} WHERE key = ?`).get(String(id));
  const authorsText = (json) => c.jsonList(json).join(', ');

  // the details of a book from the catalog, or null
  function fromCatalog(id) {
    if (!fs.existsSync(cfg.catalogPath)) return null;
    let cat;
    try {
      cat = new Database(cfg.catalogPath, { readonly: true, fileMustExist: true });
      cat.pragma('busy_timeout = 10000');
      const b = cat.prepare('SELECT BookId, Title, Year FROM libbook WHERE BookId = ?').get(Number(id));
      if (!b) return null;
      const authors = cat.prepare(`SELECT n.FirstName, n.MiddleName, n.LastName, n.NickName FROM libavtor a
        JOIN libavtorname n ON n.AvtorId = a.AvtorId WHERE a.BookId = ? ORDER BY a.Pos`).all(Number(id))
        .map((n) => c.cleanSpaces([n.FirstName, n.MiddleName, n.LastName].filter(Boolean).join(' ')) || c.cleanSpaces(n.NickName))
        .filter(Boolean);
      // Type 0: the author's own series (Type 1 is a publisher's series)
      const seq = cat.prepare(`SELECT s.SeqName, q.SeqNumb FROM libseq q JOIN libseqname s ON s.SeqId = q.SeqId
        WHERE q.BookId = ? AND q.Type = 0 ORDER BY q.Level LIMIT 1`).get(Number(id));
      return {
        from: 'catalog',
        authors,
        title: c.cleanSpaces(b.Title) || null,
        series: seq ? c.cleanSpaces(seq.SeqName) || null : null,
        seriesNo: seq && Number(seq.SeqNumb) > 0 ? String(seq.SeqNumb) : null,
        year: Number(b.Year) > 0 ? Number(b.Year) : null,
      };
    } catch (e) {
      log(`Catalog lookup of book ${id} failed: ${e.message}`);
      return null;
    } finally {
      if (cat) cat.close();
    }
  }

  // The details of a book that are known without a download, or null.
  function known(id) {
    for (const table of ['books', 'manual_books', 'feed_books']) {
      const r = byKey(table, id);
      if (r && r.title) {
        return { from: table, authors: c.jsonList(r.authors), title: r.title, series: r.series, seriesNo: r.series_no, year: r.year || null };
      }
    }
    return fromCatalog(id) || fileMeta.get(id) || null;
  }

  // Where the book is already: my library, a score, another list. Returns { notes, score, inLibrary }.
  function standing(id, details) {
    const notes = [];
    let score = null;
    const inLibrary = !!byKey('books', id);
    if (inLibrary) {
      notes.push('in my library (counts as 5)');
      score = 5;
    } else if (details) {
      const norm = c.normKey(details.authors, details.title);
      if (norm && db.prepare("SELECT 1 FROM parsed WHERE source = 'archive' AND norm = ? LIMIT 1").get(norm)) notes.push('another edition is in my library');
    }
    const a = db.prepare('SELECT score, kind, source, rescored FROM answers WHERE key = ?').get(id);
    if (a) {
      score = a.score;
      notes.push(`scored ${a.score} ` + (a.source === 'manual' ? 'by link' : a.kind === 'read' ? 'after reading' : 'from the card'));
    }
    const st = db.prepare('SELECT state FROM book_state WHERE key = ?').get(id);
    if (st) notes.push({ to_send: 'in "To send"', reading: 'in "Reading"', already_read: 'in "Already read"' }[st.state] || st.state);
    if (!a && !st && !byKey('manual_books', id)) {
      const s = db.prepare('SELECT passed, score FROM feed_scores WHERE key = ?').get(id);
      if (s && s.passed && s.score != null) notes.push('among the books of the daily updates (not answered yet)');
    }
    return { notes, score, inLibrary };
  }

  // ------------------------------------------------ the list on the page

  function batch() {
    return c.getMeta(db, 'manual_batch') || { lines: [] };
  }

  // A book number (or a link, or several of them) was entered: the new books go to the top of the table,
  // the earlier rows stay. A book that is in the table already moves to the top.
  // Books whose details are not known yet are looked up in the background.
  function addLines(text) {
    const fresh = readLines(text);
    const ids = new Set(fresh.filter((l) => l.id).map((l) => l.id));
    const texts = new Set(fresh.map((l) => l.line));
    const old = batch().lines.filter((l) => !(l.id ? ids.has(l.id) : texts.has(l.line)));
    const lines = fresh.concat(old).slice(0, MAX_LINES);
    c.setMeta(db, 'manual_batch', { lines, time: new Date().toISOString() });
    for (const l of fresh) {
      if (l.id && !known(l.id) && !(lookups.has(l.id) && lookups.get(l.id).state !== 'failed')) lookups.set(l.id, { state: 'queued' });
    }
    kick();
    return rows();
  }

  // The small "×" of a row: the row leaves the table (a score that was given stays).
  function removeLine(line) {
    c.setMeta(db, 'manual_batch', { lines: batch().lines.filter((l) => l.line !== line), time: new Date().toISOString() });
  }

  function clearBatch() {
    c.setMeta(db, 'manual_batch', { lines: [] });
    for (const [id, l] of lookups) if (l.state === 'failed') lookups.delete(id);
  }

  // One row per pasted line.
  function rows() {
    return batch().lines.map((l) => {
      if (!l.id) return { line: l.line, error: l.error };
      const d = known(l.id);
      const look = lookups.get(l.id);
      const s = standing(l.id, d);
      const m = byKey('manual_books', l.id);
      return {
        line: l.line,
        id: l.id,
        found: !!d,
        looking: !d && !!look && look.state !== 'failed',
        lookupError: !d && look && look.state === 'failed' ? look.error : null,
        authors: d ? d.authors.join(', ') : null,
        title: d ? d.title : null,
        series: d ? d.series : null,
        seriesNo: d ? d.seriesNo : null,
        year: d ? d.year : null,
        notes: s.notes,
        score: s.score,
        state: m ? m.state : null,
        stateError: m ? m.error : null,
        stateNote: m ? m.note : null,
        link: `${cfg.mirrors[0]}/b/${l.id}`,
      };
    });
  }

  // ------------------------------------------------ scoring

  // Puts the book into manual_books (before its score is stored). Returns false when nothing is known about it yet.
  function add(id) {
    id = String(id);
    const d = known(id);
    if (!d) return false;
    const now = new Date().toISOString();
    const old = byKey('manual_books', id);
    if (old) {
      if (old.state === 'failed') retry(id);
      return true;
    }
    const place = byKey('books', id) ? 'library' : byKey('feed_books', id) ? 'feed' : 'new';
    db.prepare(`INSERT INTO manual_books (key, added_at, place, state, authors, title, series, series_no, year, norm, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, now, place, place === 'library' ? 'ready' : 'waiting', JSON.stringify(d.authors), d.title, d.series || null, d.seriesNo || null,
        d.year || null, c.normKey(d.authors, d.title), now);
    log(`book ${id} added by link (${place === 'library' ? 'in my library, nothing to download' : 'it will be downloaded and read'})`);
    kick();
    return true;
  }

  const isManual = (id) => !!byKey('manual_books', id);

  // "Retry": a failed lookup or a failed book starts again.
  function retry(id) {
    id = String(id);
    const m = byKey('manual_books', id);
    if (m && m.state === 'failed') {
      db.prepare("UPDATE manual_books SET state = 'waiting', error = NULL, note = NULL, updated_at = ? WHERE key = ?").run(new Date().toISOString(), id);
      log(`book ${id} (added by link): trying again`);
    } else if (!known(id)) {
      lookups.set(id, { state: 'queued' });
    }
    kick();
  }

  // books whose processing is not finished: the retraining waits for them
  function pending() {
    return db.prepare("SELECT COUNT(*) AS n FROM manual_books WHERE state IN ('waiting', 'downloading', 'reading')").get().n;
  }

  // ------------------------------------------------ the background work, one book at a time

  function setState(id, state, fields = {}) {
    const f = Object.assign({ error: null, note: null }, fields);
    db.prepare('UPDATE manual_books SET state = ?, error = ?, note = ?, updated_at = ? WHERE key = ?').run(state, f.error, f.note, new Date().toISOString(), id);
    if (onChange) onChange();
  }

  // Looks up a book the catalog does not know: downloads its FB2 file (kept in data/fb2/) and reads the details.
  async function lookUp(id) {
    lookups.set(id, { state: 'looking' });
    try {
      const got = await getFb2(cfg, id);
      const r = parseFb2(got.buf);
      if (!r.meta) throw new Error('the FB2 file could not be read: ' + (r.reason || 'unknown reason'));
      fileMeta.set(id, {
        from: 'file',
        authors: r.meta.authors || [],
        title: c.cleanSpaces(r.meta.title) || null,
        series: c.cleanSpaces(r.meta.series) || null,
        seriesNo: r.meta.series_no != null && c.cleanSpaces(r.meta.series_no) !== '' ? c.cleanSpaces(r.meta.series_no) : null,
        year: r.meta.year || null,
      });
      lookups.delete(id);
      log(`book ${id}: details read from its FB2 file (the catalog does not have it)`);
    } catch (e) {
      lookups.set(id, { state: 'failed', error: plainError(e) });
      log(`book ${id}: the lookup failed - ${plainError(e)}`);
    }
  }

  // Download (or take the text of the daily updates), parse, measure. Ends in the state 'reading' or 'failed'.
  async function prepare(row) {
    const id = row.key;
    setState(id, 'downloading');
    let text;
    let meta;
    const feed = byKey('feed_books', id);
    const feedText = path.join(cfg.feedTextDir, id + '.txt');
    if (feed && feed.parse_status !== 'failed' && fs.existsSync(feedText)) {
      text = fs.readFileSync(feedText, 'utf8');
      meta = {
        authors: c.jsonList(feed.authors), title: feed.title, genres: c.jsonList(feed.genres), lang: feed.lang, src_lang: feed.src_lang,
        translators: c.jsonList(feed.translators), series: feed.series, series_no: feed.series_no, year: feed.year, annotation: feed.annotation,
      };
    } else {
      let got;
      try {
        got = await getFb2(cfg, id);
      } catch (e) {
        if (e.code === 'BUSY') {
          setState(id, 'waiting', { note: plainError(e) });
          return 'busy';
        }
        setState(id, 'failed', { error: plainError(e) });
        log(`book ${id} (added by link): ${plainError(e)}`);
        return 'failed';
      }
      let r;
      try {
        r = parseFb2(got.buf);
      } catch (e) {
        r = { ok: false, reason: 'parser crashed: ' + e.message };
      }
      if (!r.ok) {
        setState(id, 'failed', { error: 'the FB2 file could not be read: ' + r.reason });
        log(`book ${id} (added by link): the FB2 file could not be read: ${r.reason}`);
        return 'failed';
      }
      text = r.text;
      meta = r.meta;
    }
    fs.writeFileSync(path.join(textDir, id + '.txt'), text, 'utf8');
    const list = (a) => (a && a.length ? JSON.stringify(a) : null);
    const lang = c.normLang(meta.lang);
    const srcLang = c.normLang(meta.src_lang);
    const translators = meta.translators || [];
    const norm = c.normKey(meta.authors, meta.title);
    db.prepare(`UPDATE manual_books SET authors = ?, title = ?, series = ?, series_no = ?, year = ?, genres = ?, lang = ?, translators = ?,
        words = ?, chars = ?, is_translation = ?, annotation = ?, norm = COALESCE(?, norm), parse_status = 'ok' WHERE key = ?`)
      .run(list(meta.authors), c.cleanSpaces(meta.title) || row.title, c.cleanSpaces(meta.series) || null,
        meta.series_no != null && c.cleanSpaces(meta.series_no) !== '' ? c.cleanSpaces(meta.series_no) : null, meta.year || null,
        list(meta.genres), lang, list(translators), c.countWords(text), c.countChars(text),
        translators.length > 0 || (srcLang && lang && srcLang !== lang) ? 1 : 0, c.cleanSpaces(meta.annotation) || null, norm, id);
    // the style numbers of the whole text (the same as for the feed books), and the reader ratings
    const f = measure(text);
    db.prepare(`INSERT INTO stylometry (key, kind, text_source, bytes, features) VALUES (?, 'manual', 'manual', ?, ?)
      ON CONFLICT (key, kind) DO UPDATE SET text_source = excluded.text_source, bytes = excluded.bytes, features = excluded.features`)
      .run(id, Buffer.byteLength(text, 'utf8'), f ? JSON.stringify(f) : null);
    try {
      ratings.buildFacts(db, cfg, new Set([id]));
    } catch (e) {
      log(`book ${id}: the reader ratings could not be looked up (${e.message}); it counts as a book without votes`);
    }
    setState(id, 'reading');
    log(`book ${id} (added by link): text ready, ${c.countWords(text)} words; next the embeddings and the reading model`);
    return 'ok';
  }

  async function work() {
    if (working) return;
    working = true;
    let toRead = false;
    let busy = false;
    try {
      for (;;) {
        // details for the table first: I am looking at it
        const id = [...lookups].filter(([, l]) => l.state === 'queued').map(([k]) => k)[0];
        if (id) {
          await lookUp(id);
          if (onChange) onChange();
          continue;
        }
        const row = db.prepare("SELECT * FROM manual_books WHERE state IN ('waiting', 'downloading') AND (note IS NULL OR updated_at < ?) ORDER BY added_at, rowid LIMIT 1")
          .get(new Date(Date.now() - 2 * 60000).toISOString());
        if (!row) break;
        const r = await prepare(row);
        if (r === 'ok') toRead = true;
        if (r === 'busy') busy = true;
      }
    } catch (e) {
      log(`Books added by link: the background work stopped - ${e.message}`);
    } finally {
      working = false;
    }
    if (toRead || db.prepare("SELECT 1 FROM manual_books WHERE state = 'reading'").get()) onReadyToRead();
    if (busy) setTimeout(kick, 2 * 60000 + 1000);
    if (onChange) onChange();
  }

  function kick() {
    work();
  }

  return { readLine, readLines, addLines, removeLine, clearBatch, rows, add, isManual, retry, pending, kick, textDir };
}

module.exports = { create, readLine, readLines, plainError };
