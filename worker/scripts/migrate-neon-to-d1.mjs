#!/usr/bin/env node
/**
 * One-time move of the collection from Neon Postgres to Cloudflare D1.
 *
 * NOT run automatically. Three steps, each safe to repeat:
 *
 *   1. backup   Read every table from Neon into one local JSON file. This is
 *               also the private backup of the old database. Needs the Neon
 *               connection string in DATABASE_URL (never printed or logged).
 *
 *                 DATABASE_URL=... node scripts/migrate-neon-to-d1.mjs backup
 *
 *   2. convert  Turn that JSON into SQL files for D1: base64 photos are
 *               decoded to BLOBs (identical photos stored once), timestamps
 *               normalised to ISO-8601 UTC, booleans to 0/1, JSONB to text.
 *               Then replays schema + output into an in-memory SQLite and
 *               checks the row counts before you touch D1.
 *
 *                 node scripts/migrate-neon-to-d1.mjs convert
 *
 *   3. apply    Load the files into the real database, in order (the script
 *               prints the exact commands; it does not run them):
 *
 *                 npx wrangler d1 migrations apply jackspokemon --remote
 *                 for f in migration-out/sql/*.sql; do
 *                   npx wrangler d1 execute jackspokemon --remote --yes --file "$f"
 *                 done
 *
 * Options: --in / --out paths (defaults under worker/migration-out/, which is
 * gitignored). Everything stays on the machine running the script.
 *
 * D1 limits respected: each SQL statement stays under 100 KB (photos larger
 * than that are written in chunks: INSERT the first slice, then append), rows
 * stay under 2 MB, and files are split at ~4 MB.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.resolve(HERE, '..');
const OUT_DIR = path.join(WORKER, 'migration-out');
const MIGRATIONS = path.join(WORKER, 'migrations');

const MAX_STATEMENT = 95_000;           // D1: 100 KB per statement
const PHOTO_CHUNK = 40_000;             // bytes per hex slice (→ 80 KB of SQL)
const MAX_ROW_PHOTO = 1_900_000;        // D1: 2 MB per row
const FILE_TARGET = 4_000_000;
const DAILY_WRITES = 90_000;            // D1 free: 100k rows written/day (margin kept)
// Rows written per inserted row: the row + each index (D1 counts index writes).
const WRITE_COST = { users: 2, portfolio_cards: 3, price_history: 2, card_copies: 2, app_meta: 2, photos: 1 };
const TABLES = ['users', 'portfolio_cards', 'price_history', 'card_copies', 'app_meta'];
const TIMESTAMP_COLS = new Set(['created_at', 'added_at', 'last_price_check', 'recorded_at', 'acquired_at', 'source_extracted_at', 'applied_at']);
// app_meta rows that are runtime state, not data worth carrying over.
const SKIP_META = /^(collection_rev$|ebay|.*token)/i;

function arg(name, fallback) {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : fallback;
}

// ── 1. backup ──────────────────────────────────────────────────────────────
async function backup() {
    const url = process.env.DATABASE_URL;
    if (!url) {
        console.error('Set DATABASE_URL to the Neon connection string (it is never printed).');
        process.exit(2);
    }
    // TIMESTAMP columns have no zone; the old server wrote them in UTC.
    process.env.TZ = 'UTC';
    let pg;
    try { pg = (await import('pg')).default; } catch {
        console.error('Install the Postgres driver first: npm install --no-save pg');
        process.exit(2);
    }
    const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
    await client.connect();
    const out = { format: 'jackspokemon/neon-backup-v1', taken_at: new Date().toISOString(), tables: {} };
    try {
        for (const t of TABLES) {
            const exists = await client.query('SELECT to_regclass($1) AS r', [`public.${t}`]);
            if (!exists.rows[0].r) { out.tables[t] = []; continue; }
            const { rows } = await client.query(`SELECT * FROM ${t} ORDER BY 1`);
            out.tables[t] = rows.map(r => {
                const o = {};
                for (const [k, v] of Object.entries(r)) o[k] = v instanceof Date ? v.toISOString() : v;
                return o;
            });
            console.log(`  ${t}: ${rows.length} rows`);
        }
    } finally {
        await client.end();
    }
    const file = arg('out', path.join(OUT_DIR, 'neon-backup.json'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(out), { mode: 0o600 });
    console.log(`Backup written to ${path.relative(process.cwd(), file)} (${(fs.statSync(file).size / 1e6).toFixed(1)} MB). Keep it private: it holds every photo and the login hash.`);
}

// ── 2. convert ─────────────────────────────────────────────────────────────
const sqlString = v => `'${String(v).replace(/'/g, "''")}'`;

function sqlValue(col, v) {
    if (v === null || v === undefined) return 'NULL';
    if (typeof v === 'boolean') return v ? '1' : '0';
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
    if (typeof v === 'object') return sqlString(JSON.stringify(v));       // JSONB
    if (TIMESTAMP_COLS.has(col)) return sqlString(toIso(v));
    return sqlString(v);
}

function toIso(v) {
    if (!v) return v;
    const s = String(v);
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(s)) return new Date(s).toISOString();
    // "2026-01-02 03:04:05.678" (no zone) → UTC.
    const d = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
    return Number.isNaN(d.getTime()) ? s : d.toISOString();
}

export function decodePhoto(value) {
    if (typeof value !== 'string' || !value) return null;
    const m = /^data:([\w/+.-]+);base64,(.*)$/s.exec(value);
    const b64 = m ? m[2] : (/^[A-Za-z0-9+/=\s]{200,}$/.test(value) ? value : null);
    if (!b64) return null;
    const bytes = Buffer.from(b64.replace(/\s+/g, ''), 'base64');
    if (bytes.length < 4) return null;
    let mime = 'image/jpeg';
    if (bytes[0] === 0x89 && bytes[1] === 0x50) mime = 'image/png';
    else if (bytes.slice(0, 4).toString() === 'RIFF') mime = 'image/webp';
    else if (!(bytes[0] === 0xff && bytes[1] === 0xd8)) return null;
    return { bytes, mime };
}

function crc32(buf) {
    let c, crc = 0xffffffff;
    for (let n = 0; n < buf.length; n++) {
        c = (crc ^ buf[n]) & 0xff;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crc = (crc >>> 8) ^ c;
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function jpegSize(bytes) {
    // Width/height from the SOF marker, so the photos table is complete.
    let i = 2;
    while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xff) return [0, 0];
        const marker = bytes[i + 1];
        const len = bytes.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            return [bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5)];
        }
        i += 2 + len;
    }
    return [0, 0];
}

class SqlWriter {
    constructor(dir) {
        this.dir = dir;
        this.files = [];
        this.buf = [];
        this.size = 0;
        this.writes = 0;          // estimated D1 rows written, all files
        this.dayWrites = 0;
        this.days = [[]];         // files per day of the D1 write allowance
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });
    }
    add(stmt, writes = 0) {
        if (stmt.length > MAX_STATEMENT) throw new Error(`statement over D1 limit (${stmt.length} bytes)`);
        if (writes && this.dayWrites + writes > DAILY_WRITES && this.dayWrites > 0) {
            this.flush();
            this.days.push([]);
            this.dayWrites = 0;
        }
        this.writes += writes;
        this.dayWrites += writes;
        this.buf.push(stmt);
        this.size += stmt.length + 1;
        if (this.size >= FILE_TARGET) this.flush();
    }
    flush() {
        if (!this.buf.length) return;
        const name = path.join(this.dir, `${String(this.files.length + 1).padStart(4, '0')}.sql`);
        fs.writeFileSync(name, this.buf.join('\n') + '\n', { mode: 0o600 });
        this.files.push(name);
        this.days.at(-1).push(name);
        this.buf = [];
        this.size = 0;
    }
}

export function convert(backupJson, outDir, { log = console.log } = {}) {
    const data = typeof backupJson === 'string' ? JSON.parse(backupJson) : backupJson;
    if (!data?.tables) throw new Error('not a backup made by this script');
    const w = new SqlWriter(outDir);
    const stats = { photos: 0, photoBytes: 0, deduped: 0, dropped: 0, rows: {} };

    // Photos: one row per distinct image, referenced as "photo:<id>".
    const byHash = new Map();
    let nextPhotoId = 1;
    const photoRefFor = (value, kind) => {
        const p = decodePhoto(value);
        if (!p) return value && !String(value).startsWith('data:') ? value : '';
        if (p.bytes.length > MAX_ROW_PHOTO) { stats.dropped++; return ''; }
        const sha = crypto.createHash('sha1').update(p.bytes).digest('hex');
        if (byHash.has(sha)) { stats.deduped++; return byHash.get(sha); }
        const id = nextPhotoId++;
        const ref = `photo:${id}`;
        byHash.set(sha, ref);
        const [width, height] = p.mime === 'image/jpeg' ? jpegSize(p.bytes) : [0, 0];
        const head = p.bytes.subarray(0, PHOTO_CHUNK);
        w.add(`INSERT INTO photos (id, kind, mime, bytes, size, etag, crc32, phash, width, height) VALUES (${id}, ${sqlString(kind)}, ${sqlString(p.mime)}, X'${head.toString('hex')}', ${p.bytes.length}, ${sqlString(`"${sha.slice(0, 20)}"`)}, ${crc32(p.bytes)}, '', ${width}, ${height});`, WRITE_COST.photos);
        for (let off = PHOTO_CHUNK; off < p.bytes.length; off += PHOTO_CHUNK) {
            const slice = p.bytes.subarray(off, off + PHOTO_CHUNK);
            w.add(`UPDATE photos SET bytes = CAST(bytes || X'${slice.toString('hex')}' AS BLOB) WHERE id = ${id};`, 1);
        }
        stats.photos++;
        stats.photoBytes += p.bytes.length;
        return ref;
    };

    // The collection_rev triggers would add a write per imported row (and the
    // free plan allows 100k writes a day), so they are dropped for the import
    // and re-created, exactly as in the schema migration, at the very end.
    const schema = fs.readFileSync(path.join(MIGRATIONS, '0001_init.sql'), 'utf8');
    const revTriggers = [...schema.matchAll(/CREATE TRIGGER IF NOT EXISTS (trg_\w+_rev_[iud])\b[\s\S]*?END;/g)];
    if (revTriggers.length !== 9) throw new Error(`expected 9 collection_rev triggers in the schema, found ${revTriggers.length}`);
    for (const t of revTriggers) w.add(`DROP TRIGGER IF EXISTS ${t[1]};`);
    // The schema migration seeds user 1 and the one-shot keys; the backup wins.
    w.add('DELETE FROM payload_cache;');
    const insertRows = (table, rows, transform = r => r) => {
        stats.rows[table] = 0;
        let batch = [];
        let cols = null;
        let batchSize = 0;
        const emit = () => {
            if (!batch.length) return;
            w.add(`INSERT OR REPLACE INTO ${table} (${cols.join(', ')}) VALUES\n${batch.join(',\n')};`,
                batch.length * (WRITE_COST[table] || 2));
            batch = [];
            batchSize = 0;
        };
        for (const raw of rows) {
            const r = transform({ ...raw });
            if (!r) continue;
            const rowCols = Object.keys(r);
            if (!cols || rowCols.join() !== cols.join()) { emit(); cols = rowCols; }
            const tuple = `(${cols.map(c => sqlValue(c, r[c])).join(', ')})`;
            if (batchSize + tuple.length > MAX_STATEMENT - 2000) emit();
            batch.push(tuple);
            batchSize += tuple.length + 2;
            stats.rows[table]++;
        }
        emit();
    };

    insertRows('users', data.tables.users || []);
    insertRows('portfolio_cards', data.tables.portfolio_cards || [], r => {
        r.image_data = photoRefFor(r.image_data, 'full');
        r.thumb_data = photoRefFor(r.thumb_data, 'thumb');
        return r;
    });
    insertRows('card_copies', data.tables.card_copies || [], r => {
        r.image_data = photoRefFor(r.image_data, 'full');
        return r;
    });
    insertRows('price_history', data.tables.price_history || []);
    insertRows('app_meta', (data.tables.app_meta || []).filter(r => !SKIP_META.test(r.key)));
    w.add(`INSERT OR REPLACE INTO app_meta (key, value) VALUES ('migrated_from_neon', ${sqlString(data.taken_at || '')});`, 2);
    for (const t of revTriggers) w.add(t[0].replace(/\s+/g, ' '));
    w.add(`UPDATE app_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'collection_rev';`, 1);
    w.flush();
    stats.writes = w.writes;
    stats.days = w.days;

    log(`  photos: ${stats.photos} stored (${(stats.photoBytes / 1e6).toFixed(1)} MB), ${stats.deduped} duplicates shared, ${stats.dropped} over 2 MB dropped`);
    for (const [t, n] of Object.entries(stats.rows)) log(`  ${t}: ${n} rows`);
    log(`  ≈${w.writes.toLocaleString('en-US')} D1 rows written in total → ${w.days.length} day(s) of the free allowance`);
    return { files: w.files, stats };
}

/** Replay schema + generated files into in-memory SQLite and compare counts. */
export async function verify(files, stats) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    for (const f of fs.readdirSync(MIGRATIONS).filter(f => f.endsWith('.sql')).sort()) {
        db.exec(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'));
    }
    for (const f of files) db.exec(fs.readFileSync(f, 'utf8'));
    const count = t => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    const problems = [];
    for (const [t, n] of Object.entries(stats.rows)) {
        if (t === 'app_meta') continue;
        if (count(t) < n) problems.push(`${t}: expected ${n}, found ${count(t)}`);
    }
    if (count('photos') !== stats.photos) problems.push(`photos: expected ${stats.photos}, found ${count('photos')}`);
    const bad = db.prepare(`SELECT COUNT(*) AS n FROM photos WHERE typeof(bytes) <> 'blob' OR length(bytes) <> size`).get().n;
    if (bad) problems.push(`${bad} photos did not reassemble to their original size`);
    const dangling = db.prepare(`SELECT COUNT(*) AS n FROM portfolio_cards c WHERE c.image_data LIKE 'photo:%'
        AND NOT EXISTS (SELECT 1 FROM photos p WHERE 'photo:' || p.id = c.image_data)`).get().n;
    if (dangling) problems.push(`${dangling} cards point at a missing photo`);
    const triggers = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_%_rev_%'`).get().n;
    if (triggers !== 9) problems.push(`collection_rev triggers not restored (${triggers}/9)`);
    db.close();
    return problems;
}

