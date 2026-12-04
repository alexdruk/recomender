"""Books never to be shown again on the recommendations page, and the other editions of the same books.

Two kinds of books:
  - books I marked "Already read": read long ago, dropped from the recommendations without a
    verdict. They are stored in the table book_state with the state 'already_read';
  - books I added by link on the page "My scores" (table manual_books, src/manual.js). They have
    my score.
Every other edition of such a book (the same normalised author and title, "parsed.norm") counts as
the same book, also an edition that is uploaded later.

The view "already_read_books" lists them all: (source, key). (The name stays from the time it held
the "Already read" books only.) The page and the daily loop use it through src/daily.js (the same
SQL), the model through the functions below.

What the model does with them (model/recommend.py, model/reader.py):
  - they are never used for training, neither as a negative nor in any other role,
    unless I gave the book a score (then it is a normal scored book);
  - they are not scored again, and the reading model does not read them for the daily list.
"""

# the same text as in src/daily.js (ensureTables)
MANUAL_TABLE_SQL = """CREATE TABLE IF NOT EXISTS manual_books (
  key TEXT PRIMARY KEY, added_at TEXT NOT NULL, place TEXT, state TEXT NOT NULL, error TEXT, note TEXT,
  authors TEXT, title TEXT, series TEXT, series_no TEXT, year INTEGER, genres TEXT, lang TEXT, translators TEXT,
  words INTEGER, chars INTEGER, is_translation INTEGER, annotation TEXT, norm TEXT, parse_status TEXT, updated_at TEXT)"""

VIEW_SQL = """CREATE VIEW IF NOT EXISTS already_read_books AS
  SELECT 'feed' AS source, key FROM book_state WHERE state = 'already_read'
  UNION
  SELECT 'feed' AS source, key FROM manual_books
  UNION
  SELECT p.source, p.key FROM parsed p
  WHERE p.norm IS NOT NULL AND p.norm IN (
    SELECT q.norm FROM book_state b JOIN parsed q ON q.source = 'feed' AND q.key = b.key
    WHERE b.state = 'already_read' AND q.norm IS NOT NULL
    UNION
    SELECT norm FROM manual_books WHERE norm IS NOT NULL)"""


def ensure_view(db):
    db.execute("CREATE TABLE IF NOT EXISTS book_state (key TEXT PRIMARY KEY, state TEXT NOT NULL, time TEXT NOT NULL)")
    db.execute(MANUAL_TABLE_SQL)
    old = db.execute("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'already_read_books'").fetchone()
    if old and "manual_books" not in old[0]:
        db.execute("DROP VIEW already_read_books")  # made before the books added by link
    db.execute(VIEW_SQL)


def keys(db, source):
    """The keys of the books of one source ('feed', 'matched', 'rated', ...) that are never to be shown again or another edition of such a book."""
    ensure_view(db)
    return {r[0] for r in db.execute("SELECT key FROM already_read_books WHERE source = ?", (source,))}
