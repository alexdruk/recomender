"""Books I marked "Already read" on the recommendations page, and the other editions of the same books.

A book that I read long ago and do not want to read again is dropped from the recommendations
without a verdict. It is stored in the table book_state with the state 'already_read'. Every
other edition of the same book (the same normalised author and title, "parsed.norm") counts as
the same book, also an edition that is uploaded later.

The view "already_read_books" lists them: (source, key). The page and the daily loop use it
through src/daily.js (the same SQL), the model through the functions below.

What the model does with them (model/recommend.py, model/reader.py):
  - they are never used for training, neither as a negative nor in any other role,
    unless I gave the book a score (then it is a normal scored book);
  - they are not scored again, and the reading model does not read them for the daily list.
"""

# the same text as in src/daily.js (ensureTables)
VIEW_SQL = """CREATE VIEW IF NOT EXISTS already_read_books AS
  SELECT 'feed' AS source, key FROM book_state WHERE state = 'already_read'
  UNION
  SELECT p.source, p.key FROM parsed p
  WHERE p.norm IS NOT NULL AND p.norm IN (
    SELECT q.norm FROM book_state b JOIN parsed q ON q.source = 'feed' AND q.key = b.key
    WHERE b.state = 'already_read' AND q.norm IS NOT NULL)"""


def ensure_view(db):
    db.execute(VIEW_SQL)


def keys(db, source):
    """The keys of the books of one source ('feed', 'matched', 'rated', ...) that are 'already read' or another edition of such a book."""
    ensure_view(db)
    return {r[0] for r in db.execute("SELECT key FROM already_read_books WHERE source = ?", (source,))}
