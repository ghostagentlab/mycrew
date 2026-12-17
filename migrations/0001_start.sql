-- MyCrew's database.
-- Who did something (created_by, updated_by, ...) is always one of:
--   u<hex>       a person (people.id)
--   moma         the AI project manager, whatever the crew calls it
--   bot:<name>   somebody's own AI agent (agents.name)
--   system       MyCrew itself

-- Workspace settings: name, time zone, the AI project manager's name, rules, model and (sealed) key.
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE people (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  color      TEXT NOT NULL,
  owner      INTEGER NOT NULL DEFAULT 0,   -- 1 = runs the workspace: invites, settings, accepts agents
  created_at TEXT NOT NULL,
  last_seen  TEXT,
  removed_at TEXT                          -- removed people keep their row, so old messages keep their name
);
CREATE UNIQUE INDEX people_owner ON people(owner) WHERE owner = 1;
CREATE UNIQUE INDEX people_name ON people(lower(name)) WHERE removed_at IS NULL;

-- Invite links. Only the SHA-256 of the link's secret is kept. person_id set = a new link for someone who lost their devices.
CREATE TABLE invites (
  id         TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  person_id  TEXT REFERENCES people(id),
  created_at TEXT NOT NULL,
  expires    INTEGER NOT NULL              -- unix ms
);

-- Sign-in with Face ID, fingerprint or a screen lock. Only PUBLIC keys: they can check a sign-in, never make one.
CREATE TABLE passkeys (
  id         TEXT PRIMARY KEY,             -- credential id from the device
  person_id  TEXT NOT NULL REFERENCES people(id),
  public_key TEXT NOT NULL,                -- base64url
  counter    INTEGER NOT NULL,             -- stays 0 for synced passkeys
  transports TEXT,                         -- JSON list, a hint for the browser
  label      TEXT NOT NULL,                -- e.g. "Mac"
  created_at TEXT NOT NULL,
  last_used  TEXT NOT NULL
);
CREATE INDEX passkeys_person ON passkeys(person_id);

-- Sign-in challenges already used once, kept until they would have run out anyway.
CREATE TABLE used_challenges (
  challenge TEXT PRIMARY KEY,
  expires   INTEGER NOT NULL
);

-- Signed-in devices. Only the SHA-256 of the cookie is kept.
CREATE TABLE sessions (
  token_hash  TEXT PRIMARY KEY,
  person_id   TEXT NOT NULL REFERENCES people(id),
  passkey_id  TEXT NOT NULL REFERENCES passkeys(id),
  expires     INTEGER NOT NULL,
  verified_at INTEGER NOT NULL             -- when this device last showed a face or finger
);

-- Wrong set-up codes, for the lock-out.
CREATE TABLE setup_failures (
  ip TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE TABLE projects (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  rules        TEXT NOT NULL DEFAULT '',   -- what the AI project manager must know or follow in this project
  memory       TEXT NOT NULL DEFAULT '',   -- the AI project manager's own notes on this project
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  overview     TEXT NOT NULL DEFAULT '',   -- the Status box
  overview_at  TEXT,
  overview_by  TEXT,
  factsheet    TEXT,                       -- {"todos": {"<person id>": [{"text","due","done"}]}, "facts": "Markdown"}
  factsheet_at TEXT,
  factsheet_by TEXT
);

-- The Today page.
CREATE TABLE todos (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  text       TEXT NOT NULL,
  done       INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT
);
CREATE TABLE events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  date       TEXT NOT NULL,                -- YYYY-MM-DD, as typed
  time       TEXT,                         -- HH:MM, or NULL = all day
  title      TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT
);
CREATE INDEX events_date ON events(date);

CREATE TABLE messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  text       TEXT NOT NULL,
  files      TEXT,                         -- JSON [{"id","name"}]; the name is kept for when the file is deleted
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX messages_project ON messages(project_id, id);

-- Files. The content is stored under r2_key (see src/store.ts); the name is only ever kept here.
CREATE TABLE files (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  r2_key     TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  flagged_by TEXT,                         -- "needs attention"; NULL = no flag
  flagged_at TEXT
);
CREATE INDEX files_project ON files(project_id);

-- Old versions, kept whenever a file's content is replaced.
CREATE TABLE file_versions (
  id          TEXT PRIMARY KEY,
  file_id     TEXT NOT NULL REFERENCES files(id),
  r2_key      TEXT NOT NULL UNIQUE,
  size        INTEGER NOT NULL,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  replaced_by TEXT NOT NULL,
  replaced_at TEXT NOT NULL
);
CREATE INDEX file_versions_file ON file_versions(file_id);

-- Documents the AI project manager has written and an open page still has to turn into a file (see src/drafts.ts).
CREATE TABLE drafts (
  id         TEXT PRIMARY KEY,             -- becomes the file's id
  project_id TEXT NOT NULL REFERENCES projects(id),
  message_id INTEGER REFERENCES messages(id), -- her reply, once it's posted; before that nobody can take it
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL,                -- word, excel, powerpoint, pdf
  spec       TEXT NOT NULL,                -- JSON
  created_at TEXT NOT NULL,
  taken_at   INTEGER,
  tries      INTEGER NOT NULL DEFAULT 0
);

-- What the AI project manager is doing in each project right now.
CREATE TABLE agent_status (
  project_id TEXT PRIMARY KEY REFERENCES projects(id),
  working    INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  rest_why   TEXT,                         -- can't answer now: 'limit', 'busy', 'key'
  rest_until TEXT,
  notice     TEXT                          -- a line under the chat, until a person writes
);

-- People's own AI agents, which come in through /mcp. Only the SHA-256 of the key is kept. Turning one off deletes its row.
CREATE TABLE agents (
  id          TEXT PRIMARY KEY,
  key_hash    TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  owner       TEXT NOT NULL REFERENCES people(id),
  created_at  TEXT NOT NULL,
  accepted_at TEXT,                        -- does nothing until the owner of the workspace accepts it
  listens     INTEGER NOT NULL DEFAULT 0,  -- 1 = its program is set up, so @name gives it a job (see src/jobs.ts)
  live_at     TEXT,                        -- when that program was last heard from
  last_used   TEXT,
  used_day    TEXT,
  used_count  INTEGER NOT NULL DEFAULT 0,
  text_day    TEXT,
  text_count  INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX agents_name ON agents(lower(name));

-- Jobs for people's own AI agents, from messages that name them. state: asking (waits for the agent's owner), ready, taken.
CREATE TABLE agent_jobs (
  id         TEXT PRIMARY KEY,
  agent_id   TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id),
  message_id INTEGER NOT NULL REFERENCES messages(id),
  asked_by   TEXT NOT NULL,
  state      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  taken_at   TEXT
);
CREATE INDEX agent_jobs_agent ON agent_jobs(agent_id, state);

-- Old copies: kept when a fact sheet or Status box is replaced, and when an agent changes or deletes a to-do
-- or event. kind = factsheet / overview (ref = project id), todo / event (ref = its id).
CREATE TABLE history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,
  ref         TEXT NOT NULL,
  content     TEXT NOT NULL,
  by          TEXT,
  at          TEXT,
  replaced_by TEXT NOT NULL,
  replaced_at TEXT NOT NULL,
  deleted     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX history_ref ON history(kind, ref, id);
