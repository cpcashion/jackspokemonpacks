-- Jack's Pokémon Collection — D1 (SQLite) schema.
--
-- This is the Postgres schema that server.js builds at boot (initDB plus every
-- ALTER TABLE ... ADD COLUMN IF NOT EXISTS), flattened into one migration and
-- translated to SQLite. Column names and meanings are unchanged so the ported
-- code and the one-time Neon → D1 import line up column for column.
--
-- Differences from Postgres, all deliberate:
--   * SERIAL            → INTEGER PRIMARY KEY (SQLite rowid alias).
--   * TIMESTAMP         → TEXT holding ISO-8601 UTC ("2026-11-30T18:41:00.000Z").
--                         Every writer (defaults, the pg shim's NOW(), JS Dates)
--                         uses this one format, so string comparison is time
--                         comparison and the API emits the same strings the
--                         Postgres driver used to serialize.
--   * JSONB             → TEXT containing JSON (the shim parses it on read).
--   * Photos            → no longer base64 text in the card rows. image_data /
--                         thumb_data now hold a short reference ("photo:<id>")
--                         to a BLOB row in `photos`, so every existing
--                         "image_data <> ''" check still means "has a photo",
--                         and no card query ever drags photo bytes along.
--   * collection_rev    → maintained by row-level triggers (SQLite has no
--                         statement-level triggers). Same meaning: it moves on
--                         any write to the three tables the collection payload
--                         is built from.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL DEFAULT '',
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS portfolio_cards (
    id INTEGER PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    card_name TEXT NOT NULL,
    card_set TEXT DEFAULT '',
    card_number TEXT DEFAULT '',
    rarity TEXT DEFAULT 'Unknown',
    condition TEXT DEFAULT 'Unknown',
    is_holo INTEGER DEFAULT 0,
    is_first_edition INTEGER DEFAULT 0,
    confidence REAL DEFAULT 0,
    image_data TEXT DEFAULT '',
    image_url TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    year INTEGER DEFAULT 0,
    language TEXT DEFAULT 'English',
    holo_type TEXT DEFAULT 'Unknown',
    highest_recent_sale REAL DEFAULT 0,
    highest_recent_sale_source TEXT DEFAULT '',
    highest_recent_sale_url TEXT DEFAULT '',
    added_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    current_price REAL DEFAULT 0,
    price_source TEXT DEFAULT '',
    price_source_url TEXT DEFAULT '',
    last_price_check TEXT,
    price_sources TEXT DEFAULT '{}',
    best_sold_price REAL DEFAULT 0,
    best_sold_source TEXT DEFAULT '',
    variant_key TEXT DEFAULT '',
    needs_review INTEGER DEFAULT 0,
    price_confidence REAL DEFAULT 0,
    price_marketplace TEXT DEFAULT '',
    price_variant TEXT DEFAULT '',
    price_variant_matched INTEGER DEFAULT 0,
    price_low REAL DEFAULT 0,
    price_high REAL DEFAULT 0,
    price_tier TEXT DEFAULT '',
    price_explanation TEXT DEFAULT '',
    is_source_photo INTEGER DEFAULT 0,
    artwork_match TEXT DEFAULT '',
    source_cards_found INTEGER,
    source_extracted_at TEXT,
    source_photo_id INTEGER,
    thumb_data TEXT DEFAULT '',
    card_name_en TEXT DEFAULT '',
    set_code TEXT DEFAULT '',
    verified_source TEXT DEFAULT '',
    types TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_portfolio_variant ON portfolio_cards(user_id, variant_key);
CREATE INDEX IF NOT EXISTS idx_portfolio_refresh ON portfolio_cards(last_price_check);

CREATE TABLE IF NOT EXISTS price_history (
    id INTEGER PRIMARY KEY,
    card_id INTEGER REFERENCES portfolio_cards(id) ON DELETE CASCADE,
    price REAL NOT NULL,
    source TEXT DEFAULT 'market',
    recorded_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    source_url TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_price_history_card ON price_history(card_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS card_copies (
    id INTEGER PRIMARY KEY,
    card_id INTEGER NOT NULL REFERENCES portfolio_cards(id) ON DELETE CASCADE,
    condition TEXT DEFAULT 'Unknown',
    grade TEXT DEFAULT '',
    grader TEXT DEFAULT '',
    manual_value REAL DEFAULT 0,
    acquired_price REAL DEFAULT 0,
    acquired_at TEXT,
    notes TEXT DEFAULT '',
    image_data TEXT DEFAULT '',
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_card_copies_card ON card_copies(card_id);

-- Photo bytes. One row per stored JPEG.
--   kind  'full' (≤700×980, the card sheet / AI re-reads) or 'thumb' (≤220×308,
--         the collection grid).
--   phash 64-char difference hash computed in the browser at upload (or by the
--         migration script), so the photo audit needs no server-side decoding.
--   crc32 / etag computed once on write, so serving never hashes bytes.
CREATE TABLE IF NOT EXISTS photos (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'full',
    mime TEXT NOT NULL DEFAULT 'image/jpeg',
    bytes BLOB NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    etag TEXT NOT NULL DEFAULT '',
    crc32 INTEGER NOT NULL DEFAULT 0,
    phash TEXT DEFAULT '',
    width INTEGER DEFAULT 0,
    height INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Records one-time migrations, schedules and small state (eBay token, budget).
CREATE TABLE IF NOT EXISTS app_meta (
    key TEXT PRIMARY KEY,
    value TEXT DEFAULT '',
    applied_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- The serialized /api/portfolio payload, keyed by collection_rev. One row read
-- serves the whole collection while nothing has changed, instead of re-running
-- the per-card history queries (D1 free plan: 5M rows read/day).
CREATE TABLE IF NOT EXISTS payload_cache (
    key TEXT PRIMARY KEY,
    rev TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT OR IGNORE INTO app_meta (key, value) VALUES ('collection_rev', '0');

-- One-time Postgres boot migrations that already ran against the live data.
-- Recorded here so nothing ever tries to re-run them (the Worker does not
-- carry their code: they needed sharp, and the data they fixed is fixed).
INSERT OR IGNORE INTO app_meta (key, value) VALUES
    ('requeue_unverified_prices_v1', 'pg'),
    ('clear_unconfirmed_prices_v1', 'pg'),
    ('queue_unpriced_for_estimates_v1', 'pg'),
    ('flag_spread_photos_v1', 'pg'),
    ('withdraw_unreachable_prices_v1', 'pg'),
    ('drop_unconfirmed_artwork_v1', 'pg'),
    ('straighten_stored_photos_v1', 'pg');

-- collection_rev: bump on any change to the payload's source tables.
CREATE TRIGGER IF NOT EXISTS trg_portfolio_cards_rev_i AFTER INSERT ON portfolio_cards
BEGIN UPDATE app_meta SET value = CAST(CAST(COALESCE(NULLIF(value, ''), '0') AS INTEGER) + 1 AS TEXT), applied_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE key = 'collection_rev'; END;
CREATE TRIGGER IF NOT EXISTS trg_portfolio_cards_rev_u AFTER UPDATE ON portfolio_cards
BEGIN UPDATE app_meta SET value = CAST(CAST(COALESCE(NULLIF(value, ''), '0') AS INTEGER) + 1 AS TEXT), applied_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE key = 'collection_rev'; END;
CREATE TRIGGER IF NOT EXISTS trg_portfolio_cards_rev_d AFTER DELETE ON portfolio_cards
BEGIN UPDATE app_meta SET value = CAST(CAST(COALESCE(NULLIF(value, ''), '0') AS INTEGER) + 1 AS TEXT), applied_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE key = 'collection_rev'; END;
CREATE TRIGGER IF NOT EXISTS trg_card_copies_rev_i AFTER INSERT ON card_copies
BEGIN UPDATE app_meta SET value = CAST(CAST(COALESCE(NULLIF(value, ''), '0') AS INTEGER) + 1 AS TEXT), applied_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE key = 'collection_rev'; END;
CREATE TRIGGER IF NOT EXISTS trg_card_copies_rev_u AFTER UPDATE ON card_copies
BEGIN UPDATE app_meta SET value = CAST(CAST(COALESCE(NULLIF(value, ''), '0') AS INTEGER) + 1 AS TEXT), applied_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE key = 'collection_rev'; END;
CREATE TRIGGER IF NOT EXISTS trg_card_copies_rev_d AFTER DELETE ON card_copies
BEGIN UPDATE app_meta SET value = CAST(CAST(COALESCE(NULLIF(value, ''), '0') AS INTEGER) + 1 AS TEXT), applied_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE key = 'collection_rev'; END;
CREATE TRIGGER IF NOT EXISTS trg_price_history_rev_i AFTER INSERT ON price_history
BEGIN UPDATE app_meta SET value = CAST(CAST(COALESCE(NULLIF(value, ''), '0') AS INTEGER) + 1 AS TEXT), applied_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE key = 'collection_rev'; END;
CREATE TRIGGER IF NOT EXISTS trg_price_history_rev_u AFTER UPDATE ON price_history
BEGIN UPDATE app_meta SET value = CAST(CAST(COALESCE(NULLIF(value, ''), '0') AS INTEGER) + 1 AS TEXT), applied_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE key = 'collection_rev'; END;
CREATE TRIGGER IF NOT EXISTS trg_price_history_rev_d AFTER DELETE ON price_history
BEGIN UPDATE app_meta SET value = CAST(CAST(COALESCE(NULLIF(value, ''), '0') AS INTEGER) + 1 AS TEXT), applied_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE key = 'collection_rev'; END;

-- Photos are garbage-collected when the last row referencing them goes. One
-- photo can be referenced by a card (image_data, thumb_data) and by copies at
-- the same time — a scan stores its photo on the card and on the first copy,
-- and merging duplicates moves references between rows — so a delete only
-- removes bytes nothing else points at.
CREATE TRIGGER IF NOT EXISTS trg_card_photos_gc AFTER DELETE ON portfolio_cards
BEGIN
    DELETE FROM photos
     WHERE id IN (
            CASE WHEN OLD.image_data LIKE 'photo:%' THEN CAST(substr(OLD.image_data, 7) AS INTEGER) END,
            CASE WHEN OLD.thumb_data LIKE 'photo:%' THEN CAST(substr(OLD.thumb_data, 7) AS INTEGER) END)
       AND NOT EXISTS (SELECT 1 FROM portfolio_cards p
                        WHERE p.image_data = 'photo:' || photos.id OR p.thumb_data = 'photo:' || photos.id)
       AND NOT EXISTS (SELECT 1 FROM card_copies c WHERE c.image_data = 'photo:' || photos.id);
END;
CREATE TRIGGER IF NOT EXISTS trg_copy_photos_gc AFTER DELETE ON card_copies
WHEN OLD.image_data LIKE 'photo:%'
BEGIN
    DELETE FROM photos
     WHERE id = CAST(substr(OLD.image_data, 7) AS INTEGER)
       AND NOT EXISTS (SELECT 1 FROM portfolio_cards p
                        WHERE p.image_data = 'photo:' || photos.id OR p.thumb_data = 'photo:' || photos.id)
       AND NOT EXISTS (SELECT 1 FROM card_copies c WHERE c.image_data = 'photo:' || photos.id);
END;

INSERT OR IGNORE INTO users (id, username, password_hash) VALUES (1, 'jack', '');
