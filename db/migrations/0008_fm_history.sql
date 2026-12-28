CREATE TABLE fm_receptions (
  site_key TEXT NOT NULL,
  simulated INTEGER NOT NULL CHECK (simulated IN (0, 1)),
  freq_hz INTEGER NOT NULL CHECK (freq_hz BETWEEN 64000000 AND 108000000),
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL CHECK (last_at >= first_at),
  best_snr_db REAL,
  PRIMARY KEY (site_key, simulated, freq_hz)
) STRICT, WITHOUT ROWID;

CREATE TABLE fm_identities (
  site_key TEXT NOT NULL,
  simulated INTEGER NOT NULL,
  freq_hz INTEGER NOT NULL,
  pi TEXT NOT NULL CHECK (pi GLOB '[1-9A-F][0-9A-F][0-9A-F][0-9A-F]'),
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL CHECK (last_at >= first_at),
  af_json TEXT NOT NULL CHECK (json_type(af_json) = 'array'),
  PRIMARY KEY (site_key, simulated, freq_hz, pi),
  FOREIGN KEY (site_key, simulated, freq_hz)
    REFERENCES fm_receptions (site_key, simulated, freq_hz) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE fm_identity_names (
  site_key TEXT NOT NULL,
  simulated INTEGER NOT NULL,
  freq_hz INTEGER NOT NULL,
  pi TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 8),
  last_at INTEGER NOT NULL,
  PRIMARY KEY (site_key, simulated, freq_hz, pi, name),
  FOREIGN KEY (site_key, simulated, freq_hz, pi)
    REFERENCES fm_identities (site_key, simulated, freq_hz, pi) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE INDEX fm_identity_names_recency
  ON fm_identity_names (site_key, simulated, freq_hz, pi, last_at DESC, name);

CREATE TABLE fm_scans (
  site_key TEXT NOT NULL,
  simulated INTEGER NOT NULL CHECK (simulated IN (0, 1)),
  id TEXT NOT NULL,
  site_label TEXT NOT NULL CHECK (length(site_label) BETWEEN 1 AND 96),
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL CHECK (ended_at >= started_at),
  status TEXT NOT NULL CHECK (status IN ('complete', 'cancelled', 'failed')),
  results_json TEXT NOT NULL CHECK (json_type(results_json) = 'array'),
  PRIMARY KEY (site_key, simulated, id)
) STRICT, WITHOUT ROWID;

CREATE INDEX fm_scans_recency ON fm_scans (site_key, simulated, ended_at DESC, started_at DESC, id);
