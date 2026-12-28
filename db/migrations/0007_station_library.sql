CREATE TABLE station_folders (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE
) STRICT;

CREATE TABLE station_favorites (
  module TEXT NOT NULL CHECK (module IN ('fm', 'pmr', 'airband', 'maritime')),
  freq_hz INTEGER NOT NULL CHECK (freq_hz > 0),
  source_id TEXT NOT NULL,
  label TEXT NOT NULL,
  band_id TEXT,
  channel_number INTEGER,
  folder_id TEXT REFERENCES station_folders(id) ON DELETE SET NULL,
  notes TEXT NOT NULL,
  color TEXT NOT NULL CHECK (color IN ('none', 'cyan', 'green', 'amber', 'violet', 'rose')),
  position INTEGER NOT NULL CHECK (position >= 0),
  PRIMARY KEY (module, freq_hz)
) STRICT;

CREATE INDEX station_favorites_folder_order ON station_favorites (folder_id, position);

CREATE TABLE station_recents (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  module TEXT NOT NULL CHECK (module IN ('fm', 'pmr', 'airband', 'maritime')),
  freq_hz INTEGER NOT NULL CHECK (freq_hz > 0),
  source_id TEXT NOT NULL,
  label TEXT NOT NULL,
  band_id TEXT,
  channel_number INTEGER,
  tuned_at_ms INTEGER NOT NULL,
  UNIQUE (module, freq_hz)
) STRICT;
