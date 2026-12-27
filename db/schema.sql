PRAGMA application_id = 0x444D4258;
PRAGMA user_version = 1;

CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  requirement TEXT NOT NULL,
  acceptance_criteria TEXT NOT NULL,
  criteria_rev INTEGER NOT NULL CHECK (criteria_rev >= 1),
  assignee TEXT NOT NULL CHECK (assignee IN ('zhizhou', 'codex')),
  status TEXT NOT NULL CHECK (status IN (
    'open', 'in_progress', 'blocked', 'ready_for_review', 'returned', 'accepted', 'unverifiable'
  )),
  current_delivery_event_id TEXT,
  review_rev INTEGER NOT NULL CHECK (review_rev >= 1),
  work_rev INTEGER NOT NULL CHECK (work_rev >= 1),
  verification_scope TEXT NOT NULL CHECK (verification_scope IN ('static_artifact', 'runtime_state')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (current_delivery_event_id, task_id) REFERENCES events(event_id, task_id)
) STRICT;

CREATE TABLE operation_receipts (
  commit_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  epoch_gen INTEGER NOT NULL CHECK (epoch_gen >= 1),
  actor TEXT NOT NULL CHECK (actor IN ('xiaolong', 'zhizhou', 'codex', 'system')),
  channel TEXT NOT NULL CHECK (channel IN ('web', 'machine', 'system')),
  op_id TEXT NOT NULL,
  action TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  result_json TEXT NOT NULL CHECK (json_valid(result_json)),
  committed_at TEXT NOT NULL,
  UNIQUE (actor, op_id)
) STRICT;

CREATE TABLE events (
  event_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  commit_seq INTEGER NOT NULL REFERENCES operation_receipts(commit_seq),
  event_index INTEGER NOT NULL CHECK (event_index >= 0),
  kind TEXT NOT NULL CHECK (kind IN (
    'task_created', 'criteria_changed', 'reassigned', 'work_started', 'work_blocked',
    'progress', 'comment', 'evidence_added', 'delivery', 'ask_opened', 'ask_answered',
    'ask_withdrawn', 'objection_raised', 'ask_adjudicated', 'accepted', 'returned',
    'marked_unverifiable', 'reverified'
  )),
  actor TEXT NOT NULL CHECK (actor IN ('xiaolong', 'zhizhou', 'codex')),
  channel TEXT NOT NULL CHECK (channel IN ('web', 'machine')),
  body TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at TEXT NOT NULL,
  UNIQUE (event_id, task_id),
  UNIQUE (commit_seq, event_index)
) STRICT;

CREATE TABLE asks (
  ask_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  kind TEXT NOT NULL CHECK (kind IN ('question', 'evidence_request', 'objection', 'review_failure')),
  severity TEXT NOT NULL CHECK (severity IN ('normal', 'blocking')),
  raised_by TEXT NOT NULL CHECK (raised_by IN ('xiaolong', 'zhizhou', 'codex')),
  assigned_to TEXT NOT NULL CHECK (assigned_to IN ('xiaolong', 'zhizhou', 'codex')),
  source_event_id TEXT NOT NULL UNIQUE REFERENCES events(event_id),
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'withdrawn', 'adjudicated')),
  resolution_note TEXT,
  resolved_by TEXT CHECK (resolved_by IS NULL OR resolved_by IN ('xiaolong', 'zhizhou', 'codex')),
  resolved_event_id TEXT REFERENCES events(event_id),
  resolved_at TEXT,
  created_at TEXT NOT NULL,
  CHECK (
    (kind IN ('objection', 'review_failure') AND severity = 'blocking' AND assigned_to = 'xiaolong')
    OR (kind IN ('question', 'evidence_request') AND severity = 'normal')
  )
) STRICT;

CREATE TABLE evidence_items (
  evidence_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  criteria_rev INTEGER NOT NULL CHECK (criteria_rev >= 1),
  criteria_ref TEXT NOT NULL,
  origin_path TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  observed_by TEXT NOT NULL CHECK (observed_by IN ('zhizhou', 'codex')),
  target_ref TEXT NOT NULL,
  verification_scope TEXT NOT NULL CHECK (verification_scope IN ('static_artifact', 'runtime_state')),
  content TEXT NOT NULL CHECK (length(CAST(content AS BLOB)) <= 32768),
  content_sha256 TEXT NOT NULL,
  truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE reminders (
  reminder_id TEXT PRIMARY KEY,
  author TEXT NOT NULL CHECK (author = 'xiaolong'),
  recipient TEXT NOT NULL CHECK (recipient = 'xiaolong'),
  task_id TEXT REFERENCES tasks(task_id),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'snoozed', 'done')),
  snoozed_until TEXT,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_events_task_commit ON events(task_id, commit_seq);
CREATE INDEX idx_asks_task_status_severity ON asks(task_id, status, severity);
CREATE INDEX idx_asks_assigned_status ON asks(assigned_to, status);
CREATE INDEX idx_evidence_task_criteria ON evidence_items(task_id, criteria_rev);
CREATE INDEX idx_reminders_status ON reminders(status);
CREATE INDEX idx_receipts_epoch_commit ON operation_receipts(epoch_gen, commit_seq);

CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are immutable');
END;

CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are immutable');
END;

CREATE TRIGGER evidence_items_no_update BEFORE UPDATE ON evidence_items
BEGIN
  SELECT RAISE(ABORT, 'evidence_items are immutable');
END;

CREATE TRIGGER evidence_items_no_delete BEFORE DELETE ON evidence_items
BEGIN
  SELECT RAISE(ABORT, 'evidence_items are immutable');
END;
