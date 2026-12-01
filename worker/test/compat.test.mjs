/**
 * Unit tests for the platform shims, plus a check that every SQL statement in
 * the ported app is valid SQLite against the real schema once translated.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import { translateSql } from '../src/compat/pg.js';
import { encodeEventsHeader } from '../src/compat/events.js';
import { createApp } from '../src/compat/express.js';
import { boxToRegion, uprightRotation } from '../src/lib/card-crop.js';
import { crc32 } from '../src/lib/zip.js';
import { ROOT, splitSql } from './helpers.mjs';

test('translateSql: placeholders, ANY, casts, NOW, INTERVAL, ILIKE', () => {
    const { sql, arrayParams } = translateSql(
        "SELECT COUNT(*)::int AS n FROM t WHERE id = ANY($1::int[]) AND name ILIKE $2 AND at <= NOW() - INTERVAL '7 days' AND x = '{}'::jsonb AND y = $3::jsonb");
    assert.equal(sql,
        "SELECT COUNT(*) AS n FROM t WHERE id IN (SELECT value FROM json_each(?1)) AND name LIKE ?2 AND at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days') AND x = '{}' AND y = ?3");
    assert.deepEqual([...arrayParams], [1]);
    assert.match(translateSql('UPDATE t SET a = NOW()').sql, /strftime\('%Y-%m-%dT%H:%M:%fZ', 'now'\)/);
});

test('translateSql refuses Postgres-only constructs instead of passing them through', () => {
    assert.throws(() => translateSql('SELECT * FROM a LEFT JOIN LATERAL (SELECT 1) b ON true'), /rewrite by hand/);
    assert.throws(() => translateSql('SELECT DISTINCT ON (x) x FROM a'), /rewrite by hand/);
    assert.throws(() => translateSql('SELECT json_agg(a) FROM a'), /rewrite by hand/);
});

/** Every pool.query / batch statement in app.js, translated, prepared against the schema. */
test('every SQL statement in app.js prepares on SQLite after translation', () => {
    const db = new DatabaseSync(':memory:');
    for (const stmt of splitSql(readFileSync(join(ROOT, 'migrations/0001_init.sql'), 'utf8'))) db.exec(stmt);

    const src = ['src/app.js', 'src/photos.js'].map(f => readFileSync(join(ROOT, f), 'utf8')).join('\n');
    const known = {
        historySql: '',
        QUEUE_WHERE: "WHERE user_id = $1 AND COALESCE(is_source_photo, 0) = 0 AND (image_url IS NULL OR image_url = '' OR COALESCE(artwork_match, '') <> $2)",
        REFRESH_SELECT: 'SELECT id FROM portfolio_cards WHERE COALESCE(is_source_photo, 0) = 0',
        photoCols: '',
        "withPhotos ? ', cc.image_data' : ''": '',
    };
    const literal = /(?:pool\.query|client\.query|text:)\s*\(?\s*(`(?:[^`\\]|\\.)*`|'(?:[^'\\]|\\.)*')/g;
    let checked = 0;
    const failures = [];
    for (const m of src.matchAll(literal)) {
        let text = m[1].slice(1, -1).replace(/\\'/g, "'");
        if (/\$\{(?!historySql|QUEUE_WHERE|REFRESH_SELECT|photoCols|withPhotos)/.test(text)) continue; // dynamic column lists
        text = text.replace(/\$\{([^}]+)\}/g, (_, expr) => known[expr.trim()] ?? '');
        if (!/\b(SELECT|INSERT|UPDATE|DELETE)\b/i.test(text)) continue;
        if (/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(text)) continue;
        try {
            db.prepare(translateSql(text).sql);
            checked++;
        } catch (err) {
            failures.push(`${err.message}\n   in: ${text.trim().slice(0, 160)}`);
        }
    }
    assert.deepEqual(failures, []);
    assert.ok(checked >= 70, `only ${checked} statements found`);
});

test('events header keeps mutation notices and fits the budget', () => {
    const events = Array.from({ length: 400 }, (_, i) => ({ type: 'refresh_progress', done: i, total: 400, card_name: 'x'.repeat(40) }));
    events.push({ type: 'portfolio_updated' });
    const encoded = encodeEventsHeader(events);
    assert.ok(encoded.length <= 6000);
    const list = JSON.parse(Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
    assert.equal(list.at(-1).type, 'portfolio_updated');
    assert.equal(list.at(-2).done, 399, 'newest progress kept');
});

test('router matches in registration order with params, like Express', async () => {
    const app = createApp();
    const hits = [];
    app.get('/api/portfolio/duplicates', (req, res) => { hits.push('dupes'); res.json({ ok: 1 }); });
    app.get('/api/portfolio/:id/thumb.jpg', (req, res) => { hits.push(`thumb:${req.params.id}`); res.json({}); });
    app.delete('/api/portfolio/copies/:copyId', (req, res) => { hits.push(`copy:${req.params.copyId}`); res.json({}); });
    app.delete('/api/portfolio/:id', (req, res) => { hits.push(`card:${req.params.id}`); res.json({}); });
    app.get('*', (req, res) => { hits.push('index'); res.send('<html>'); });
    const call = (method, path) => app.handle(new Request(`http://x${path}`, { method }));
    await call('GET', '/api/portfolio/duplicates');
    await call('GET', '/api/portfolio/12/thumb.jpg');
    await call('DELETE', '/api/portfolio/copies/7');
    await call('DELETE', '/api/portfolio/9');
    await call('GET', '/anything/else');
    assert.deepEqual(hits, ['dupes', 'thumb:12', 'copy:7', 'card:9', 'index']);
    assert.equal(await call('POST', '/api/nothing'), null);
});

