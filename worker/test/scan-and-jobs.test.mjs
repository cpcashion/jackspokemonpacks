/**
 * Scanning (upload → closer look → save) and the resumable jobs (price
 * refresh, cron, re-check, artwork, add-a-list), with Gemini and the card
 * databases mocked.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startWorker, readNdjson, decodeEvents, TINY_JPEG } from './helpers.mjs';
import { makeOutbound } from './mocks.mjs';

let w;
let geminiCards = [];
const counter = { count: 0 };

before(async () => {
    w = await startWorker({
        outbound: makeOutbound({ geminiCards: () => geminiCards, counter }),
        bindings: { GEMINI_API_KEY: 'test-key-not-real', CRON_SECRET: 'test-cron-secret',
            // The first model always answers 503, so every scan below also proves the fallback.
            GEMINI_MODEL: 'busy-model, gemini-3.5-flash' },
    });
});
after(async () => { await w?.dispose(); });

function form(fields) {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) {
        if (v instanceof Uint8Array) f.append(k, new Blob([v], { type: 'image/jpeg' }), `${k}.jpg`);
        else f.append(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
    return f;
}

const stream = (path, body) => w.fetch(path, { method: 'POST', body, headers: { 'X-Stream-Events': '1' } });

const CHARIZARD_READ = {
    card_name: 'Charizard', card_set: 'Base', card_number: '4/102', rarity: 'Rare Holo',
    language: 'English', confidence: 0.95, condition_estimate: 'Near Mint', is_holographic: true,
    holo_type: 'Holofoil', box_2d: [50, 50, 950, 950],
};

test('upload: Gemini reading streamed as scan_progress, cards returned for the browser to save', async () => {
    geminiCards = [CHARIZARD_READ];
    const res = await stream('/api/portfolio/upload', form({ cards: TINY_JPEG, scanId: 'scan-1' }));
    assert.equal(res.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
    const { events, final } = await readNdjson(res);
    const stages = events.filter(e => e.type === 'scan_progress').map(e => e.stage);
    assert.deepEqual(stages, ['start', 'reading', 'identifying']);
    assert.ok(events.every(e => e.type !== 'scan_progress' || e.scanId === 'scan-1'));
    assert.equal(final.status, 200);
    assert.equal(final.result.phase, 'analyzed');
    assert.equal(final.result.cards[0].card_name, 'Charizard');
    assert.equal(final.result.multi, false);
});

test('upload: nothing in frame → photo_failed with the old wording', async () => {
    geminiCards = [];
    const { events, final } = await readNdjson(await stream('/api/portfolio/upload', form({ cards: TINY_JPEG, scanId: 's2' })));
    const failed = events.find(e => e.stage === 'photo_failed');
    assert.equal(failed.reason, 'no_card');
    assert.equal(final.result.results[0].status, 'rejected');
    assert.equal((await w.fetch('/api/portfolio/upload', { method: 'POST', body: form({ scanId: 'x' }) })).status, 400);
});

test('upload: multi-card photo flags weak reads for a close-up', async () => {
    geminiCards = [
        { ...CHARIZARD_READ, box_2d: [0, 0, 480, 330] },
        { card_name: 'Pikachu', card_set: '', card_number: '', confidence: 0.4, box_2d: [0, 340, 480, 660] },
    ];
    const { events, final } = await readNdjson(await stream('/api/portfolio/upload', form({ cards: TINY_JPEG, scanId: 's3' })));
    assert.ok(events.some(e => e.stage === 'multi_card' && e.count === 2));
    assert.equal(final.result.multi, true);
    assert.deepEqual(final.result.closerLook, [1]);

    geminiCards = [{ card_name: 'Pikachu', card_set: 'Base', card_number: '58/102', confidence: 0.9 }];
    const closer = await w.fetch('/api/portfolio/scan/closer-look', {
        method: 'POST', body: form({ crop: TINY_JPEG, card: final.result.cards[1] }),
    });
    const body = await closer.json();
    assert.equal(body.refined, true);
    assert.equal(body.card.card_number, '58/102');
    assert.deepEqual(body.card.box_2d, [0, 340, 480, 660], 'box kept from the first read');
});

let savedId;
test('save: verifies, prices, stores photo + thumbnail, streams the pricing stages', async () => {
    const thumb = Uint8Array.from(TINY_JPEG);
    const res = await stream('/api/portfolio/scan/save', form({
        card: CHARIZARD_READ, scanId: 'scan-1', photo: TINY_JPEG, thumb, phash: '01'.repeat(32),
    }));
    const { events, final } = await readNdjson(res);
    const stages = events.filter(e => e.type === 'scan_progress').map(e => e.stage);
    for (const s of ['identified', 'verifying', 'verified', 'pricing', 'priced', 'saved']) assert.ok(stages.includes(s), `missing ${s}: ${stages}`);
    assert.ok(events.some(e => e.type === 'card_added'));
    const r = final.result.result;
    assert.equal(r.status, 'added');
    assert.equal(r.is_new_copy, false);
    assert.equal(r.card_name, 'Charizard');
    assert.ok(r.unit_price > 0, 'priced from the mocked TCGplayer market');
    assert.match(r.image_data, /^\/api\/portfolio\/\d+\/photo\.jpg$/);
    savedId = r.id;

    const row = await w.db.prepare('SELECT image_data, thumb_data, needs_review, current_price FROM portfolio_cards WHERE id = ?1').bind(savedId).first();
    assert.match(row.image_data, /^photo:\d+$/);
    assert.match(row.thumb_data, /^photo:\d+$/);
    assert.notEqual(row.image_data, row.thumb_data);
    const photo = await w.db.prepare('SELECT phash, size FROM photos WHERE id = ?1').bind(Number(row.image_data.slice(6))).first();
    assert.equal(photo.phash, '01'.repeat(32));
    const copy = await w.db.prepare('SELECT image_data FROM card_copies WHERE card_id = ?1').bind(savedId).first();
    assert.equal(copy.image_data, row.image_data, 'first copy shares the photo');
    assert.equal((await w.fetch(`/api/portfolio/${savedId}/thumb.jpg`)).status, 200);
});

test('save: the same printing again becomes a second copy', async () => {
    const res = await w.fetch('/api/portfolio/scan/save', { method: 'POST', body: form({ card: CHARIZARD_READ, photo: TINY_JPEG }) });
    const body = await res.json();
    assert.equal(body.result.is_new_copy, true);
    assert.equal(body.result.id, savedId);
    assert.equal(body.result.quantity, 2);
    // Without streaming, the progress came back in the header instead.
    const events = decodeEvents(res);
    assert.ok(events.some(e => e.type === 'card_added'));
});

test('save: an unreadable name is rejected without storing anything', async () => {
    const photosBefore = (await w.db.prepare('SELECT COUNT(*) AS n FROM photos').first()).n;
    const res = await w.fetch('/api/portfolio/scan/save', {
        method: 'POST', body: form({ card: { card_name: '???', confidence: 0.1 }, photo: TINY_JPEG }),
    });
    const body = await res.json();
    assert.equal(body.result.status, 'rejected');
    assert.equal((await w.db.prepare('SELECT COUNT(*) AS n FROM photos').first()).n, photosBefore);
});

test('cron endpoint: requires the secret, runs in steps until done, then reports not_due', async () => {
    assert.equal((await w.fetch('/api/cron/refresh-prices')).status, 401);
    assert.equal((await w.fetch('/api/cron/refresh-prices', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    // Seed more cards so the pass needs several steps.
    for (let i = 0; i < 6; i++) {
        await w.db.prepare(`INSERT INTO portfolio_cards (user_id, card_name, card_set, card_number, variant_key, image_url, artwork_match)
            VALUES (1, 'Pikachu', 'Base', '58/102', ?1, 'https://images.pokemontcg.io/base1/58.png', 'printed')`).bind(`pika-${i}`).run();
    }
    const auth = { headers: { Authorization: 'Bearer test-cron-secret' } };
    let steps = 0;
    let last;
    const seen = [];
    do {
        const before = counter.count;
        const res = await w.fetch('/api/cron/refresh-prices?force=1', auth);
        last = await res.json();
        seen.push(counter.count - before);
        steps++;
        assert.equal(last.success, true);
    } while (!last.done && steps < 50);
    assert.equal(last.done, true);
    assert.ok(steps >= 2, `took ${steps} steps`);
    assert.ok(Math.max(...seen) <= 46, `outbound per step: ${seen}`);
    assert.equal(last.progress.total, 7);
    assert.equal(last.progress.done, 7);
    const unchecked = await w.db.prepare('SELECT COUNT(*) AS n FROM portfolio_cards WHERE last_price_check IS NULL').first();
    assert.equal(unchecked.n, 0);
    const next = await (await w.fetch('/api/cron/refresh-prices', auth)).json();
    assert.equal(next.reason, 'not_due');
    assert.equal(next.done, true);
    const health = await (await w.fetch('/api/health')).json();
    assert.ok(health.schedule.lastRefreshAt > 0);
});

test('refresh button runs the same steps, with refresh_progress events', async () => {
    const res = await w.fetch('/api/portfolio/refresh-prices', { method: 'POST', headers: { 'X-Stream-Events': '1' } });
    const { events, final } = await readNdjson(res);
    assert.equal(final.result.success, true);
    assert.equal(final.result.started, true);
    assert.ok(events.some(e => e.type === 'refresh_progress' || e.activityType === 'refresh_start'));
});

test('recheck-review walks the review queue by cursor until done', async () => {
    await w.db.prepare(`UPDATE portfolio_cards SET needs_review = 1 WHERE card_name = 'Pikachu'`).run();
    let state = {};
    let r;
    let steps = 0;
    do {
        r = await (await w.fetch('/api/portfolio/recheck-review', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state),
        })).json();
        state = { cursor: r.cursor, tally: r.tally };
        steps++;
    } while (!r.done && steps < 50);
    assert.equal(r.done, true);
    assert.equal(r.tally.total, 6);
    assert.equal(r.tally.done, 6);
    assert.equal(r.tally.confirmed, 6, 'all confirmed against the mocked database');
});

test('refresh-artwork: preview counts, sweep resolves by cursor', async () => {
    await w.db.prepare(`UPDATE portfolio_cards SET image_url = '', artwork_match = '' WHERE card_name = 'Pikachu'`).run();
    const preview = await (await w.fetch('/api/portfolio/refresh-artwork?preview=1', { method: 'POST' })).json();
    assert.ok(preview.queued >= 6);
    let state = {};
    let r;
    let steps = 0;
    do {
        r = await (await w.fetch('/api/portfolio/refresh-artwork', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state),
        })).json();
        state = { cursor: r.cursor, tally: r.tally };
        steps++;
    } while (!r.done && steps < 50);
    assert.equal(r.done, true);
    assert.equal(r.tally.done, r.tally.total);
});

test('add-identified: adds a card list in steps, skipping printings already held', async () => {
    const list = {
        format: 'jackspokemon/cards-v1',
        cards: [
            { card_name: 'Charizard', card_set: 'Base', card_number: '4/102', quantity: 1 },
            { card_name: 'Pikachu', card_set: 'Base', card_number: '58/102', quantity: 3, condition: 'Near Mint' },
            { card_name: '' },
        ],
    };
    assert.equal((await w.fetch('/api/portfolio/add-identified', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ format: 'x' }),
    })).status, 400);
    let state = { ...list };
    let r;
    let steps = 0;
    do {
        r = await (await w.fetch('/api/portfolio/add-identified', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state),
        })).json();
        state = { ...list, offset: r.offset, tally: r.tally };
        steps++;
    } while (!r.done && steps < 20);
    assert.equal(r.done, true);
    assert.equal(r.total, 2, 'unnamed entry dropped');
    assert.equal(r.tally.added + r.tally.alreadyHeld + r.tally.failed, 2);
});

test('edit + reprice a card through the live lookups', async () => {
    const edit = await (await w.fetch(`/api/portfolio/${savedId}/edit`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ condition: 'Near Mint', notes: 'x' }),
    })).json();
    assert.equal(edit.success, true);
    const reprice = await (await w.fetch(`/api/portfolio/${savedId}/reprice`, { method: 'POST' })).json();
    assert.equal(reprice.success, true);
    assert.ok(reprice.price > 0 || reprice.status);
});
