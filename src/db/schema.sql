PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  phone         TEXT,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'CUSTOMER',  -- CUSTOMER | PROVIDER | ADMIN
  avatar_hue    INTEGER NOT NULL DEFAULT 210,
  timezone      TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  created_at    TEXT NOT NULL
);

-- A provider is a staff member who delivers services.
CREATE TABLE IF NOT EXISTS providers (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  title           TEXT NOT NULL DEFAULT 'Specialist',
  bio             TEXT DEFAULT '',
  rating_sum      INTEGER NOT NULL DEFAULT 0,
  rating_count    INTEGER NOT NULL DEFAULT 0,
  slot_interval   INTEGER NOT NULL DEFAULT 15,   -- granularity of offered start times, minutes
  buffer_minutes  INTEGER NOT NULL DEFAULT 5,    -- clean-up gap after each appointment
  lead_minutes    INTEGER NOT NULL DEFAULT 60,   -- min notice before a booking can start
  horizon_days    INTEGER NOT NULL DEFAULT 45,   -- how far ahead bookings are allowed
  max_per_day     INTEGER NOT NULL DEFAULT 12,
  active          INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS services (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  description   TEXT DEFAULT '',
  category      TEXT NOT NULL DEFAULT 'General',
  duration      INTEGER NOT NULL,               -- minutes
  price         INTEGER NOT NULL,               -- minor units (paise/cents)
  color         TEXT NOT NULL DEFAULT '#6366f1',
  icon          TEXT NOT NULL DEFAULT 'sparkles',
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS provider_services (
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  service_id  TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  PRIMARY KEY (provider_id, service_id)
);

-- Recurring weekly availability. weekday: 0=Sun .. 6=Sat. Times are "HH:MM" local.
CREATE TABLE IF NOT EXISTS availability (
  id          TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  weekday     INTEGER NOT NULL,
  start_time  TEXT NOT NULL,
  end_time    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_avail_provider ON availability(provider_id, weekday);

-- One-off blocks: holidays, lunch on a specific day, sick leave.
CREATE TABLE IF NOT EXISTS time_off (
  id          TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  starts_at   TEXT NOT NULL,   -- ISO minute precision, local wall time
  ends_at     TEXT NOT NULL,
  reason      TEXT DEFAULT '',
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_timeoff_provider ON time_off(provider_id, starts_at);

CREATE TABLE IF NOT EXISTS appointments (
  id             TEXT PRIMARY KEY,
  code           TEXT NOT NULL UNIQUE,          -- human friendly reference
  customer_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_id    TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  service_id     TEXT NOT NULL REFERENCES services(id),
  starts_at      TEXT NOT NULL,                 -- 'YYYY-MM-DDTHH:MM'
  ends_at        TEXT NOT NULL,                 -- includes service duration only
  blocked_until  TEXT NOT NULL,                 -- ends_at + provider buffer, used for overlap
  status         TEXT NOT NULL DEFAULT 'CONFIRMED', -- CONFIRMED|COMPLETED|CANCELLED|NO_SHOW
  price          INTEGER NOT NULL,
  notes          TEXT DEFAULT '',
  series_id      TEXT,                          -- groups a recurring set
  cancelled_by   TEXT,
  cancel_reason  TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_appt_provider_time ON appointments(provider_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_appt_customer ON appointments(customer_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_appt_status ON appointments(status);

CREATE TABLE IF NOT EXISTS waitlist (
  id          TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  service_id  TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  date        TEXT NOT NULL,                  -- 'YYYY-MM-DD'
  status      TEXT NOT NULL DEFAULT 'WAITING', -- WAITING | NOTIFIED | CLOSED
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_waitlist_lookup ON waitlist(provider_id, date, status);

CREATE TABLE IF NOT EXISTS reviews (
  id             TEXT PRIMARY KEY,
  appointment_id TEXT NOT NULL UNIQUE REFERENCES appointments(id) ON DELETE CASCADE,
  customer_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_id    TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  rating         INTEGER NOT NULL,
  comment        TEXT DEFAULT '',
  created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL DEFAULT '',
  link       TEXT,
  read_at    TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_log (
  id         TEXT PRIMARY KEY,
  actor_id   TEXT,
  action     TEXT NOT NULL,
  entity     TEXT NOT NULL,
  entity_id  TEXT,
  meta       TEXT,
  created_at TEXT NOT NULL
);
