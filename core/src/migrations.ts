/** 版ごとの移行。公開後は既存の要素を書き換えず、必ず末尾に足す */
const MIGRATIONS: readonly string[] = [`
CREATE TABLE devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, call_name TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, last_check_at INTEGER, last_check_json TEXT, created_at INTEGER NOT NULL);
CREATE TABLE agents(id TEXT PRIMARY KEY, name TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE contacts(id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN('line_user','line_group')),
  dest_enc TEXT NOT NULL, dest_lookup TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE routes(device_id TEXT NOT NULL REFERENCES devices(id), contact_id TEXT NOT NULL REFERENCES contacts(id),
  tier TEXT NOT NULL CHECK(tier IN('primary','backup')), PRIMARY KEY(device_id, contact_id));
CREATE TABLE events(number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, device_id TEXT NOT NULL,
  call_name TEXT NOT NULL, drill INTEGER NOT NULL, pressed_at INTEGER NOT NULL, time_estimated INTEGER NOT NULL,
  received_at INTEGER NOT NULL, state TEXT NOT NULL, step INTEGER NOT NULL DEFAULT 0, next_step_at INTEGER,
  last_nudge_at INTEGER, ended_at INTEGER);
CREATE TABLE deliveries(id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL, contact_id TEXT NOT NULL,
  kind TEXT NOT NULL, tier TEXT NOT NULL, retry_key TEXT NOT NULL UNIQUE, body TEXT NOT NULL, status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER, last_error TEXT, created_at INTEGER NOT NULL, accepted_at INTEGER);
CREATE TABLE replies(id INTEGER PRIMARY KEY AUTOINCREMENT, webhook_event_id TEXT NOT NULL UNIQUE, event_id TEXT NOT NULL,
  contact_id TEXT NOT NULL, name TEXT NOT NULL, label TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE enroll_codes(code_hash TEXT PRIMARY KEY, name TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE notices(id INTEGER PRIMARY KEY AUTOINCREMENT, dedup_key TEXT NOT NULL UNIQUE, text TEXT NOT NULL,
  status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE counters(day TEXT PRIMARY KEY, requests INTEGER NOT NULL);
CREATE INDEX deliveries_due ON deliveries(status, next_attempt_at);
CREATE INDEX events_state ON events(state, next_step_at);
`, `
ALTER TABLE contacts ADD COLUMN lost_at INTEGER;
`, `
CREATE TABLE callers(id TEXT PRIMARY KEY, name TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, status_json TEXT, no_service_since INTEGER, sim_due TEXT, created_at INTEGER NOT NULL);
CREATE TABLE phones(id TEXT PRIMARY KEY, name TEXT NOT NULL, number_enc TEXT NOT NULL, number_lookup TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1, monthly INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE phone_routes(device_id TEXT NOT NULL REFERENCES devices(id), phone_id TEXT NOT NULL REFERENCES phones(id),
  position INTEGER NOT NULL, PRIMARY KEY(device_id, phone_id));
CREATE TABLE calls(n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, event_id TEXT, phone_id TEXT NOT NULL, caller_id TEXT,
  round INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, assigned_at INTEGER, answered_at INTEGER, ended_at INTEGER);
CREATE INDEX calls_event ON calls(event_id);
CREATE INDEX calls_open ON calls(ended_at);
CREATE INDEX calls_phone ON calls(phone_id, ended_at);
`, `
ALTER TABLE devices ADD COLUMN press_sound INTEGER NOT NULL DEFAULT 0;
`, `
CREATE TABLE hooks(id TEXT PRIMARY KEY, name TEXT NOT NULL, config_enc TEXT NOT NULL, events TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE hook_routes(device_id TEXT NOT NULL REFERENCES devices(id), hook_id TEXT NOT NULL REFERENCES hooks(id), PRIMARY KEY(device_id, hook_id));
CREATE TABLE hook_jobs(id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, event_id TEXT NOT NULL, hook_id TEXT NOT NULL,
  type TEXT NOT NULL, vars TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER,
  last_error TEXT, created_at INTEGER NOT NULL);
CREATE INDEX hook_jobs_due ON hook_jobs(status, next_attempt_at);
CREATE INDEX hook_jobs_event ON hook_jobs(event_id, hook_id);
`, `
ALTER TABLE events ADD COLUMN followup INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN nudges INTEGER NOT NULL DEFAULT 0;
CREATE TABLE event_aliases(id TEXT PRIMARY KEY, event_id TEXT NOT NULL);
CREATE INDEX event_aliases_event ON event_aliases(event_id);
`, `
ALTER TABLE callers ADD COLUMN number_enc TEXT;
`];

/** 未適用の版だけを順に適用し、適用後の版番号を返す。版ごとに取り消し可能なまとまりとして実行する */
export function migrate(storage: DurableObjectStorage, migrations: readonly string[] = MIGRATIONS): number {
  const { sql } = storage;
  sql.exec("CREATE TABLE IF NOT EXISTS schema_version(version INTEGER NOT NULL)");
  let version = sql.exec<{ v: number | null }>("SELECT MAX(version) AS v FROM schema_version").one().v ?? 0;
  while (version < migrations.length) {
    storage.transactionSync(() => {
      sql.exec(migrations[version]!);
      sql.exec("INSERT INTO schema_version(version) VALUES (?)", version + 1);
    });
    version++;
  }
  return version;
}
