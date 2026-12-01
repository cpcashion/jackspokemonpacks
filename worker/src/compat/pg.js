/**
 * A `pg.Pool`-shaped facade over Cloudflare D1.
 *
 * server.js talks to Postgres through `pool.query(text, params)` in a couple of
 * hundred places. Rather than rewrite each call, the Worker keeps that call
 * shape and translates the small dialect the app actually uses into SQLite:
 *
 *   $1, $2 ...                 → ?1, ?2 ... (D1 numbered parameters)
 *   x = ANY($1::int[])         → x IN (SELECT value FROM json_each(?1)),
 *                                with the array parameter sent as JSON
 *   ::int ::jsonb ::text ...   → dropped (SQLite is dynamically typed)
 *   NOW() / CURRENT_TIMESTAMP  → ISO-8601 UTC text, the format every
 *                                timestamp column holds
 *   NOW() - INTERVAL '7 days'  → strftime(..., 'now', '-7 days')
 *   ILIKE                      → LIKE (case-insensitive for ASCII in SQLite)
 *
 * Anything outside that (LATERAL joins, DISTINCT ON, json_agg) was rewritten by
 * hand in app.js; translateSql throws on those so a missed one fails loudly in
 * tests rather than silently on D1.
 *
 * Results come back pg-shaped: { rows, rowCount }. Columns the Postgres
 * schema typed as JSONB are parsed, and the computed boolean aliases the app
 * selects (has_photo …) are turned back into booleans, which is what the pg
 * driver produced and what the front end expects.
 */
import { currentContext } from './context.js';

export const ISO_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

/** Columns stored as JSON text that the pg driver returned as objects. */
const JSON_COLUMNS = new Set(['price_sources', 'ids']);

/** Computed `(expr) AS name` booleans that pg returned as true/false. */
const BOOLEAN_COLUMNS = new Set(['has_photo', 'has_local_image', 'printing_confirmed', 'card_photo', 'was_flagged_bool']);

