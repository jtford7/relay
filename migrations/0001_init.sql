-- Relay schema. One file, idempotent enough to re-run against a fresh D1.

-- A source of knowledge: a document the rep uploaded, or a knowledge-base
-- note they wrote in the app. `body` is the extracted plain text; the
-- original bytes (if there were any) live in R2 under r2_key.
CREATE TABLE IF NOT EXISTS documents (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'doc',   -- 'doc' | 'kb'
  mime        TEXT NOT NULL DEFAULT 'text/markdown',
  body        TEXT NOT NULL,
  r2_key      TEXT,
  bytes       INTEGER NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS documents_name ON documents(name);

-- Chunks are what retrieval actually searches. id is an INTEGER so FTS5 can
-- use it as its content_rowid and Vectorize can use it as a vector id.
CREATE TABLE IF NOT EXISTS chunks (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id  TEXT NOT NULL,
  source  TEXT NOT NULL,                     -- document name, for citations
  kind    TEXT NOT NULL DEFAULT 'doc',
  ord     INTEGER NOT NULL,
  text    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_doc ON chunks(doc_id);

-- Keyword half of retrieval: FTS5 over chunk text, BM25-ranked.
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts
  USING fts5(text, content='chunks', content_rowid='id');

CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES('delete', old.id, old.text);
  INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;

-- A customer the rep types in themselves. No CRM, no company permissions.
CREATE TABLE IF NOT EXISTS customers (
  name        TEXT PRIMARY KEY,
  industry    TEXT NOT NULL DEFAULT '',
  deal_stage  TEXT NOT NULL DEFAULT '',
  pain_points TEXT NOT NULL DEFAULT '',
  notes       TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL
);

-- One call. status 'live' while it's in progress, 'saved' once wrapped up.
CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL DEFAULT 'New call',
  customer   TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'live',   -- 'live' | 'saved'
  transcript TEXT NOT NULL DEFAULT '',
  sfdc       TEXT NOT NULL DEFAULT '',
  email      TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  saved_at   TEXT
);
CREATE INDEX IF NOT EXISTS sessions_status ON sessions(status, started_at DESC);
CREATE INDEX IF NOT EXISTS sessions_customer ON sessions(customer, started_at DESC);

-- One question asked during a call, its answer, and the rep's grade on it.
CREATE TABLE IF NOT EXISTS entries (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  ord        INTEGER NOT NULL,
  asked_at   TEXT NOT NULL,
  question   TEXT NOT NULL,
  answer     TEXT NOT NULL,
  sources    TEXT NOT NULL DEFAULT '[]',     -- JSON array of document names
  grade      TEXT,                           -- 'good' | 'wrong' | NULL
  correction TEXT NOT NULL DEFAULT '',
  -- is_gap: the sources said nothing useful. is_partial: the answer was
  -- good but named something it couldn't cover. Only is_gap reaches the
  -- Gaps screen; see looksLikeAGap in markdown.ts.
  is_gap     INTEGER NOT NULL DEFAULT 0,
  is_partial INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS entries_session ON entries(session_id, ord);
CREATE INDEX IF NOT EXISTS entries_gap ON entries(is_gap);