test('middleware that calls next() without returning it is awaited', async () => {
    const app = createApp();
    const auth = (req, res, next) => { req.user = { id: 1 }; next(); };
    app.get('/x', auth, async (req, res) => { await new Promise(r => setTimeout(r, 5)); res.json({ user: req.user.id }); });
    const res = await app.handle(new Request('http://x/x'));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { user: 1 });
});

test('browser crop geometry is identical to lib/card-crop.js', () => {
    const code = readFileSync(join(ROOT, 'public/worker-tools.js'), 'utf8');
    const sandbox = { window: {}, document: {}, URL, Blob, TextEncoder, TextDecoder, atob, setTimeout, console };
    vm.runInNewContext(code, sandbox);
    const WT = sandbox.window.WorkerTools;
    const boxes = [
        [100, 100, 900, 700], [0, 0, 1000, 1000], [-10, 5, 1010, 990], [500, 500, 520, 520],
        [200, 50, 400, 250], [10, 600, 990, 999], [300, 300, 300, 400], 'bad', [1, 2, 3],
    ];
    for (const box of boxes) {
        for (const [w, h] of [[4032, 3024], [1280, 960], [700, 980]]) {
            for (const margin of [0.04, 0.06]) {
                assert.deepEqual(JSON.parse(JSON.stringify(WT.boxToRegion(box, w, h, margin))), boxToRegion(box, w, h, margin));
            }
        }
    }
    for (const r of [undefined, 0, 90, 180, 270, -90, 45, 400, 'x']) {
        for (const size of [{ width: 100, height: 140 }, { width: 140, height: 100 }]) {
            assert.deepEqual(JSON.parse(JSON.stringify(WT.uprightRotation(r, size))), uprightRotation(r, size));
        }
    }
});

test('browser zip builder writes a valid archive', async () => {
    const code = readFileSync(join(ROOT, 'public/worker-tools.js'), 'utf8');
    const sandbox = { window: {}, document: {}, URL, Blob, TextEncoder, TextDecoder, atob, setTimeout, console };
    vm.runInNewContext(code, sandbox);
    const WT = sandbox.window.WorkerTools;
    const a = new TextEncoder().encode('hello');
    assert.equal(WT.crc32(a), crc32(Buffer.from(a)));
    const blob = WT.buildZip([
        { name: 'cards/1-charizard.jpg', data: a, mtime: '2026-01-02T03:04:05Z' },
        { name: 'copies/1-charizard-copy-2.jpg', data: new Uint8Array([1, 2, 3]) },
    ]);
    const buf = Buffer.from(await blob.arrayBuffer());
    assert.equal(buf.readUInt32LE(0), 0x04034b50);
    const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    assert.equal(buf.readUInt16LE(eocd + 10), 2);
    const { execFileSync } = await import('node:child_process');
    const { writeFileSync, mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const file = join(mkdtempSync(join(tmpdir(), 'zip-')), 't.zip');
    writeFileSync(file, buf);
    try {
        const out = execFileSync('unzip', ['-t', file]).toString();
        assert.match(out, /No errors detected/);
    } catch (err) {
        if (err.code !== 'ENOENT') throw err;   // unzip not installed: structure checks above suffice
    }
});