const UNSUPPORTED = [
    /\bLATERAL\b/i,
    /\bDISTINCT\s+ON\b/i,
    /\bjson_agg\s*\(/i,
    /\bARRAY_AGG\s*\(/i,
    /\bdate_trunc\s*\(/i,
    /\bcurrent_database\s*\(/i,
    /\binet_server_addr\s*\(/i,
];

const cache = new Map();

/**
 * @returns {{ sql: string, arrayParams: Set<number> }}
 */
export function translateSql(text) {
    const hit = cache.get(text);
    if (hit) return hit;

    for (const pattern of UNSUPPORTED) {
        if (pattern.test(text)) throw new Error(`SQL not supported on D1 (rewrite by hand): ${pattern}`);
    }

    const arrayParams = new Set();
    let sql = String(text);

    // = ANY($n) / = ANY($n::int[]) → IN (SELECT value FROM json_each(?n))
    sql = sql.replace(/=\s*ANY\s*\(\s*\$(\d+)(?:::[a-z]+\[\])?\s*\)/gi, (_, n) => {
        arrayParams.add(Number(n));
        return `IN (SELECT value FROM json_each(?${n}))`;
    });
    sql = sql.replace(/<>\s*ALL\s*\(\s*\$(\d+)(?:::[a-z]+\[\])?\s*\)/gi, (_, n) => {
        arrayParams.add(Number(n));
        return `NOT IN (SELECT value FROM json_each(?${n}))`;
    });

    // NOW() - INTERVAL 'n unit'
    sql = sql.replace(/NOW\(\)\s*-\s*INTERVAL\s*'(\d+)\s*(second|minute|hour|day|month|year)s?'/gi,
        (_, n, unit) => `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${n} ${unit.toLowerCase()}s')`);
    sql = sql.replace(/NOW\(\)\s*\+\s*INTERVAL\s*'(\d+)\s*(second|minute|hour|day|month|year)s?'/gi,
        (_, n, unit) => `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+${n} ${unit.toLowerCase()}s')`);
    sql = sql.replace(/\bNOW\(\)/gi, ISO_NOW);
    sql = sql.replace(/\bCURRENT_TIMESTAMP\b/g, ISO_NOW);

    // Casts. '{}'::jsonb → '{}'; $1::jsonb → ?1; COUNT(*)::int → COUNT(*).
    sql = sql.replace(/::(?:int|integer|bigint|numeric|float|real|double precision|text|varchar|jsonb|json|boolean|timestamp)(?:\[\])?(?![a-z_])/gi, '');

    sql = sql.replace(/\bILIKE\b/gi, 'LIKE');

    // $n → ?n (after the ANY rewrite consumed its own placeholders).
    sql = sql.replace(/\$(\d+)/g, '?$1');

    const out = { sql, arrayParams };
    if (cache.size < 500) cache.set(text, out);
    return out;
}

function encodeParam(value, index, arrayParams) {
    if (arrayParams.has(index + 1)) return JSON.stringify(Array.isArray(value) ? value : [value]);
    if (value === undefined) return null;
    if (value === null) return null;
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'bigint') return Number(value);
    if (value instanceof Uint8Array || value instanceof ArrayBuffer) return value;
    if (typeof value === 'object') return JSON.stringify(value);
    return value;
}

export function decodeRow(row) {
    for (const key of Object.keys(row)) {
        const value = row[key];
        if (JSON_COLUMNS.has(key) && typeof value === 'string') {
            try { row[key] = JSON.parse(value); } catch { /* leave as text */ }
        } else if (BOOLEAN_COLUMNS.has(key) && (value === 0 || value === 1)) {
            row[key] = value === 1;
        } else if (Array.isArray(value) && key === 'bytes') {
            row[key] = Uint8Array.from(value);
        }
    }
    return row;
}

function database(explicit) {
    const db = explicit || currentContext()?.env?.DB;
    if (!db) throw new Error('D1 binding "DB" is not available in this request');
    return db;
}

/** Build a D1 prepared statement from pg-style text + params. */
export function prepare(text, params = [], db) {
    const { sql, arrayParams } = translateSql(text);
    const stmt = database(db).prepare(sql);
    const bound = (params || []).map((v, i) => encodeParam(v, i, arrayParams));
    return bound.length ? stmt.bind(...bound) : stmt;
}

function toResult(res) {
    const rows = (res?.results || []).map(decodeRow);
    const changes = res?.meta?.changes;
    return {
        rows,
        rowCount: rows.length || (Number.isFinite(changes) ? changes : 0),
        lastRowId: res?.meta?.last_row_id,
    };
}

const NOOP_TX = /^\s*(BEGIN|COMMIT|ROLLBACK)\b/i;

export const pool = {
    async query(text, params = []) {
        if (typeof text === 'object' && text?.text) { params = text.values || []; text = text.text; }
        if (NOOP_TX.test(text)) return { rows: [], rowCount: 0 };
        const res = await prepare(text, params).all();
        return toResult(res);
    },

    /**
     * Atomic multi-statement write. D1 has no interactive transactions; a
     * batch is its transaction — all statements commit or none do.
     * @param {{text: string, params?: any[]}[]} statements
     */
    async batch(statements) {
        if (!statements.length) return [];
        const db = database();
        const results = await db.batch(statements.map(s => prepare(s.text, s.params || [], db)));
        return results.map(toResult);
    },

    /**
     * pg's pool.connect() for the two places that used a client. D1 cannot
     * hold a transaction open across awaits, so BEGIN/COMMIT/ROLLBACK are
     * no-ops and each statement commits on its own. The callers that need
     * atomicity were rewritten to use pool.batch().
     */
    async connect() {
        return { query: (text, params) => pool.query(text, params), release() {} };
    },

    async end() {},
};

export default pool;
