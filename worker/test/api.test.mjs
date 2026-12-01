/**
 * Route tests: the collection API the front end uses, against a real D1
 * (Miniflare/workerd) with every outside service mocked.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startWorker, decodeEvents, TINY_JPEG } from './helpers.mjs';
import { makeOutbound } from './mocks.mjs';

let w;
const iso = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString();

async function json(path, init) {
    const res = await w.fetch(path, init);
    const body = await res.json();
    return { res, body };
}
const post = (path, body, method = 'POST') => json(path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
});

async function seed() {
    const db = w.db;
    const photo = await db.prepare(`INSERT INTO photos (kind, mime, bytes, size, etag) VALUES ('full', 'image/jpeg', ?1, ?2, '"abc123"') RETURNING id`)
        .bind(TINY_JPEG, TINY_JPEG.length).first();
    const ref = `photo:${photo.id}`;
    const card = await db.prepare(`INSERT INTO portfolio_cards
        (user_id, card_name, card_set, card_number, rarity, condition, variant_key, current_price, price_source, price_tier, image_data, language, added_at, needs_review)
        VALUES (1, 'Charizard', 'Base', '4/102', 'Rare Holo', 'Near Mint', 'charizard|base|4', 350.5, 'tcgplayer', 'confirmed', ?1, 'English', ?2, 0) RETURNING id`)
        .bind(ref, iso(40)).first();
    await db.prepare(`INSERT INTO card_copies (card_id, condition, image_data, created_at) VALUES (?1, 'Near Mint', ?2, ?3)`).bind(card.id, ref, iso(40)).run();
    await db.prepare(`INSERT INTO card_copies (card_id, condition, created_at) VALUES (?1, 'Lightly Played', ?2)`).bind(card.id, iso(10)).run();
    for (const [d, p] of [[40, 300], [31, 310], [8, 320], [2, 340], [2.1, 338], [0.01, 350.5]]) {
        await db.prepare(`INSERT INTO price_history (card_id, price, source, recorded_at) VALUES (?1, ?2, 'tcgplayer', ?3)`).bind(card.id, p, iso(d)).run();
    }
    const pika = await db.prepare(`INSERT INTO portfolio_cards (user_id, card_name, card_set, card_number, variant_key, condition, added_at)
        VALUES (1, 'Pikachu', 'Base', '58/102', 'pikachu|base|58', 'Near Mint', ?1) RETURNING id`).bind(iso(5)).first();
    await db.prepare(`INSERT INTO card_copies (card_id, condition) VALUES (?1, 'Near Mint')`).bind(pika.id).run();
    return { cardId: card.id, pikaId: pika.id, photoId: photo.id };
}

let ids;
before(async () => {
    w = await startWorker({ outbound: makeOutbound() });
    ids = await seed();
});
after(async () => { await w?.dispose(); });

test('app shell is served with build-stamped asset URLs, service worker stamped', async () => {
    const res = await w.fetch('/');
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /<meta name="app-build" content="[0-9a-f]{8}"/);
    assert.match(html, /src="\/script\.js\?v=[0-9a-f]{8}"/);
    assert.match(html, /src="\/worker-tools\.js\?v=[0-9a-f]{8}"/);
    assert.match(html, /href="\/styles\.css\?v=[0-9a-f]{8}"/);
    assert.equal(res.headers.get('cache-control'), 'no-cache');
    const sw = await (await w.fetch('/sw.js')).text();
    assert.doesNotMatch(sw, /__BUILD_ID__/);
    const css = await w.fetch('/styles.css');
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /css/);
    // Unknown paths are the app shell, as with Express's catch-all.
    assert.match(await (await w.fetch('/some/deep/link')).text(), /<!DOCTYPE html>/i);
});

test('version and auth', async () => {
    const v = await json('/api/version');
    assert.match(v.body.build, /^[0-9a-f]{8}$/);
    assert.equal(v.res.headers.get('cache-control'), 'no-store');
    assert.ok(Date.parse(v.body.bootedAt) > Date.parse('2020-01-01'), `bootedAt ${v.body.bootedAt}`);
    assert.deepEqual((await json('/api/auth/me')).body, { username: 'jack' });
});

test('GET /api/portfolio: same shape as the Postgres app, history spliced verbatim', async () => {
    const { res, body } = await json('/api/portfolio');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-cache'), 'MISS');
    assert.equal(body.cards.length, 2);
    const c = body.cards[0];
    assert.equal(c.card_name, 'Charizard', 'sorted by total value');
    assert.equal(c.current_price, 350.5);
    assert.equal(c.prev_day_price, 340, 'latest point at least a day old');
    assert.equal(c.prev_7d_price, 320);
    assert.equal(c.prev_30d_price, 310);
    assert.equal(c.has_photo, true);
    assert.equal(c.has_local_image, true);
    assert.equal(c.printing_confirmed, true);
    assert.equal(c.quantity, 2);
    assert.equal(c.copies[0].has_photo, true);
    assert.equal(c.copies[1].has_photo, false);
    assert.ok(Array.isArray(c.price_history));
    // First point ever + one close per UTC day, oldest first.
    const prices = c.price_history.map(p => p.price);
    assert.equal(prices[0], 300);
    assert.equal(prices.at(-1), 350.5);
    const days = c.price_history.slice(1).map(p => p.recorded_at.slice(0, 10));
    assert.equal(new Set(days).size, days.length, 'one close per day');
    assert.ok(prices.length === 6 || prices.length === 7);
    assert.ok(c.total_value > 350 && c.total_value < 701);
    const p = body.cards[1];
    assert.equal(p.price_history, null, 'no history → null, as json_agg gave');
    assert.equal(p.needs_review, true, 'needs_review means "no price"');
    assert.equal(body.stats.totalCards, 2);
    assert.ok(body.pricing.conditions);

    // Served from the payload cache while nothing changes; 304 on ETag.
    const again = await w.fetch('/api/portfolio');
    assert.equal(again.headers.get('x-cache'), 'HIT');
    const etag = again.headers.get('etag');
    assert.deepEqual(await again.json(), body);
    const cond = await w.fetch('/api/portfolio', { headers: { 'If-None-Match': etag } });
    assert.equal(cond.status, 304);
});

test('history, provenance and price detail', async () => {
    const h = await json(`/api/portfolio/${ids.cardId}/history`);
    assert.equal(h.body.history.length, 6);
    assert.equal(h.body.summary.latest_price, 350.5);
    assert.equal(h.body.summary.all_time_low, 300);
    const p = await json(`/api/portfolio/${ids.cardId}/provenance`);
    assert.equal(p.body.scan_photo, true);
    assert.equal(p.body.scan_photo_count, 2);
    assert.equal(p.body.picture_shown, 'your photo');
    const d = await json(`/api/portfolio/${ids.cardId}/prices`);
    assert.equal(d.body.currentPrice, 350.5);
    assert.deepEqual(d.body.sources, {});
    assert.equal((await json('/api/portfolio/99999/provenance')).res.status, 404);
});

test('photos are served from D1 BLOBs with ETag, immutable caching and 304', async () => {
    const res = await w.fetch(`/api/portfolio/${ids.cardId}/photo.jpg`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.equal(res.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.ok(bytes.equals(TINY_JPEG));
    const etag = res.headers.get('etag');
    assert.equal((await w.fetch(`/api/portfolio/${ids.cardId}/photo.jpg`, { headers: { 'If-None-Match': etag } })).status, 304);
    // No grid thumbnail stored → falls back to the full photo, as before.
    assert.equal((await w.fetch(`/api/portfolio/${ids.cardId}/thumb.jpg`)).status, 200);
    assert.equal((await w.fetch(`/api/portfolio/${ids.pikaId}/photo.jpg`)).status, 404);
    const legacy = await json(`/api/portfolio/${ids.cardId}/image`);
    assert.match(legacy.body.image_data, /^data:image\/jpeg;base64,/);
});

test('copies: add, edit, delete; last copy removes the card', async () => {
    const add = await post(`/api/portfolio/${ids.pikaId}/copies`, { condition: 'Damaged', notes: 'binder' });
    assert.equal(add.body.quantity, 2);
    const events = decodeEvents(add.res);
    assert.ok(events.some(e => e.type === 'portfolio_updated'), 'mutation event rides in X-App-Events');
    const copyId = add.body.copies[1].id;
    const patch = await post(`/api/portfolio/copies/${copyId}`, { grade: '9', grader: 'PSA' }, 'PATCH');
    assert.equal(patch.body.copies[1].grade, '9');
    assert.equal(patch.body.copies[1].condition, 'Damaged');
    const list = await json(`/api/portfolio/${ids.pikaId}/copies`);
    assert.equal(list.body.copies.length, 2);
    assert.equal(typeof list.body.copies[0].has_photo, 'boolean');
    const del = await json(`/api/portfolio/copies/${copyId}`, { method: 'DELETE' });
    assert.equal(del.body.quantity, 1);
    assert.equal(del.body.cardRemoved, false);
});

test('duplicates are found and merged atomically; photos survive the move', async () => {
    const dup = await w.db.prepare(`INSERT INTO portfolio_cards (user_id, card_name, card_set, card_number, variant_key, image_url)
        VALUES (1, 'Charizard', 'Base', '4/102', 'charizard|base|4', 'https://img/x.png') RETURNING id`).first();
    const groups = await json('/api/portfolio/duplicates');
    assert.equal(groups.body.groups.length, 1);
    assert.deepEqual(groups.body.groups[0].ids, [ids.cardId, dup.id]);
    assert.equal(groups.body.groups[0].row_count, 2);
    assert.equal((await post('/api/portfolio/merge-duplicates', {})).res.status, 400);
    const merged = await post('/api/portfolio/merge-duplicates', { confirm: true });
    assert.equal(merged.body.mergedGroups, 1);
    assert.equal(merged.body.removedRows, 1);
    const card = await w.db.prepare('SELECT image_url FROM portfolio_cards WHERE id = ?1').bind(ids.cardId).first();
    assert.equal(card.image_url, 'https://img/x.png', 'artwork carried over to the survivor');
    const copies = await w.db.prepare('SELECT COUNT(*) AS n FROM card_copies WHERE card_id = ?1').bind(ids.cardId).first();
    assert.equal(copies.n, 3, 'the dropped row became a copy');
    assert.equal((await w.fetch(`/api/portfolio/${ids.cardId}/photo.jpg`)).status, 200);
});

test('reconcile, accounting, health, diagnostics answer', async () => {
    const r = await json('/api/portfolio/reconcile');
    assert.equal(r.body.counts.cards_listed, 2);
    assert.equal(r.body.database.server, 'Cloudflare D1');
    const a = await json('/api/portfolio/accounting');
    assert.equal(a.body.success, true);
    assert.equal(a.body.confirmed.cards, 1);
    const h = await json('/api/health');
    assert.equal(h.body.cards.total, 2);
    assert.equal(typeof h.body.schedule.everyDays, 'number');
    const d = await json('/api/diagnostics');
    assert.equal(d.body.checks.find(c => c.name === 'database').ok, true);
});

test('history audit and purge require confirmation', async () => {
    const audit = await json('/api/portfolio/history-audit');
    assert.ok(Array.isArray(audit.body.cards));
    assert.equal((await post('/api/portfolio/purge-synthetic-history', {})).res.status, 400);
    assert.equal((await post('/api/portfolio/purge-synthetic-history', { confirm: true })).body.success, true);
});

test('photo audit asks the browser for missing hashes, then groups repeats', async () => {
    // Two copies of Pikachu sharing an identical photo.
    const ph = await w.db.prepare(`INSERT INTO photos (kind, mime, bytes, size, etag) VALUES ('full','image/jpeg',?1,?2,'"e1"') RETURNING id`)
        .bind(TINY_JPEG, TINY_JPEG.length).first();
    const ph2 = await w.db.prepare(`INSERT INTO photos (kind, mime, bytes, size, etag) VALUES ('full','image/jpeg',?1,?2,'"e2"') RETURNING id`)
        .bind(TINY_JPEG, TINY_JPEG.length).first();
    await w.db.prepare(`UPDATE card_copies SET image_data = ?1, created_at = ?3 WHERE card_id = ?2`).bind(`photo:${ph.id}`, ids.pikaId, iso(1)).run();
    await w.db.prepare(`INSERT INTO card_copies (card_id, condition, image_data, created_at) VALUES (?1, 'Near Mint', ?2, ?3)`)
        .bind(ids.pikaId, `photo:${ph2.id}`, iso(1)).run();
    const first = await json('/api/portfolio/photo-audit');
    const needed = first.body.needsHashes.map(n => n.photo_id).sort();
    assert.ok(needed.includes(ph.id) && needed.includes(ph2.id));
    const hash = '0110'.repeat(16);
    const put = await post('/api/photos/phash', { hashes: { [ph.id]: hash, [ph2.id]: hash, 999: 'nope' } }, 'PUT');
    assert.equal(put.body.updated, 2);
    const second = await json('/api/portfolio/photo-audit');
    const pika = second.body.cards.find(c => c.card?.id === ids.pikaId || c.id === ids.pikaId || c.card_name === 'Pikachu');
    assert.ok(pika, 'identical hashes are grouped as one photo');
    assert.match(pika.groups[0].copies[0].image_data, /^\/api\/portfolio\/copies\/\d+\/photo\.jpg$/);
});

test('export.json, then import refuses to overwrite, then restores with replace=1', async () => {
    const res = await w.fetch('/api/portfolio/export.json');
    assert.match(res.headers.get('content-disposition'), /jackspokemon-backup-/);
    const backup = await res.json();
    assert.equal(backup.format, 'jackspokemon/v1');
    assert.equal(backup.counts.cards, 2);
    assert.equal((await w.fetch('/api/portfolio/export.json?photos=1')).status, 400);

    backup.cards[0].image_data = `data:image/jpeg;base64,${TINY_JPEG.toString('base64')}`;
    const refused = await post('/api/portfolio/import', backup);
    assert.equal(refused.res.status, 409);
    const restored = await post('/api/portfolio/import?replace=1', backup);
    assert.equal(restored.body.success, true);
    assert.equal(restored.body.restored.cards, 2);
    const after = await json('/api/portfolio');
    assert.equal(after.body.cards.length, 2);
    const total = after.body.cards.reduce((n, c) => n + c.quantity, 0);
    assert.equal(total, backup.counts.copies);
    const withPhoto = after.body.cards.find(c => c.id && c.has_local_image);
    assert.ok(withPhoto, 'data-URL photo became a BLOB');
    assert.equal((await w.fetch(`/api/portfolio/${withPhoto.id}/photo.jpg`)).status, 200);
});

test('deleting a card removes its copies, history and unreferenced photos', async () => {
    const before = await w.db.prepare('SELECT COUNT(*) AS n FROM photos').first();
    const { body } = await json('/api/portfolio');
    const target = body.cards.find(c => c.has_local_image);
    const del = await json(`/api/portfolio/${target.id}`, { method: 'DELETE' });
    assert.equal(del.body.success, true);
    const left = await w.db.prepare('SELECT COUNT(*) AS n FROM card_copies WHERE card_id = ?1').bind(target.id).first();
    assert.equal(left.n, 0);
    const photos = await w.db.prepare('SELECT COUNT(*) AS n FROM photos').first();
    assert.ok(photos.n < before.n, 'photo bytes collected');
});

test('photo archive list and source photos', async () => {
    const list = await json('/api/portfolio/photos.list');
    assert.equal(list.body.success, true);
    for (const f of list.body.files) assert.match(f.url, /^\/api\/portfolio\/.+\/photo\.jpg$/);
    assert.equal((await w.fetch('/api/portfolio/photos.zip')).status, 501);
    const sp = await json('/api/portfolio/source-photos');
    assert.equal(sp.body.success, true);
    assert.equal((await post('/api/portfolio/extract-source-photos', {})).res.status, 501);
});

test('events endpoint tells the client to poll; CORS preflight answers', async () => {
    assert.deepEqual((await json('/api/events')).body, { type: 'connected', mode: 'polling' });
    const pre = await w.fetch('/api/portfolio', { method: 'OPTIONS' });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), '*');
});

test('cron endpoint is disabled (503) until CRON_SECRET is set', async () => {
    const res = await w.fetch('/api/cron/refresh-prices', { headers: { Authorization: 'Bearer anything' } });
    assert.equal(res.status, 503);
});
