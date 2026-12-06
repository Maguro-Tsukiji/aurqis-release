CREATE TABLE IF NOT EXISTS dot_requests (
 sequence INTEGER PRIMARY KEY AUTOINCREMENT,
 request_id TEXT NOT NULL UNIQUE,
 session_id TEXT NOT NULL,
 turn_id TEXT NOT NULL,
 body TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','claimed','completed','failed','cancelled')),
 claim_id TEXT,
 result TEXT,
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dot_subscriptions (
 id TEXT PRIMARY KEY,
 url TEXT NOT NULL,
 secret TEXT NOT NULL,
 expires_at TEXT NOT NULL,
 last_delivery TEXT
);

CREATE TABLE IF NOT EXISTS dot_cancellations (request_id TEXT PRIMARY KEY);

CREATE TABLE IF NOT EXISTS dot_approvals (
 approval_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, claim_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('tool','other')), summary TEXT NOT NULL, detail TEXT,
 status TEXT NOT NULL CHECK(status IN ('pending','resolved')),
 expires_at TEXT NOT NULL,
 decision TEXT CHECK(decision IN ('allow','deny')), resolved_by TEXT, message TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS dot_approvals_request ON dot_approvals(request_id,status);
