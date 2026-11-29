-- ─────────────────────────────────────────────────────────────────────────────
--  006_feedback_drafts.sql
--  Additive migration for colleague feedback drafts.
--  NOTE: This migration must NOT be run automatically during tests or builds.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS feedback_drafts (
  id             TEXT        PRIMARY KEY,
  evaluation_id  TEXT        NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
  author_id      TEXT        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project        TEXT        CHECK (project IS NULL OR char_length(project) <= 100),
  behaviour      TEXT        CHECK (behaviour IS NULL OR behaviour IN ('communication', 'ownership', 'quality', 'teamwork', 'clientFocus')),
  rating         INTEGER     CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5)),
  context        TEXT        CHECK (context IS NULL OR char_length(context) <= 300),
  comment        TEXT        CHECK (comment IS NULL OR char_length(comment) <= 1000),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (evaluation_id, author_id)
);

CREATE INDEX IF NOT EXISTS idx_feedback_drafts_eval_author ON feedback_drafts (evaluation_id, author_id);
CREATE INDEX IF NOT EXISTS idx_feedback_drafts_author_id ON feedback_drafts (author_id);