async function main() {
    const cmd = process.argv[2];
    if (cmd === 'backup') return backup();
    if (cmd === 'convert') {
        const input = arg('in', path.join(OUT_DIR, 'neon-backup.json'));
        const outDir = arg('out', path.join(OUT_DIR, 'sql'));
        console.log(`Converting ${path.relative(process.cwd(), input)}`);
        const { files, stats } = convert(fs.readFileSync(input, 'utf8'), outDir);
        const problems = await verify(files, stats);
        if (problems.length) {
            console.error('Verification FAILED:\n  ' + problems.join('\n  '));
            process.exit(1);
        }
        console.log(`Verified in a local SQLite copy. ${files.length} file(s) in ${path.relative(process.cwd(), outDir)}.`);
        console.log('\nTo load into D1 (after `npx wrangler d1 migrations apply jackspokemon --remote`):');
        stats.days.forEach((dayFiles, i) => {
            if (stats.days.length > 1) console.log(`  # Day ${i + 1}${i ? ' (at least 24 h after the previous day — D1 free write allowance)' : ''}`);
            for (const f of dayFiles) console.log(`  npx wrangler d1 execute jackspokemon --remote --yes --file ${path.relative(process.cwd(), f)}`);
        });
        return;
    }
    console.log('Usage: node scripts/migrate-neon-to-d1.mjs backup | convert   (see the header of this file)');
    process.exit(cmd ? 2 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(err => {
        // Never echo connection details: print only the message class.
        console.error('Migration failed:', String(err?.message || err).replace(/postgres(ql)?:\/\/\S+/gi, '[connection string]'));
        process.exit(1);
    });
}
