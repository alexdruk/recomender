"""Books I added by link on the page "My scores": embeddings and the reading model.

Run:  .venv/bin/python model/manual.py

The server (src/manual.js) downloads and parses each book, measures its style and looks up its
reader ratings; then the book has the state 'reading' and its text is in data/manual/text/<id>.txt.
This job takes every such book, one at a time, the same way as a book of the daily updates:
  1. embeddings of the whole text and of the opening (model/embed.py, BAAI/bge-m3), saved to
     data/emb/manual/<id>.npy and data/emb-open/manual/<id>.npy;
  2. the reading model (model/reader.py) reads it and rates it (table "readings", kind 'manual').
Then the state is 'ready' and the next training uses the book with my score.

When the long run of the reading model holds the reader lock, the book keeps the state 'reading'
and the server asks again later. When the reading model (Ollama) does not answer, the book gets
the state 'failed' with the reason; "Retry" on the page starts it again.
"""

import json
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

os.environ.setdefault("HF_HUB_OFFLINE", "1")  # the embedding model is already on this computer

sys.path.insert(0, str(Path(__file__).resolve().parent))
import embed as emb  # noqa: E402
import reader  # noqa: E402

TEXT_DIR = reader.TEXT_DIRS["manual"]


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def set_state(db, key, state, error=None, note=None):
    db.execute("UPDATE manual_books SET state = ?, error = ?, note = ?, updated_at = ? WHERE key = ?", (state, error, note, now(), key))
    db.commit()


def vector_paths(key):
    return emb.EMB / "manual" / f"{key}.npy", emb.EMB_OPEN / "manual" / f"{key}.npy"


class Embedder:
    """The embedding model, loaded the first time a book needs it."""

    def __init__(self):
        self.model = None

    def ensure(self, key):
        """Makes the vectors of one book (whole text and opening) unless they are there. Returns an error text or None."""
        whole, opening = vector_paths(key)
        if whole.exists() and opening.exists():
            return None
        text_file = TEXT_DIR / f"{key}.txt"
        if not text_file.exists():
            return "the text of the book is missing; press Retry to download it again"
        try:
            if self.model is None:
                self.model, device = emb.load_model()
                settings = json.loads(emb.SETTINGS.read_text()) if emb.SETTINGS.exists() else {}
                self.chunks = settings.get("chunks", emb.MAX_CHUNKS)
                print(f"  embedding model {emb.MODEL} on {device}", flush=True)
            text = text_file.read_text(encoding="utf-8")
            emb.save(whole, emb.embed(self.model, emb.cut_chunks(text, self.chunks)))
            emb.save(opening, emb.embed(self.model, emb.cut_chunks(emb.opening_of(text), self.chunks)))
        except Exception as e:  # noqa: BLE001 - any failure is shown on the page, in words
            return f"the embeddings could not be made: {e}"
        print(f"  {key}: embeddings saved", flush=True)
        return None


def next_key(db, done):
    """The next book to do. The list is read again every time: the server may finish a download while this job runs."""
    for r in db.execute("SELECT key FROM manual_books WHERE state = 'reading' ORDER BY added_at, rowid"):
        if r["key"] not in done:
            return r["key"]
    return None


def main():
    db = reader.connect()
    done = set()
    if next_key(db, done) is None:
        print("Books added by link: nothing to read.")
        return
    # can the reading model read now? It may be switched off (Ollama) or busy with its long run.
    why_not, have_lock = None, False
    try:
        reader.ready(reader.MODEL)
        have_lock = reader.take_lock("the books added by link")
        if not have_lock:
            why_not = "busy"
    except reader.ReaderError as e:
        why_not = f"the reading model does not answer (is Ollama running?): {e}"
    embedder = Embedder()
    try:
        n = 0
        while (key := next_key(db, done)) is not None:
            done.add(key)
            # 1. the embeddings of the whole text and of the opening
            error = embedder.ensure(key)
            if error:
                set_state(db, key, "failed", error)
                print(f"  {key}: {error}", flush=True)
                continue
            # 2. the reading model
            if why_not == "busy":
                set_state(db, key, "reading", note="waits for the reading model: its long run is using it")
                continue
            if why_not:
                set_state(db, key, "failed", why_not)
                continue
            t0 = time.time()
            try:
                row = reader.read_book(db, "manual", key)
            except Exception as e:  # noqa: BLE001 - ReaderError or anything else: shown on the page, in words
                set_state(db, key, "failed", f"the reading model failed: {e}")
                print(f"  {key}: the reading model failed - {e}", flush=True)
                if isinstance(e, reader.ReaderError) and "does not answer" in str(e):
                    why_not = f"the reading model does not answer (is Ollama running?): {e}"
                continue
            if row is None:
                set_state(db, key, "failed", "the text of the book is missing; press Retry to download it again")
                continue
            if not all(p.exists() for p in vector_paths(key)):
                set_state(db, key, "failed", "the embeddings are missing; press Retry")
                continue
            set_state(db, key, "ready")
            n += 1
            print(f"  {key}: {reader.title_of(db, 'manual', key)} - read in {time.time() - t0:.0f} s, ready", flush=True)
        print(f"Books added by link: {n} ready.")
    finally:
        if have_lock:
            reader.drop_lock()
        db.close()


if __name__ == "__main__":
    main()
