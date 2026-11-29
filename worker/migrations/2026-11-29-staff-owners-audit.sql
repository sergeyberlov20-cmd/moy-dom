-- Этап «управление»: ответственные в заявках, сотрудники, журнал действий
ALTER TABLE leads ADD COLUMN owner_id TEXT;
ALTER TABLE leads ADD COLUMN owner_name TEXT;
ALTER TABLE leads ADD COLUMN taken_at TEXT;

CREATE TABLE IF NOT EXISTS staff (
  id         TEXT PRIMARY KEY,                      -- telegram user id
  name       TEXT NOT NULL,
  role       TEXT NOT NULL DEFAULT 'manager',        -- owner | manager | editor
  active     INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  actor_id   TEXT,
  actor_name TEXT,
  action     TEXT NOT NULL,                          -- lead.take | lead.done | lead.delete | object.remove | price.change | staff.add | blog.publish
  target     TEXT,                                   -- lead:12 | object:61 | blog:slug
  meta       TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_created ON audit (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_leads_owner   ON leads (owner_id, created_at DESC);