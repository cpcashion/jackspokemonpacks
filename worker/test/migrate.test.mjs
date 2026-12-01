/**
 * The one-time Neon → D1 conversion, on a synthetic backup shaped like the
 * Postgres rows (base64 data URLs, zone-less timestamps, JSONB objects).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { convert, verify, decodePhoto } from '../scripts/migrate-neon-to-d1.mjs';
import { startWorker, splitSql } from './helpers.mjs';

function fakeJpeg(size) {
    const b = crypto.randomBytes(size);
    b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; b[3] = 0xe0;
    return b;
}

const big = fakeJpeg(150_000);    // forces the chunked INSERT + appends
const small = fakeJpeg(9_000);
const url = b => `data:image/jpeg;base64,${b.toString('base64')}`;

const backup = {
    format: 'jackspokemon/neon-backup-v1',
    taken_at: '2026-12-01T12:00:00.000Z',
    tables: {
        users: [{ id: 1, username: 'jack', password_hash: 'x', created_at: '2025-05-01 10:00:00' }],
        portfolio_cards: [
            { id: 7, user_id: 1, card_name: "Farfetch'd", card_set: 'Base', card_number: '27/102', image_data: url(big), thumb_data: url(small),
              price_sources: { tcgplayer: { price: 3.5 } }, needs_review: 0, current_price: 3.5, added_at: '2025-05-02T01:02:03.000Z', last_price_check: '2026-11-29 06:00:00.5' },
            { id: 9, user_id: 1, card_name: 'Pikachu', image_data: '', thumb_data: '', price_sources: {}, added_at: '2025-06-01 00:00:00' },
        ],
        card_copies: [
            { id: 1, card_id: 7, condition: 'Near Mint', image_data: url(big), created_at: '2025-05-02 01:02:03' },
            { id: 2, card_id: 7, condition: 'Played', image_data: url(small), created_at: '2025-05-03 01:02:03' },
        ],
        price_history: Array.from({ length: 900 }, (_, i) => ({ id: i + 1, card_id: 7, price: 3 + i / 1000, source: 'market', recorded_at: `2025-0${1 + (i % 9)}-15 12:00:00`, source_url: '' })),
        app_meta: [
            { key: 'collection_rev', value: '55' },
            { key: 'ebay_token', value: 'should-not-carry' },
            { key: 'last_full_refresh', value: '1764400000000' },
        ],
    },
};

test('decodePhoto accepts data URLs and bare base64, rejects junk', () => {
    assert.equal(decodePhoto(url(small)).bytes.length, small.length);
    assert.equal(decodePhoto(small.toString('base64')).mime, 'image/jpeg');
    assert.equal(decodePhoto('/api/portfolio/3/photo.jpg'), null);
    assert.equal(decodePhoto(''), null);
});

test('convert: photos become deduplicated BLOBs under the statement limit, rows survive', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-mig-'));
    const { files, stats } = convert(backup, dir, { log: () => {} });
    assert.equal(stats.photos, 2, 'big + small, each stored once');
    assert.equal(stats.deduped, 2, 'copies reuse the card photos');
    assert.equal(stats.rows.price_history, 900);
    assert.equal(stats.rows.app_meta, 1, 'runtime keys (rev, eBay token) left behind');
    for (const f of files) for (const line of fs.readFileSync(f, 'utf8').split(';\n')) assert.ok(line.length < 100_000);
    assert.deepEqual(await verify(files, stats), []);
    assert.equal(stats.days.length, 1);
    assert.ok(stats.writes > 1800 && stats.writes < 3000, `write estimate ${stats.writes}`);

    // Load into the real Worker's D1 and serve the photo back byte-for-byte.
    const w = await startWorker();
    try {
        for (const f of files) for (const stmt of splitSql(fs.readFileSync(f, 'utf8'))) await w.db.prepare(stmt).run();
        const card = await w.db.prepare('SELECT image_data, thumb_data, added_at, last_price_check, price_sources FROM portfolio_cards WHERE id = 7').first();
        assert.equal(card.image_data, 'photo:1');
        assert.equal(card.added_at, '2025-05-02T01:02:03.000Z');
        assert.equal(card.last_price_check, '2026-11-29T06:00:00.500Z');
        assert.deepEqual(JSON.parse(card.price_sources), { tcgplayer: { price: 3.5 } });
        const copy = await w.db.prepare('SELECT image_data FROM card_copies WHERE id = 1').first();
        assert.equal(copy.image_data, 'photo:1');
        const triggers = await w.db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger'`).first();
        assert.equal(triggers.n, 11, 'rev + photo GC triggers all present after the import');
        const rev = Number((await w.db.prepare(`SELECT value FROM app_meta WHERE key = 'collection_rev'`).first()).value);
        await w.db.prepare(`UPDATE card_copies SET notes = 'x' WHERE id = 2`).run();
        const rev2 = Number((await w.db.prepare(`SELECT value FROM app_meta WHERE key = 'collection_rev'`).first()).value);
        assert.equal(rev2, rev + 1, 'restored triggers fire');
        const res = await w.fetch('/api/portfolio/7/photo.jpg');
        assert.equal(res.status, 200);
        const bytes = Buffer.from(await res.arrayBuffer());
        assert.ok(bytes.equals(big), 'reassembled photo identical to the original');
        const portfolio = await (await w.fetch('/api/portfolio')).json();
        const farfetchd = portfolio.cards.find(c => c.id === 7);
        assert.equal(farfetchd.card_name, "Farfetch'd");
        assert.equal(farfetchd.quantity, 2);
    } finally {
        await w.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('convert: a history too big for one day of D1 writes is split into days', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-mig-'));
    const huge = { ...backup, tables: { ...backup.tables,
        price_history: Array.from({ length: 100_000 }, (_, i) => ({ id: i + 1, card_id: 7, price: 3, source: 'market', recorded_at: '2025-01-01 00:00:00', source_url: '' })) } };
    try {
        const { files, stats } = convert(huge, dir, { log: () => {} });
        assert.equal(stats.days.length, 3, `~200k writes → 3 days, got ${stats.days.length}`);
        assert.deepEqual(stats.days.flat(), files);
        assert.deepEqual(await verify(files, stats), []);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
