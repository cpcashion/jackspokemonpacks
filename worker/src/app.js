/**
 * Jack's Pokémon Collection — Cloudflare Workers edition.
 *
 * This is server.js (the Express + Postgres app) ported to a Worker with D1.
 * The domain logic — identification, verification against the card
 * databases, the pricing engine, the collection maths — is carried over
 * unchanged. What changed is everything the platform touched:
 *
 *   Postgres (pg)          → D1 through compat/pg.js (same pool.query calls)
 *   Express                → compat/express.js (same route handlers)
 *   axios                  → compat/axios.js on fetch
 *   sharp (resizing, crops)→ done in the browser before upload (public/worker-tools.js)
 *   base64 photos in rows  → BLOBs in a D1 `photos` table (photos.js)
 *   SSE broadcast          → events returned with the request (compat/events.js)
 *   background loops       → small resumable steps the client or cron drives
 *   setInterval scheduler  → GitHub Actions cron → /api/cron/refresh-prices
 *
 * Section comments from server.js are kept where the code is unchanged, so
 * the two files can be read side by side.
 */
import { GoogleGenerativeAI } from '@google/generative-ai';
import axios from './compat/axios.js';
import { pool } from './compat/pg.js';
import { createApp, json as expressJson } from './compat/express.js';
import { broadcast as emitEvent } from './compat/events.js';
import { subrequestsUsed, elapsedMs, currentContext } from './compat/context.js';
import {
    savePhoto,
    servePhoto,
    loadPhotoBytes,
    photoIdFromRef,
    photoRef,
    normalizePhash,
    sniffImageType,
    MAX_PHOTO_BYTES,
} from './photos.js';
import { BUILD_ID, BUILD_COMMIT } from './build-info.js';

const express = { json: expressJson };
import { chooseArtwork, MATCH_PRINTED } from './lib/artwork.js';

/** How many printings of one name we will pay a detail lookup to describe. */
const ARTWORK_CANDIDATE_LIMIT = 8;

import {
    normalizeText,
    normalizeCardNumber,
    buildVariantKey,
    storedVariantKey,
    resolvePrinting,
    canonicalCondition,
    conditionMultiplier,
    copyValue,
    CONDITIONS,
    isTruthy,
    parseCardNumber,
    printedSetTotal,
    normalizeLanguage,
    languageCode,
    languageLabel,
    languageBadge,
    languageIsCertain,
    isNonEnglish,
    hasNonLatinScript,
} from './lib/identity.js';
import { auditHistoryRows } from './lib/history.js';
import { typesFromCard, serializeTypes } from './lib/types.js';
import { buildSearchQueries, compsFromListings } from './lib/ebay-comps.js';
import { tierFor, scaleConfidence, shouldReplace, asReasonClause } from './lib/price-tier.js';
import { boxToRegion, isMultiCard, needsCloserLook, mergeCloserLook, uprightRotation, looksSideways } from './lib/card-crop.js';
import { spreadPhotoIds } from './lib/source-photo.js';
import { buildZip, safeEntryName } from './lib/zip.js';
import {
    createBudget,
    cardsAffordable,
    EBAY_DAILY_LIMIT as EBAY_DEFAULT_DAILY_LIMIT,
} from './lib/api-budget.js';
import {
    perceptualHash,
    decodeDataUrl,
    groupLikelySamePhoto,
    summariseCard,
} from './lib/photo-audit.js';
import {
    hasMeaningfulCardName,
    cardNameCandidates,
    namesMatchExactly,
    compareCandidate,
    isLikelyVerifiedMatch,
    scorePokemonCardCandidate,
} from './lib/matching.js';
import {
    quotesFromPokemonTcgCandidate,
    quotesFromTcgdexCard,
    aggregateQuotes,
    priceContextFor,
    fxStatus,
    getUsdPerEur,
} from './lib/pricing.js';

const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const POKEMON_TCG_KEY = process.env.POKEMON_TCG_KEY || process.env.POKEMON_TCG_API_KEY || '';
const SCRYDEX_API_KEY = process.env.SCRYDEX_API_KEY || '';
const SCRYDEX_TEAM_ID = process.env.SCRYDEX_TEAM_ID || '';
const JUSTTCG_API_KEY = process.env.JUSTTCG_API_KEY || '';
// eBay. App ID and Cert ID from https://developer.ebay.com — these are the
// OAuth client credentials, not an API key; the app exchanges them for a token.
const EBAY_APP_ID = process.env.EBAY_APP_ID || process.env.EBAY_CLIENT_ID || '';
const EBAY_CERT_ID = process.env.EBAY_CERT_ID || process.env.EBAY_CLIENT_SECRET || '';
const EBAY_MARKETPLACE = process.env.EBAY_MARKETPLACE || 'EBAY_US';
// eBay allows an application 5,000 Browse calls a day. Pricing one card can
// cost up to eight, so a collection of a few hundred can spend the lot in a
// single refresh — see lib/api-budget.js.
const EBAY_DAILY_LIMIT = Number(process.env.EBAY_DAILY_CALL_LIMIT) || EBAY_DEFAULT_DAILY_LIMIT;


// ═══════════════════════════════════════════════════════════════
//  DATABASE
// ═══════════════════════════════════════════════════════════════
//
// D1, bound as `DB` in wrangler.jsonc. The schema lives in
// migrations/0001_init.sql (applied with `wrangler d1 migrations apply`), so
// there is no initDB() at boot: a Worker has no boot, and running DDL on the
// first request of every isolate would spend the free plan's row budget.
//
// The one-time Postgres boot migrations (re-queue legacy prices, flag spread
// photos, straighten photos, backfill thumbnails …) already ran against the
// live data; 0001_init.sql records their keys in app_meta so nothing re-runs
// them, and the data they fixed arrives fixed via the migration script.

async function hasRun(key) {
    const res = await pool.query('SELECT 1 FROM app_meta WHERE key = $1', [key]);
    return res.rows.length > 0;
}

async function markRun(key, value = '') {
    await pool.query(
        'INSERT INTO app_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
        [key, String(value)]
    );
}
// ── Portfolio DB helpers ──
async function insertPortfolioCard(card, userId) {
    // The grid thumbnail now arrives ready-made from the browser.
    const thumb = card.thumb_data || '';
    const res = await pool.query(`
        INSERT INTO portfolio_cards (user_id, card_name, card_name_en, card_set, set_code, card_number, rarity, condition, is_holo, is_first_edition, confidence, image_data, thumb_data, image_url, artwork_match, notes, year, language, holo_type, variant_key, needs_review, verified_source, types)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
        RETURNING id
    `, [
        userId, card.card_name, card.card_name_en || '', card.card_set || '', card.set_code || '',
        card.card_number || '', card.rarity || 'Unknown',
        canonicalCondition(card.condition_estimate || card.condition), (card.is_holographic || card.is_holo) ? 1 : 0, card.is_first_edition ? 1 : 0,
        card.confidence || 0, card.image_data || '', thumb, card.image_url || '', card.artwork_match || '', card.notes || '',
        card.year || 0, normalizeLanguage(card.language), card.holo_type || 'Unknown',
        storedVariantKey(card), card.needs_review ? 1 : 0, card.verified_source || '', card.types || ''
    ]);
    return res.rows[0].id;
}

/** Find an existing card of the same printing, so a re-scan becomes another copy. */
async function findCardByVariant(variantKey, userId) {
    if (!variantKey) return null;
    const res = await pool.query(
        'SELECT * FROM portfolio_cards WHERE user_id = $1 AND variant_key = $2 ORDER BY id ASC LIMIT 1',
        [userId, variantKey]
    );
    return res.rows[0] || null;
}

async function addCardCopy(cardId, copy = {}) {
    const res = await pool.query(`
        INSERT INTO card_copies (card_id, condition, grade, grader, manual_value, acquired_price, acquired_at, notes, image_data)
        VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, NOW()), $8, $9)
        RETURNING *
    `, [
        cardId,
        canonicalCondition(copy.condition),
        copy.grade || '',
        copy.grader || '',
        Number(copy.manual_value) || 0,
        Number(copy.acquired_price) || 0,
        copy.acquired_at || null,
        copy.notes || '',
        copy.image_data || '',
    ]);
    return res.rows[0];
}

async function getCardCopies(cardId) {
    const res = await pool.query(
        'SELECT id, card_id, condition, grade, grader, manual_value, acquired_price, acquired_at, notes, created_at, (image_data <> \'\') AS has_photo FROM card_copies WHERE card_id = $1 ORDER BY id ASC',
        [cardId]
    );
    return res.rows;
}

/**
 * Find the stock picture of a card, in whatever language it was printed in.
 *
 * Every source behind this now refuses to answer unless the printed number and
 * its denominator both match, so a URL coming back is evidence rather than a
 * plausible-looking result — which is what makes it safe to show a stock image
 * for a card the app could not otherwise price. Identification and valuation
 * are different questions, and a card can be certainly a Steelix 093/132 while
 * no marketplace will say what it is worth.
 *
 * @returns {{url: string, match: string}} empty url when nothing was settled
 */
async function resolveArtwork(card) {
    const english = card.card_name_en || (isNonEnglish(card.language) ? '' : card.card_name);

    // A printed number belongs to the printing that carries it, and to no
    // other. カイオーガ 025/070 is card 25 of a Japanese set of 70; the English
    // Kyogre is a different card with a different number in a different set.
    // Searching English sets with a Japanese card's number does not merely
    // fail — the matcher is looking for card 25 in a set of 70, some English
    // set has exactly that, and it would come back "matched on printed
    // evidence" with a picture of something else entirely. Which is the precise
    // failure the printed-number rule exists to stop, let back in through the
    // side door of a fallback chain.
    //
    // So the number is only ever used against the card's own language. The
    // English attempts keep the name and drop the number, which leaves the set
    // name as the only evidence — and a set name the model guessed is not
    // enough to settle a picture, so in practice a foreign card gets artwork
    // from its own language's database or none at all.
    const foreign = isNonEnglish(card.language);
    const attempts = [
        () => fetchCardImageFromTCGdex(card.card_name, card.card_set, card.card_number, languageCode(card.language)),
        () => (english ? fetchCardImageFromTCGdex(english, card.card_set, foreign ? '' : card.card_number) : null),
        () => (english ? fetchCardImageFromPokemonTCG(english, card.card_set, foreign ? '' : card.card_number) : null),
    ];
    for (const attempt of attempts) {
        try {
            const url = await attempt();
            if (url) return { url, match: MATCH_PRINTED };
        } catch { /* try the next source */ }
    }
    return { url: '', match: '' };
}

async function updateCardImageUrl(cardId, imageUrl, match = '') {
    await pool.query(
        `UPDATE portfolio_cards SET image_url = $1, artwork_match = $2 WHERE id = $3`,
        [imageUrl, match, cardId]);
}

/**
 * Persist a resolved market price plus the evidence behind it, so the UI can
 * explain the number instead of just asserting it.
 */
async function updatePortfolioCardMarketData(cardId, marketData = {}) {
    await pool.query(`
        UPDATE portfolio_cards
        SET current_price          = $2,
            price_source           = $3,
            price_source_url       = $4,
            price_confidence       = $5,
            price_marketplace      = $6,
            price_variant          = $7,
            price_variant_matched  = $8,
            price_low              = $9,
            price_high             = $10,
            price_sources          = COALESCE($11::jsonb, '{}'::jsonb),
            price_tier             = $12,
            price_explanation      = $13,
            highest_recent_sale    = $10,
            best_sold_price        = $10,
            best_sold_source       = $3,
            last_price_check       = NOW()
            -- needs_review is deliberately not touched here. It records that
            -- the printing was never confirmed, which is still true of a card
            -- priced as an estimate, and it is what makes the next refresh try
            -- to confirm it again. Clearing it on a price would freeze every
            -- estimate as an estimate forever.
            --
            -- Nothing shows it to the user: the app reports what it knows and
            -- asks for nothing. getAllPortfolioCards reports "has no price"
            -- under that name for the client, which is a different fact.
        WHERE id = $1
    `, [
        cardId,
        Number(marketData.price) || 0,
        marketData.source || '',
        marketData.url || '',
        Number(marketData.confidence) || 0,
        marketData.marketplace || '',
        marketData.variant || '',
        marketData.variantMatched ? 1 : 0,
        Number(marketData.low) || 0,
        Number(marketData.high) || 0,
        JSON.stringify(marketData.allSourcePrices || {}),
        marketData.tier || '',
        marketData.explanation || '',
    ]);
}

/**
 * Fill in a card's types if we never captured them.
 *
 * Costs nothing extra: the refresh is about to price this card, which means
 * looking up the same candidates, and those lookups are memoised. So this rides
 * along on a request that was going to happen anyway rather than adding a
 * second pass over the collection.
 */
async function backfillTypesIfMissing(card) {
    if (card.types) return null;
    try {
        let types = '';
        if (isNonEnglish(card.language)) {
            const found = await fetchTCGdexCard(card.card_name, card.card_set, card.card_number, {
                lang: languageCode(card.language),
                fallbackName: card.card_name_en || '',
            });
            types = serializeTypes(typesFromCard(found || {}));
        } else {
            const candidates = await fetchPokemonTcgCandidates(card);
            if (!candidates.length) return null;
            const { bestCandidate } = pickBestPokemonCardCandidate(card, candidates);
            types = serializeTypes(typesFromCard(bestCandidate || {}));
        }
        if (types) await pool.query('UPDATE portfolio_cards SET types = $2 WHERE id = $1', [card.id, types]);
        return types || null;
    } catch {
        // Types are a nicety; never let one failing lookup abort a price refresh.
        return null;
    }
}

/** Marks a card as checked without touching its price — used when a lookup finds nothing. */
async function markPriceChecked(cardId) {
    await pool.query('UPDATE portfolio_cards SET last_price_check = NOW() WHERE id = $1', [cardId]);
}

/**
 * Drop a price that belonged to a different printing.
 *
 * Called when a card's identity changes. Keeping the old figure is how a card
 * ended up sitting in Needs review displaying a confident price — a number
 * that was correct for the card it used to be recorded as, and wrong for the
 * card it now is. Its history is deleted for the same reason.
 */
async function clearStalePrice(cardId) {
    await pool.query(`
        UPDATE portfolio_cards
        SET current_price         = 0,
            price_source          = '',
            price_source_url      = '',
            price_confidence      = 0,
            price_marketplace     = '',
            price_variant         = '',
            price_variant_matched = 0,
            price_low             = 0,
            price_high            = 0,
            price_sources         = '{}'::jsonb,
            highest_recent_sale   = 0,
            best_sold_price       = 0,
            best_sold_source      = '',
            last_price_check      = NOW()
        WHERE id = $1
    `, [cardId]);
}

/**
 * Write a confirmed printing back onto a card and take it out of Needs review.
 *
 * The variant key is recomputed here because the identity may have moved — a
 * card confirmed as a different set is a different printing, and leaving the
 * old key would let it be folded into the wrong group as a duplicate.
 */
async function applyVerifiedIdentity(cardId, verified) {
    await pool.query(`
        UPDATE portfolio_cards
        SET card_name       = $2,
            card_name_en    = $3,
            card_set        = $4,
            set_code        = $5,
            card_number     = $6,
            rarity          = $7,
            year            = $8,
            language        = $9,
            image_url       = CASE WHEN $10 <> '' THEN $10 ELSE image_url END,
            confidence      = $11,
            variant_key     = $12,
            verified_source = $13,
            -- Only overwrite when the database actually told us something, so a
            -- re-verify against a source without type data cannot erase it.
            types           = CASE WHEN $14 <> '' THEN $14 ELSE types END,
            needs_review    = 0
        WHERE id = $1
    `, [
        cardId,
        verified.card_name || '',
        verified.card_name_en || '',
        verified.card_set || '',
        verified.set_code || '',
        verified.card_number || '',
        verified.rarity || 'Unknown',
        verified.year || 0,
        normalizeLanguage(verified.language),
        verified.image_url || '',
        Number(verified.confidence) || 0,
        storedVariantKey(verified),
        verified.verified_source || '',
        verified.types || '',
    ]);
}

// ── Fabricated price history ───────────────────────────────────────────────

/** See lib/history.js for how generated points are told apart from real ones. */
async function auditSyntheticHistory() {
    const res = await pool.query(`
        SELECT ph.id, ph.card_id, ph.recorded_at, pc.card_name
        FROM price_history ph
        JOIN portfolio_cards pc ON pc.id = ph.card_id
        ORDER BY ph.card_id, ph.recorded_at ASC
    `);
    return auditHistoryRows(res.rows);
}

// ── Duplicate consolidation ────────────────────────────────────────────────

/**
 * Rows that describe the same printing. Reported for review before anything is
 * touched — merging is destructive and is never done automatically.
 */
async function findDuplicateGroups(userId) {
    // Postgres used ARRAY_AGG(id ORDER BY id); SQLite builds the same ordered
    // list with a correlated json_group_array over an ordered subquery.
    const res = await pool.query(`
        SELECT variant_key,
               COUNT(*)                             AS row_count,
               MIN(id)                              AS keep_id,
               (SELECT json_group_array(id) FROM (
                    SELECT p2.id FROM portfolio_cards p2
                    WHERE p2.user_id = pc.user_id AND p2.variant_key = pc.variant_key
                      AND COALESCE(p2.is_source_photo, 0) = 0
                    ORDER BY p2.id)
               )                                    AS ids,
               MIN(card_name)                       AS card_name,
               MIN(card_set)                        AS card_set,
               MIN(card_number)                     AS card_number,
               SUM((SELECT COUNT(*) FROM card_copies cc WHERE cc.card_id = pc.id)) AS copy_count
        FROM portfolio_cards pc
        WHERE user_id = $1 AND variant_key <> '' AND COALESCE(is_source_photo, 0) = 0
        GROUP BY variant_key
        HAVING COUNT(*) > 1
        ORDER BY COUNT(*) DESC
    `, [userId]);
    return res.rows;
}

/**
 * Collapse each duplicate group into its oldest row. Copies, price history and
 * artwork move to the survivor; the extra rows are deleted.
 *
 * Each group is one D1 batch, which D1 runs as a single transaction — the
 * same all-or-nothing guarantee the Postgres BEGIN/COMMIT gave.
 */
async function mergeDuplicateGroups(userId, onlyVariantKeys = null) {
    const groups = await findDuplicateGroups(userId);
    const wanted = Array.isArray(onlyVariantKeys) && onlyVariantKeys.length
        ? groups.filter(g => onlyVariantKeys.includes(g.variant_key))
        : groups;

    let mergedGroups = 0;
    let removedRows = 0;
    let copiesMoved = 0;

    for (const group of wanted) {
        const keepId = group.keep_id;
        const dropIds = (group.ids || []).filter(id => id !== keepId);
        if (!dropIds.length) continue;

        try {
            const results = await pool.batch([
                // A row with no copies still represents one physical card.
                {
                    text: `INSERT INTO card_copies (card_id, condition, image_data, acquired_at)
                           SELECT pc.id, pc.condition, pc.image_data, pc.added_at
                           FROM portfolio_cards pc
                           WHERE pc.id = ANY($1::int[])
                             AND NOT EXISTS (SELECT 1 FROM card_copies cc WHERE cc.card_id = pc.id)`,
                    params: [dropIds],
                },
                { text: 'UPDATE card_copies SET card_id = $1 WHERE card_id = ANY($2::int[])', params: [keepId, dropIds] },
                { text: 'UPDATE price_history SET card_id = $1 WHERE card_id = ANY($2::int[])', params: [keepId, dropIds] },
                {
                    text: `UPDATE portfolio_cards
                           SET image_url = COALESCE(NULLIF(image_url, ''),
                               (SELECT image_url FROM portfolio_cards
                                WHERE id = ANY($2::int[]) AND image_url <> '' LIMIT 1), '')
                           WHERE id = $1`,
                    params: [keepId, dropIds],
                },
                { text: 'DELETE FROM portfolio_cards WHERE id = ANY($1::int[]) AND user_id = $2', params: [dropIds, userId] },
            ]);

            mergedGroups++;
            removedRows += dropIds.length;
            copiesMoved += results[1]?.rowCount || 0;
        } catch (err) {
            console.error(`  [Merge] Failed for ${group.variant_key}:`, err.message);
        }
    }

    return { mergedGroups, removedRows, copiesMoved, groupsAvailable: groups.length };
}

async function insertPricePoint(cardId, price, source, sourceUrl = '') {
    try {
        const latest = await pool.query(`SELECT price, recorded_at FROM price_history WHERE card_id = $1 ORDER BY recorded_at DESC LIMIT 1`, [cardId]);
        if (latest.rows.length > 0) {
            const lastPrice = Number(latest.rows[0].price);
            const lastRecordedAt = new Date(latest.rows[0].recorded_at).getTime();
            const ageHours = (Date.now() - lastRecordedAt) / (1000 * 60 * 60);
            
            // Skip inserting if the price is exactly the same AND the last point was recorded less than 24 hours ago
            if (lastPrice === price && ageHours < 24) {
                return;
            }
        }
    } catch (err) {
        console.error('Error checking latest price point:', err);
    }
    await pool.query(`INSERT INTO price_history (card_id, price, source, source_url) VALUES ($1, $2, $3, $4)`, [cardId, price, source || 'market', sourceUrl]);
}

/**
 * The whole collection, one row per printing, decorated for the client.
 *
 * Postgres built this with four LEFT JOIN LATERALs and json_agg. D1 gets the
 * same columns from correlated subqueries (each one an indexed lookup on
 * price_history(card_id, recorded_at)) and builds the JSON with
 * json_group_array.
 *
 * price_history is the first observation ever plus the last 120 daily closes
 * — the same window as before. With { rawHistory: true } it is left as the
 * JSON text D1 produced, so the /api/portfolio handler can splice it into the
 * response without parsing and re-serialising ~120 points per card (that
 * round trip alone would eat the free plan's 10 ms CPU budget on a large
 * collection). Without it, it is parsed like any other column.
 *
 * With { history: false } the history column is skipped entirely, for the
 * callers that only need values (accounting, health).
 */
async function getAllPortfolioCards(userId, { history = true, rawHistory = false } = {}) {
    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    const dayAgo = iso(now - 1 * 86400000);
    const weekAgo = iso(now - 7 * 86400000);
    const monthAgo = iso(now - 30 * 86400000);

    const historySql = history ? `,
            (
                SELECT json_group_array(json_object('price', h.price, 'recorded_at', h.recorded_at))
                FROM (
                    SELECT price, recorded_at FROM (
                        SELECT price, recorded_at FROM (
                            SELECT price, recorded_at FROM price_history
                            WHERE card_id = pc.id
                            ORDER BY recorded_at ASC LIMIT 1
                        )
                        UNION ALL
                        SELECT price, recorded_at FROM (
                            SELECT price, recorded_at FROM (
                                SELECT price, recorded_at,
                                       ROW_NUMBER() OVER (PARTITION BY substr(recorded_at, 1, 10)
                                                          ORDER BY recorded_at DESC) AS rn
                                FROM price_history
                                WHERE card_id = pc.id
                            )
                            WHERE rn = 1
                            ORDER BY recorded_at DESC
                            LIMIT 120
                        )
                    )
                    ORDER BY recorded_at ASC
                ) h
            ) AS price_history` : '';

    const res = await pool.query(`
        SELECT pc.id, pc.user_id, pc.card_name, pc.card_name_en, pc.card_set, pc.set_code, pc.card_number,
            pc.rarity, pc.condition, pc.is_holo, pc.is_first_edition, pc.confidence,
            pc.image_url, pc.notes, pc.year, pc.language, pc.holo_type,
            pc.variant_key, pc.verified_source, pc.types,
            -- printing_confirmed is about identification and drives the retry;
            -- needs_review (set in decorateCardRow) means only "no price at all".
            (COALESCE(pc.needs_review, 0) = 0) AS printing_confirmed,
            pc.price_confidence, pc.price_marketplace, pc.price_variant,
            pc.price_variant_matched, pc.price_low, pc.price_high,
            pc.price_tier, pc.price_explanation,
            pc.added_at, pc.current_price AS card_current_price, pc.price_source AS card_price_source,
            pc.price_source_url AS card_price_source_url,
            pc.price_sources, pc.last_price_check,
            pc.artwork_match, pc.source_photo_id,
            (pc.image_data IS NOT NULL AND pc.image_data <> '') AS has_local_image,
            (
                (pc.image_data IS NOT NULL AND pc.image_data <> '')
                OR EXISTS (SELECT 1 FROM card_copies cc2 WHERE cc2.card_id = pc.id AND cc2.image_data <> '')
            ) AS has_photo,
            latest.price AS current_price,
            latest.source AS price_source,
            latest.source_url AS price_source_url,
            (SELECT ph.price FROM price_history ph WHERE ph.card_id = pc.id AND ph.recorded_at <= $2
              ORDER BY ph.recorded_at DESC LIMIT 1) AS previous_price,
            (SELECT ph.price FROM price_history ph WHERE ph.card_id = pc.id AND ph.recorded_at <= $2
              ORDER BY ph.recorded_at DESC LIMIT 1) AS prev_day_price,
            (SELECT ph.price FROM price_history ph WHERE ph.card_id = pc.id AND ph.recorded_at <= $3
              ORDER BY ph.recorded_at DESC LIMIT 1) AS prev_7d_price,
            (SELECT ph.price FROM price_history ph WHERE ph.card_id = pc.id AND ph.recorded_at <= $4
              ORDER BY ph.recorded_at DESC LIMIT 1) AS prev_30d_price,
            (
                SELECT json_group_array(json_object(
                    'id', c.id, 'condition', c.condition, 'grade', c.grade, 'grader', c.grader,
                    'manual_value', c.manual_value, 'acquired_price', c.acquired_price,
                    'acquired_at', c.acquired_at, 'notes', c.notes,
                    'has_photo', json(CASE WHEN c.image_data <> '' THEN 'true' ELSE 'false' END)))
                FROM (SELECT * FROM card_copies WHERE card_id = pc.id ORDER BY id ASC) c
            ) AS copies
            ${historySql}
        FROM portfolio_cards pc
        LEFT JOIN price_history latest ON latest.id = (
            SELECT ph.id FROM price_history ph
            WHERE ph.card_id = pc.id
            ORDER BY ph.recorded_at DESC, ph.id DESC
            LIMIT 1
        )
        -- Source photos are pictures of many cards, not cards; they are served
        -- separately by /api/portfolio/source-photos.
        WHERE pc.user_id = $1 AND COALESCE(pc.is_source_photo, 0) = 0
    `, [userId, dayAgo, weekAgo, monthAgo]);

    return res.rows.map((row) => {
        try { row.copies = row.copies ? JSON.parse(row.copies) : []; } catch { row.copies = []; }
        if (history && !rawHistory) {
            try { row.price_history = row.price_history ? JSON.parse(row.price_history) : []; } catch { row.price_history = []; }
            if (!row.price_history.length) row.price_history = null;
        } else if (history && rawHistory && row.price_history === '[]') {
            row.price_history = null;
        }
        return decorateCardRow(row);
    }).sort((a, b) => b.total_value - a.total_value);
}

/**
 * Attach the derived numbers the UI needs. Value is summed per physical copy so
 * three Lightly Played copies are not valued as three Near Mint ones.
 */
function decorateCardRow(row) {
    const copies = Array.isArray(row.copies) && row.copies.length
        ? row.copies
        // Defensive: a card should always have at least one copy after migration,
        // but never report a card Jack owns as owning zero of it.
        : [{ id: null, condition: row.condition || 'Unknown', grade: '', manual_value: 0, synthetic: true }];

    const unitPrice = Number(row.current_price ?? row.card_current_price ?? 0) || 0;
    const perCopy = copies.map(c => ({ ...c, value: Number(copyValue(unitPrice, c).toFixed(2)) }));
    const totalValue = perCopy.reduce((sum, c) => sum + c.value, 0);

    return {
        ...row,
        copies: perCopy,
        quantity: perCopy.length,
        unit_price: unitPrice,
        total_value: Number(totalValue.toFixed(2)),
        // Two different facts, and conflating them is what put a card the app
        // had read perfectly into a queue for a person.
        //
        // `printing_confirmed` (from the query) is about identification, and
        // drives the retry: an unconfirmed card is re-verified on every refresh
        // so an estimate can become a market price once a database catches up.
        //
        // `needs_review` is what the client displays and means only "no price
        // at all". It is derived from the same `unitPrice` the app shows, so
        // the label can never disagree with the number beside it. An estimate
        // is a value, so a card carrying one is not outstanding — and a card
        // with no price is waiting on a marketplace, never on the user.
        needs_review: !(unitPrice > 0),
        has_mixed_conditions: new Set(perCopy.map(c => c.condition || 'Unknown')).size > 1,
        // Language belongs on screen for anything that is not English: a
        // Japanese Charizard and an English one are different cards worth
        // different money, and the list should not make them look alike.
        language_label: languageLabel(row.language),
        language_badge: languageBadge(row.language),
        is_non_english: isNonEnglish(row.language),
    };
}

async function getCardPriceHistory(cardId, userId) {
    const res = await pool.query(`SELECT price, source, recorded_at FROM price_history WHERE card_id = $1 ORDER BY recorded_at ASC`, [cardId]);
    return res.rows;
}

function getHistoricalReferencePrice(history, days) {
    if (!history?.length) return null;
    const cutoff = Date.now() - (days * 24 * 60 * 60 * 1000);
    let chosen = null;
    for (const point of history) {
        const ts = new Date(point.recorded_at).getTime();
        if (ts <= cutoff) chosen = point;
    }
    return chosen ? Number(chosen.price) : null;
}

function summarizePriceHistory(history) {
    const points = (history || []).map(h => ({
        ...h,
        price: Number(h.price || 0),
        ts: new Date(h.recorded_at).getTime()
    })).filter(h => h.price > 0 && Number.isFinite(h.ts));
    if (!points.length) {
        return {
            latest_price: null,
            points: 0,
            all_time_high: null,
            all_time_low: null,
            first_recorded_at: null,
            last_recorded_at: null,
            prev_24h_price: null,
            prev_7d_price: null,
            prev_30d_price: null
        };
    }
    const latest = points[points.length - 1];
    return {
        latest_price: latest.price,
        points: points.length,
        all_time_high: Math.max(...points.map(p => p.price)),
        all_time_low: Math.min(...points.map(p => p.price)),
        first_recorded_at: points[0].recorded_at,
        last_recorded_at: latest.recorded_at,
        prev_24h_price: getHistoricalReferencePrice(points, 1),
        prev_7d_price: getHistoricalReferencePrice(points, 7),
        prev_30d_price: getHistoricalReferencePrice(points, 30)
    };
}

async function deletePortfolioCard(cardId, userId) {
    // Secure delete
    await pool.query(`DELETE FROM portfolio_cards WHERE id = $1 AND user_id = $2`, [cardId, userId]);
}

/**
 * Portfolio totals derived from the same decorated rows the UI renders, so the
 * header total can never disagree with the sum of the list. Counts distinguish
 * unique printings from physical cards held.
 */
function computePortfolioStats(cards) {
    let totalValue = 0;
    let prevValue = 0;
    let totalCopies = 0;
    let unpriced = 0;
    let needsReview = 0;
    let acquiredCost = 0;
    let unverified = 0;
    let estimatedCards = 0;
    let estimatedValue = 0;
    let confirmedCards = 0;
    let confirmedValue = 0;
    let unverifiedCards = 0;
    let unverifiedValue = 0;
    let withPhoto = 0;
    let withoutPhoto = 0;

    for (const card of cards) {
        totalValue += card.total_value;

        // Solid accounting starts with what is actually evidenced. A card whose
        // printing was confirmed against a database and priced against that
        // printing is a number worth adding up; an estimate is a reasonable
        // guess and belongs in its own column, not folded silently into the
        // headline.
        if (card.unit_price > 0) {
            if (card.price_tier === 'confirmed') {
                confirmedCards++;
                confirmedValue += card.total_value;
            } else if (card.price_tier !== 'estimated') {
                // Priced with no tier at all: the old engine's work, kept
                // visible rather than quietly counted as something it is not.
                unverifiedCards++;
                unverifiedValue += card.total_value;
            }
        }
        // Whether a photograph of the card exists at all — the difference
        // between a card in a binder and a card the app believes in.
        if (card.has_photo) withPhoto++; else withoutPhoto++;
        totalCopies += card.quantity;
        if (!(card.unit_price > 0)) unpriced += card.quantity;
        // Outstanding means "no price", not "unconfirmed printing" — an
        // unconfirmed card is priced as an estimate and counts in the total
        // like any other. Read off the price rather than the flag so a row
        // written before this change cannot report a chore that is already done.
        if (!(card.unit_price > 0)) needsReview++;
        if (card.price_tier === 'estimated') {
            estimatedCards++;
            estimatedValue += card.total_value;
        }
        // Priced, but by the old engine — no confidence or source was recorded.
        if (card.unit_price > 0 && !(Number(card.price_confidence) > 0)) unverified++;

        // Yesterday's value at today's holdings, so a change figure reflects the
        // market moving rather than Jack adding cards.
        const prevUnit = Number(card.prev_day_price || 0);
        prevValue += prevUnit > 0
            ? card.copies.reduce((sum, c) => sum + copyValue(prevUnit, c), 0)
            : card.total_value;

        acquiredCost += card.copies.reduce((sum, c) => sum + (Number(c.acquired_price) || 0), 0);
    }

    return {
        totalCards: cards.length,
        totalCopies,
        duplicateCards: cards.filter(c => c.quantity > 1).length,
        unpricedCopies: unpriced,
        unverifiedPrices: unverified,
        needsReview,
        // How much of the total rests on estimates rather than confirmed
        // printings. Shown in the app so a headline figure is never read as
        // more certain than it is.
        estimatedCards,
        estimatedValue: Number(estimatedValue.toFixed(2)),
        // The figure that can be stood behind: every card confirmed to a
        // printing and priced against it. Shown as the headline, with the
        // estimates beside it rather than inside it.
        confirmedCards,
        confirmedValue: Number(confirmedValue.toFixed(2)),
        unverifiedCards,
        unverifiedValue: Number(unverifiedValue.toFixed(2)),
        cardsWithPhoto: withPhoto,
        cardsWithoutPhoto: withoutPhoto,
        totalValue: Number(totalValue.toFixed(2)),
        prevValue: Number(prevValue.toFixed(2)),
        acquiredCost: Number(acquiredCost.toFixed(2)),
    };
}

// ═══════════════════════════════════════════════════════════════
//  TCGDEX IMAGE LOOKUP (free, no API key)
// ═══════════════════════════════════════════════════════════════

/**
 * Artwork for one card — or nothing.
 *
 * This used to end with "fallback: use first result with image", which meant a
 * search for a Tyrunt numbered 070 could return the artwork of a Tyrunt
 * numbered 044/086. That picture then went into image_url, and because the app
 * shows artwork in preference to the photo you took, the card in your
 * collection was illustrated by a different card entirely.
 *
 * A picture of the wrong card is worse than no picture at all: it is a claim,
 * made confidently, that this is what you own. So the number has to agree, or
 * nothing comes back.
 */
async function fetchCardImageFromTCGdex(cardName, cardSet, cardNumber, lang = 'en') {
    try {
        const searchName = encodeURIComponent(cardName.trim());
        const resp = await axios.get(`https://api.tcgdex.net/v2/${lang}/cards?name=${searchName}`, {
            timeout: 10000,
            headers: { 'Accept': 'application/json' }
        });
        const results = resp.data;
        if (!Array.isArray(results) || results.length === 0) return null;

        // A card number is only unique inside its set — there is a card
        // numbered 93 in dozens of them — so the number alone cannot pick a
        // printing, however specific it looks. What identifies one is the whole
        // printed fraction: 093/132 means card 93 of a set that holds 132, and
        // a set's official count is exactly that denominator.
        //
        // Establishing it costs one detail lookup per candidate, which is why
        // the search is narrowed to plausible ones first and capped.
        const printed = parseCardNumber(cardNumber || '');
        const shortlist = results
            .filter(r => r.image)
            .filter(r => !printed.number
                || String(r.localId ?? '').trim().replace(/^0+/, '') === printed.number)
            .slice(0, ARTWORK_CANDIDATE_LIMIT);
        if (!shortlist.length) return null;

        const detailed = [];
        for (const candidate of shortlist) {
            try {
                const detail = await axios.get(`https://api.tcgdex.net/v2/${lang}/cards/${candidate.id}`, {
                    timeout: 8000,
                    headers: { 'Accept': 'application/json' }
                });
                detailed.push({
                    localId: detail.data.localId ?? candidate.localId,
                    setName: detail.data.set?.name || '',
                    setOfficialCount: Number(detail.data.set?.cardCount?.official) || 0,
                    image: candidate.image,
                });
            } catch { /* a candidate we cannot describe cannot be matched */ }
        }

        // No fallback. If the printed evidence did not pick exactly one card
        // out, we do not know which of these printings is in your hand, and
        // guessing produces a sharp, confident picture of somebody else's card.
        const picked = chooseArtwork(detailed, printed, cardSet);
        return picked ? picked.candidate.image + '/high.webp' : null;
    } catch (err) {
        console.error(`  [TCGdex] Error looking up "${cardName}":`, err.message);
        return null;
    }
}

/**
 * Look one card up in TCGdex.
 *
 * TCGdex publishes each language separately at /v2/{lang}/, which makes it the
 * one source here that can confirm a Japanese, Korean or Chinese printing at
 * all — the Pokémon TCG API is English-only. A non-English card is therefore
 * searched in its own language, under its own printed name, and only falls
 * back to English if that finds nothing.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.strict] rethrow transport failures instead of
 *   returning null. A pricing lookup has to be able to tell "TCGdex has no
 *   listing for this card" from "TCGdex never answered"; an image lookup does
 *   not care.
 * @param {string} [opts.lang] TCGdex language code, e.g. "ja", "zh-cn".
 * @param {string} [opts.fallbackName] name to retry with in English when the
 *   localised search comes back empty.
 */
async function fetchTCGdexCard(cardName, cardSet, cardNumber, opts = {}) {
    // Historically this took a positional `strict` boolean.
    const { strict = false, lang = 'en', fallbackName = '' } =
        typeof opts === 'boolean' ? { strict: opts } : opts;
    if (!cardName) return null;
    try {
        const attempts = [{ lang, name: cardName }];
        if (lang !== 'en' && fallbackName && fallbackName !== cardName) {
            attempts.push({ lang: 'en', name: fallbackName });
        }

        let results = [];
        let activeLang = lang;
        for (const attempt of attempts) {
            const searchName = encodeURIComponent(attempt.name.trim());
            const resp = await axios.get(`https://api.tcgdex.net/v2/${attempt.lang}/cards?name=${searchName}`, {
                timeout: 10000,
                headers: { 'Accept': 'application/json' }
            });
            noteSource('tcgdex', { ok: true, status: resp.status, message: 'OK' });
            const found = Array.isArray(resp.data) ? resp.data : [];
            if (found.length) { results = found; activeLang = attempt.lang; break; }
        }
        if (!results.length) return null;

        const normalizedSet = normalizeText(cardSet);
        const normalizedNumber = normalizeCardNumber(cardNumber);

        const detailCache = new Map();
        const loadDetail = async (candidate) => {
            if (!candidate?.id) return null;
            if (detailCache.has(candidate.id)) return detailCache.get(candidate.id);
            try {
                const detail = await axios.get(`https://api.tcgdex.net/v2/${activeLang}/cards/${candidate.id}`, {
                    timeout: 10000,
                    headers: { 'Accept': 'application/json' }
                });
                const data = detail.data ? { ...detail.data, tcgdexLang: activeLang } : null;
                detailCache.set(candidate.id, data);
                return data;
            } catch {
                detailCache.set(candidate.id, null);
                return null;
            }
        };

        if (normalizedNumber) {
            for (const candidate of results) {
                const localId = normalizeCardNumber(candidate.localId);
                if (localId === normalizedNumber) {
                    const detail = await loadDetail(candidate);
                    if (!normalizedSet || normalizeText(detail?.set?.name) === normalizedSet) return detail;
                }
            }
        }

        if (normalizedSet) {
            for (const candidate of results) {
                const detail = await loadDetail(candidate);
                const candidateSet = normalizeText(detail?.set?.name);
                if (candidateSet && (candidateSet === normalizedSet || candidateSet.includes(normalizedSet) || normalizedSet.includes(candidateSet))) {
                    return detail;
                }
            }
        }

        const firstDetail = await loadDetail(results[0]);
        return firstDetail;
    } catch (err) {
        const failure = describeAxiosError(err, { usesKey: false });
        noteSource('tcgdex', failure);
        console.error(`  [TCGdex] Error looking up market card "${cardName}": ${failure.message}`);
        if (strict) throw err;
        return null;
    }
}

// Look up official high-res image from Pokemon TCG API (fallback)
async function fetchCardImageFromPokemonTCG(cardName, cardSet, cardNumber) {
    if (!cardName) return null;
    try {
        const headers = { 'Accept': 'application/json' };
        if (POKEMON_TCG_KEY) headers['X-Api-Key'] = POKEMON_TCG_KEY;

        const params = { pageSize: 5 };
        if (cardNumber) {
            const num = cardNumber.split('/')[0].replace(/^0+/, '');
            params.q = `name:"${cardName}" number:"${num}"`;
        } else if (cardSet) {
             params.q = `name:"${cardName}" set.name:"*${cardSet}*"`;
        } else {
            params.q = `name:"${cardName}"`;
        }
        const resp = await axios.get('https://api.pokemontcg.io/v2/cards', { params, headers, timeout: 8000 });
        const results = resp.data?.data || [];
        // Taking results[0] blindly is how a card ends up illustrated by a
        // different printing of the same Pokemon. The printed number decides it,
        // denominator included: a card reading 070/086 did not come from a set
        // of 165, whatever else matches.
        const fits = results.find(c => {
            const m = compareCandidate({ card_name: cardName, card_set: cardSet, card_number: cardNumber }, c);
            return m.name && !m.setSizeConflicts && (m.number || m.setName);
        });
        if (fits) return fits.images?.large || fits.images?.small || null;
    } catch (err) {
        console.error(`  [ImageScrape] Pokemon TCG API Failed for "${cardName}":`, err.message);
    }
    return null;
}

// ═══════════════════════════════════════════════════════════════
//  VISION AI (Gemini)
// ═══════════════════════════════════════════════════════════════

// GEMINI_MODEL is a comma-separated list (a plain var in wrangler.jsonc).
// gemini-2.5-flash is closed to new API projects, and individual free-tier
// models are sometimes "high demand" (503), so a busy, rate-limited or
// retired model hands the call to the next one in the list.
const GEMINI_MODELS = (process.env.GEMINI_MODEL || 'gemini-3.5-flash,gemini-3.8-flash,gemini-flash-latest')
    .split(',').map(m => m.trim()).filter(Boolean);
const GEMINI_FALLBACK_STATUS = /\[(404|429|500|503)\b/;
let geminiModel = null;
if (GEMINI_KEY && GEMINI_KEY !== 'your_gemini_api_key_here') {
    const genAI = new GoogleGenerativeAI(GEMINI_KEY);
    const models = GEMINI_MODELS.map(model => genAI.getGenerativeModel({ model }));
    geminiModel = {
        async generateContent(...args) {
            let lastErr;
            for (let i = 0; i < models.length; i++) {
                try {
                    return await models[i].generateContent(...args);
                } catch (err) {
                    lastErr = err;
                    if (!GEMINI_FALLBACK_STATUS.test(String(err?.message)) || i === models.length - 1) throw err;
                    console.warn(`[Gemini] ${GEMINI_MODELS[i]} unavailable, trying ${GEMINI_MODELS[i + 1]}`);
                }
            }
            throw lastErr;
        },
    };
    console.log(`🤖 Vision AI: ✅ Enabled (${GEMINI_MODELS.join(' → ')})`);
} else {
    console.log('🤖 Vision AI: ❌ Disabled — set the GEMINI_API_KEY secret');
}

/**
 * The model identifies the card; it never prices it. Prices come from the market
 * APIs, because a language model asked for a dollar value will confidently
 * produce a plausible wrong one.
 *
 * The fields that matter most for pricing are the card number and the printing
 * (holo type / 1st edition), since those select the price bucket — hence the
 * emphasis on reading them off the card rather than inferring them.
 */
const CARD_ID_PROMPT = `You are an expert Pokemon TCG card identifier. Identify every physical Pokemon card visible in this image.

MANY OF THESE IMAGES CONTAIN SEVERAL CARDS AT ONCE — a binder page, a grid laid out on a table, a fan of cards. Return one entry for EVERY card you can see, not just the most prominent one. A photo of sixteen cards must return sixteen entries. Work through the image systematically, row by row, so none is skipped. Two cards showing the same Pokemon are two entries, not one.

For each card also return box_2d: the card's bounding box in the image as [ymin, xmin, ymax, xmax], each value 0-1000 relative to the image size. This is what lets each card be cropped out and shown on its own, so give it for every card even when there is only one. Bound the card itself, not the sleeve or the binder pocket around it.

Also return rotation: how far the card must be turned CLOCKWISE, in degrees, to stand upright with its name at the top — one of 0, 90, 180 or 270. Cards photographed on a table are often laid on their side or upside down, and a card cut out of the photo keeps whatever angle it was lying at. Read this from where the name and the text actually are, not from the shape of the box. Use 0 if the card is already upright.

Pokemon cards are printed in English, Japanese, Korean, Simplified Chinese, Traditional Chinese, French, German, Spanish, Italian, Portuguese, Dutch, Polish, Russian, Thai and Indonesian. Read whichever language the card is actually in. Never refuse a card because it is not in English.

Read these directly off the card. Do not infer them from the artwork or from what is typical:
- card_name: the name EXACTLY as printed, in the card's own script. For a Japanese card that means the Japanese name (e.g. "リザードン"), for Simplified Chinese the Chinese name (e.g. "古空棘鱼"). Include suffixes as printed: EX, GX, V, VMAX, VSTAR, ex.
- card_name_en: the SAME Pokemon's official English name (e.g. "リザードン" -> "Charizard", "古空棘鱼" -> "Relicanth", "리자몽" -> "Charizard"). Include the English form of any suffix. For a card already in English, repeat card_name here. This field is what lets the card be looked up, so give your best answer rather than an empty string whenever you can recognise the Pokemon.
- card_number: bottom of the card, exactly as printed, INCLUDING the part after the slash (e.g. "4/102", "093/132", "TG12/TG30", "014/131"). The number after the slash is how the set is identified, so never drop it. If the card genuinely has no slash, give what is printed ("SWSH045", "PROMO").
- set_code: the short code printed near the number if there is one (e.g. "csb6C", "sv8a", "SV3", "S12a"). Japanese, Chinese and Korean cards carry this and it identifies the set far more reliably than a name. Use "" if none is printed.
- card_set: the set name. Use the set symbol, the set code and the number's denominator. If you cannot identify the set with confidence, use "" — an empty set name costs nothing, because the card number's denominator identifies the set on its own. A wrong guess is worse than no guess.
- Printing. This is critical and is decided by the foil pattern:
  * "Reverse Holo" - the card BORDER/background is foiled but the artwork is not.
  * "Holofoil" - the ARTWORK BOX is foiled.
  * "Cosmos Holo" - starry/cosmos foil pattern.
  * "Non-Holo" - no foil anywhere.
  If the foil pattern is not clearly visible, use "Unknown" rather than guessing.
- 1st Edition: true ONLY if the "1st Edition" stamp is actually visible on the card.
- language: which language the card is printed in, from the script and the text. Be precise between "Chinese (Simplified)" and "Chinese (Traditional)". Only say "English" if the card really is English.
- year: copyright year from the bottom of the card.
- Condition, from visible edge wear, surface scratches, whitening and centering.

Rules:
- Never invent a name, set or number. An empty string is always better than a guess.
- card_name_en is the one exception: an English name you are confident of from recognising the Pokemon is wanted even though it is not printed on the card. If you cannot tell which Pokemon it is, use "".
- Ignore binder pages, sleeves, pack art, background objects and anything that is not a physical card.
- If a card is blurry, cropped, or obstructed, either omit it or give it a low confidence.
- Confidence reflects how clearly you could READ the card, not how sure you are the card exists.
- Do not estimate any monetary value. Prices are looked up separately.

Return ONLY valid JSON (no markdown fences):
{
  "cards": [{
    "box_2d": [ymin, xmin, ymax, xmax],
    "rotation": 0,
    "card_name": "name exactly as printed, in its own script",
    "card_name_en": "official English name of the same Pokemon",
    "card_set": "Set name or empty string",
    "set_code": "printed set code or empty string",
    "card_number": "e.g. 4/102",
    "rarity": "Common|Uncommon|Rare|Rare Holo|Rare Ultra|Secret Rare|Illustration Rare|Promo|Unknown",
    "condition_estimate": "Mint|Near Mint|Lightly Played|Moderately Played|Heavily Played|Damaged|Unknown",
    "is_holographic": true/false,
    "holo_type": "Holofoil|Reverse Holo|Non-Holo|Cosmos Holo|Unknown",
    "year": 1999,
    "language": "English|Japanese|Korean|Chinese (Simplified)|Chinese (Traditional)|French|German|Spanish|Italian|Portuguese|Dutch|Polish|Russian|Thai|Indonesian",
    "is_first_edition": true/false,
    "confidence": 0.0 to 1.0,
    "notes": "Identifying features, visible damage, or what was unreadable"
  }],
  "is_pokemon_card": true/false
}`;

function parseAiJson(text) {
    try {
        const cleaned = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
        return JSON.parse(cleaned);
    } catch {
        const m = text.match(/\{[\s\S]*\}/);
        if (m) try { return JSON.parse(m[0]); } catch { }
        console.error(`  [parseAiJson] Failed to parse: ${text.substring(0, 100)}...`);
        return null;
    }
}

function pickBestPokemonCardCandidate(card, candidates) {
    let bestCandidate = null;
    let bestScore = -1;
    for (const candidate of candidates || []) {
        const score = scorePokemonCardCandidate(card, candidate);
        if (score > bestScore) {
            bestCandidate = candidate;
            bestScore = score;
        }
    }
    return { bestCandidate, bestScore };
}

function hasDistinctVariantEvidence(card) {
    return Boolean(normalizeCardNumber(card?.card_number)) || Boolean(normalizeText(card?.card_set));
}

/**
 * Health of each external source, so a failure can be reported as what it
 * actually is. Without this, a rate limit, an outage and "this card genuinely
 * isn't in the database" all surfaced identically as "no card detected".
 */
const sourceHealth = new Map();

function noteSource(name, outcome) {
    sourceHealth.set(name, { ...outcome, at: new Date().toISOString() });
}

/**
 * Signatures of an outbound-network policy refusing the request, rather than
 * the API refusing it. Both arrive as a 403, and telling them apart matters:
 * one is fixed by a new key, the other by an egress rule, and reporting the
 * wrong one sends you off rotating a key that was never the problem.
 */
const NETWORK_BLOCK_PATTERNS = [
    /host not permitted/i,
    /request rejected/i,
    /tunneling socket could not be established/i,
    /blocked by .*(policy|firewall|proxy)/i,
    /forbidden by (proxy|gateway)/i,
];

function looksLikeNetworkBlock(err) {
    const body = err?.response?.data;
    const text = typeof body === 'string' ? body : '';
    const haystack = `${text} ${err?.message || ''}`;
    // A real API answers 403 with JSON and its own headers; a proxy answers
    // with a short plaintext refusal and almost nothing else.
    return NETWORK_BLOCK_PATTERNS.some(p => p.test(haystack));
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.usesKey] whether this source authenticates at all.
 *   TCGdex needs no key, so "check the API key" is meaningless advice for it.
 */
function describeAxiosError(err, { usesKey = true } = {}) {
    const status = err?.response?.status;

    if (looksLikeNetworkBlock(err)) {
        return {
            ok: false, status, kind: 'blocked',
            message: 'Blocked before it left this server — an outbound network rule, not an API key',
        };
    }
    if (status === 429) return { ok: false, status, kind: 'rate_limited', message: 'Rate limited' };
    if (status === 401 || status === 403) {
        return {
            ok: false, status, kind: 'auth',
            message: usesKey ? 'Rejected — check the API key' : `Refused the request (HTTP ${status})`,
        };
    }
    if (status) return { ok: false, status, kind: 'http', message: `HTTP ${status}` };
    if (err?.code === 'ECONNABORTED' || /timeout/i.test(err?.message || '')) return { ok: false, kind: 'timeout', message: 'Timed out' };
    return { ok: false, kind: 'network', message: err?.message || 'Unreachable' };
}

/** Which sources authenticate, for the message above. */
const SOURCE_USES_KEY = {
    pokemontcg: true,   // optional, but a key is what raises the rate limit
    tcgdex: false,
    scrydex: true,
    justtcg: true,
    fx: false,
};

/**
 * A collector that cannot reach its source must say so rather than return an
 * empty list. Silently treating an outage as "this card has no listings" is
 * what made "Re-price" report `not_found` while every source was blocked —
 * indistinguishable, to the person holding the card, from doing nothing.
 */
class SourceUnavailable extends Error {
    constructor(failure) {
        super(failure.message);
        this.failure = failure;
    }
}

export function sourceHealthSnapshot() {
    return Object.fromEntries(sourceHealth);
}

/**
 * How long to stop calling a source that has just told us to back off.
 *
 * The keyless tier of the Pokémon TCG API rate limits hard, and once it starts
 * returning 429 every further request extends the penalty. Verifying a scanned
 * card and then pricing it both consult that API, so without this a rate limit
 * hit twice per card and stayed hit — which is what made card analysis appear
 * to be simply broken.
 */
const COOLDOWN_MS = { rate_limited: 60 * 1000, auth: 5 * 60 * 1000 };

/** How much longer this source is being left alone, in ms. 0 if it is fine. */
function sourceCooldownRemaining(name) {
    const health = sourceHealth.get(name);
    if (!health || health.ok) return 0;
    const window = COOLDOWN_MS[health.kind];
    if (!window) return 0;
    return Math.max(0, window - (Date.now() - new Date(health.at).getTime()));
}

/**
 * Candidate lookups are memoised briefly. Identifying a scanned card and then
 * pricing it both need the same candidates, and without this they each ran the
 * query set again — doubling the API calls for no new information.
 */
const candidateCache = new Map();
const CANDIDATE_TTL_MS = 10 * 60 * 1000;

/** Why the most recent candidate lookup for a card came back empty, if it did. */
const lastCandidateErrors = new Map();

/**
 * The name to search an English-language card database with.
 *
 * api.pokemontcg.io carries English printings only, so querying it with the
 * name printed on a Japanese or Chinese card returns nothing no matter how it
 * is spelled. The English name the AI reports alongside the printed one is
 * what makes the lookup possible at all.
 */
function englishSearchName(card) {
    const printed = String(card?.card_name || '').trim();
    const english = String(card?.card_name_en || '').trim();
    if (english && hasMeaningfulCardName(english)) {
        // Prefer the English name whenever the printed one cannot possibly
        // match: a non-Latin script, or a card we know is not English.
        if (hasNonLatinScript(printed) || isNonEnglish(card?.language) || !printed) return english;
    }
    return printed || english;
}

async function fetchPokemonTcgCandidates(card) {
    if (!hasMeaningfulCardName(englishSearchName(card))) return [];

    const cacheKey = buildVariantKey(card);
    const cached = candidateCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < CANDIDATE_TTL_MS) return cached.candidates;

    // Asking again inside the cooldown cannot succeed and only deepens the
    // penalty, so record why we did not ask and return.
    const cooling = sourceCooldownRemaining('pokemontcg');
    if (cooling > 0) {
        const health = sourceHealth.get('pokemontcg');
        lastCandidateErrors.set(cacheKey, {
            ...health,
            // Built from `baseMessage`, never from `message`. This record is
            // handed back to noteSource further up the call chain, so deriving
            // it from the message would make each pass append to the last: one
            // card's explanation ended up reading "Rate limited — waiting 59s
            // before asking again — waiting 57s before asking again —" thirty
            // times over, having accumulated once per card in the refresh.
            baseMessage: health.baseMessage || health.message,
            message: `${health.baseMessage || health.message} — waiting ${Math.ceil(cooling / 1000)}s before asking again`,
        });
        return [];
    }

    const headers = { 'Accept': 'application/json' };
    if (POKEMON_TCG_KEY) headers['X-Api-Key'] = POKEMON_TCG_KEY;

    const safeName = englishSearchName(card).replace(/"/g, '\\"').trim();
    const safeSet = String(card.card_set || '').replace(/"/g, '\\"').trim();
    const { number: normalizedNumber, printedTotal } = parseCardNumber(card.card_number);
    // A non-English card's set name comes from a different print run and will
    // not exist in an English database, so searching by it wastes a request.
    const setIsSearchable = Boolean(safeSet) && !isNonEnglish(card.language);

    // Most specific first, and specificity is measured in printed evidence.
    // "093/132" pins the set to one of 132 cards, which is a far tighter filter
    // than a set name the model guessed from a symbol — and unlike the guess it
    // cannot be wrong. The loop stops at the first query that answers, because
    // the rate limit is the binding constraint on a large collection.
    const queries = [];
    if (safeName && normalizedNumber && printedTotal) queries.push(`name:"${safeName}" number:"${normalizedNumber}" set.printedTotal:${printedTotal}`);
    if (safeName && normalizedNumber) queries.push(`name:"${safeName}" number:"${normalizedNumber}"`);
    if (safeName && setIsSearchable && normalizedNumber) queries.push(`name:"${safeName}" set.name:"${safeSet}" number:"${normalizedNumber}"`);
    if (safeName && setIsSearchable) queries.push(`name:"${safeName}" set.name:"${safeSet}"`);
    if (safeName) queries.push(`name:"${safeName}"`);

    const unique = new Map();
    let lastError = null;

    for (const q of queries) {
        try {
            const resp = await axios.get('https://api.pokemontcg.io/v2/cards', {
                params: { q, pageSize: 15 },
                headers,
                timeout: 12000,
            });
            const results = resp.data?.data || [];
            for (const result of results) {
                if (result?.id && !unique.has(result.id)) unique.set(result.id, result);
            }
            noteSource('pokemontcg', { ok: true, status: resp.status, message: 'OK' });
            // A query that returned anything has told us what we needed.
            if (unique.size) break;
        } catch (err) {
            lastError = describeAxiosError(err);
            noteSource('pokemontcg', lastError);
            console.error(`  [PokemonTCG] "${card.card_name}" (${q}): ${lastError.message}`);
            // No point trying three more variations of a rate-limited request.
            if (lastError.kind === 'rate_limited' || lastError.kind === 'auth') break;
        }
    }

    const candidates = Array.from(unique.values());
    // A failed lookup is not a fact about the card, so it is never remembered:
    // caching "nothing found" after a rate limit is what made a later re-price
    // fail instantly and silently for the next ten minutes.
    if (candidates.length || !lastError) {
        candidateCache.set(cacheKey, { candidates, ts: Date.now(), error: null });
    }
    lastCandidateErrors.set(cacheKey, lastError);
    return candidates;
}

function candidateLookupError(card) {
    return lastCandidateErrors.get(buildVariantKey(card)) || null;
}

/** Drop any memoised candidates for a card, so the next lookup really goes out. */
function forgetCandidates(card) {
    candidateCache.delete(buildVariantKey(card));
    lastCandidateErrors.delete(buildVariantKey(card));
}

/** Whether the card database is currently answering at all. */
function cardDatabaseReachable() {
    const health = sourceHealth.get('pokemontcg');
    return !health || health.ok === true;
}

/**
 * Confirm a card the AI read against a real card database, and return it in
 * canonical form.
 *
 * Which database depends on the language, and that is not a detail:
 *
 *  - api.pokemontcg.io carries English printings only. Its numbering is the
 *    English numbering. A Japanese Charizard printed 013/102 in a Japanese set
 *    has no relationship to English 4/102, so matching a non-English card
 *    against it would either fail or — worse — succeed against the wrong card
 *    and attach an English-market price to a Japanese printing.
 *  - TCGdex publishes each language separately, with the numbers actually
 *    printed on those cards, so it is the only source that can confirm a
 *    Japanese, Korean or Chinese printing.
 *
 * Whichever one confirms it, the printed name and language are preserved. A
 * card is stored as the thing Jack is holding, not as its English equivalent.
 *
 * @param {(stage:string, payload?:object) => void} [report] scan progress sink
 * @returns {object|null} the canonical card, or null with a reason reported
 */
async function verifyAndCanonicalizeCard(card, report = () => {}) {
    if (!card || !hasMeaningfulCardName(card.card_name || card.card_name_en)) {
        report('verify_failed', { reason: 'unreadable_name', message: 'Could not make out the card name.' });
        return null;
    }
    if (analysisLooksTooWeak(card)) {
        report('verify_failed', { reason: 'weak_read', message: 'The set and number were not legible enough to confirm the printing.' });
        return null;
    }

    if (isNonEnglish(card.language)) {
        report('verifying_language', {
            language: languageLabel(card.language),
            message: `Looking this up as a ${languageLabel(card.language)} printing`,
        });
        return verifyAgainstTcgdex(card, report);
    }
    return verifyAgainstPokemonTcg(card, report);
}

/**
 * Verify, and keep hold of why it failed.
 *
 * The reason is not diagnostic noise: it is the sentence shown beside an
 * estimated price — "Estimated — the closest Chinese (Simplified) match is
 * numbered 051, not 120/105." The verifier already phrases these for a person,
 * so this only stops them being thrown away, which is what used to happen right
 * before the card was filed under "needs review" with no explanation at all.
 */
async function verifyWithReason(card, report = () => {}) {
    let why = '';
    let reason = '';
    const verified = await verifyAndCanonicalizeCard(card, (stage, payload = {}) => {
        if (stage === 'verify_failed' && payload.message) {
            why = payload.message;
            reason = payload.reason || '';
        }
        report(stage, payload);
    });
    return {
        verified,
        why: verified ? '' : asReasonClause(why),
        reason: verified ? '' : reason,
        // Did we actually learn anything about this card?
        //
        // "The closest match is numbered 051, not 120/105" is a finding: the
        // databases were asked and answered, and the answer did not fit. A rate
        // limit or an outage is the opposite — nothing was learned, because
        // nothing was asked. Estimating a price off the second kind is how a
        // Rayquaza VMAX came to be valued at $1,253.94 on the strength of a
        // lookup that never happened.
        answered: verified ? true : !isTransientFailure(reason),
    };
}

/** Failures that say nothing about the card, only about the moment. */
function isTransientFailure(reason) {
    return String(reason || '').startsWith('database_');
}

/** Confirm a non-English printing against TCGdex in its own language. */
async function verifyAgainstTcgdex(card, report) {
    const lang = languageCode(card.language);
    const label = languageLabel(card.language);
    let found = null;
    try {
        found = await fetchTCGdexCard(card.card_name, card.card_set, card.card_number, {
            lang,
            fallbackName: card.card_name_en || '',
            strict: true,
        });
    } catch (err) {
        const failure = describeAxiosError(err);
        report('verify_failed', {
            reason: `database_${failure.kind}`,
            message: `The ${label} card database could not answer — ${failure.message}.`,
        });
        return null;
    }

    if (!found) {
        report('verify_failed', {
            reason: 'no_match',
            message: `No ${label} card matched "${card.card_name}" ${card.card_number || ''}`.trim() + '.',
        });
        return null;
    }

    // The printed number is the one strong signal here: TCGdex's localId is
    // what is on the card, in that language's own numbering.
    const printed = normalizeCardNumber(card.card_number);
    const theirs = normalizeCardNumber(found.localId);
    if (printed && theirs && printed !== theirs) {
        report('verify_failed', {
            reason: 'number_mismatch',
            message: `Closest ${label} match is numbered ${found.localId}, not ${card.card_number}.`,
        });
        return null;
    }

    if (!namesMatchExactly(card, found.name)) {
        report('verify_failed', {
            reason: 'low_match',
            message: `The closest ${label} match was "${found.name}", which is not close enough to trust.`,
        });
        return null;
    }

    return {
        ...card,
        // Kept as printed. This is a Japanese/Chinese/Korean card and storing
        // it under its English name would misrepresent what Jack owns.
        card_name: card.card_name || found.name,
        card_name_en: card.card_name_en || '',
        card_set: found.set?.name || card.card_set || '',
        card_number: card.card_number || found.localId || '',
        rarity: found.rarity || card.rarity || 'Unknown',
        year: card.year || 0,
        language: normalizeLanguage(card.language),
        image_url: found.image ? `${found.image}/high.webp` : '',
        tcgplayer_url: '',
        cardmarket_url: '',
        verified_source: `tcgdex_${found.tcgdexLang || lang}`,
        types: serializeTypes(typesFromCard(found)),
        confidence: Math.max(Number(card.confidence) || 0, printed && theirs ? 0.95 : 0.85),
    };
}

/** Confirm an English printing against the Pokémon TCG API. */
async function verifyAgainstPokemonTcg(card, report) {
    const candidates = await fetchPokemonTcgCandidates(card);
    if (!candidates.length) {
        const failure = candidateLookupError(card);
        report('verify_failed', failure
            ? { reason: `database_${failure.kind}`, message: `The card database could not answer — ${failure.message}.` }
            : { reason: 'no_match', message: 'No card in the database matched that name, set and number.' });
        return null;
    }
    report('candidates', { count: candidates.length });

    /**
     * Resolve, rather than refuse.
     *
     * This used to bail out whenever more than one printing shared a name,
     * handing the card to a person to sort out. But "several Pikachus exist" is
     * not ambiguity — the card in your hand says which one it is. Ranking the
     * candidates against the printed number and set size decides it; the only
     * genuine ambiguity is a tie between two candidates that fit the printed
     * evidence equally well, which is rare and is the one case still refused.
     */
    const ranked = candidates
        .map(c => ({ candidate: c, score: scorePokemonCardCandidate(card, c), match: compareCandidate(card, c) }))
        .sort((a, b) => b.score - a.score);

    const best = ranked[0];
    const runnerUp = ranked[1];

    if (best && runnerUp && best.score === runnerUp.score && isLikelyVerifiedMatch(best.score, best.candidate, card)) {
        // Two printings fit everything printed on the card equally well. Prefer
        // the earlier release, which is the original printing; a reprint that
        // genuinely cannot be told apart from it is close enough in identity
        // that pricing the original is the better answer than pricing nothing.
        const date = (r) => r.candidate?.set?.releaseDate || '9999';
        if (date(best) !== date(runnerUp)) {
            ranked.sort((a, b) => (b.score - a.score) || (date(a) < date(b) ? -1 : 1));
        }
    }

    const bestCandidate = ranked[0]?.candidate || null;
    const bestScore = ranked[0]?.score ?? -1;

    if (!bestCandidate || !isLikelyVerifiedMatch(bestScore, bestCandidate, card)) {
        const printed = parseCardNumber(card.card_number);
        const closest = ranked[0];
        let message = 'The closest database match was not close enough to trust.';

        // Say what specifically did not line up. "Could not confirm" with no
        // detail is what made this feel like a chore with no way to finish it.
        if (closest) {
            const m = closest.match;
            if (m.setSizeConflicts) {
                const theirTotal = Number(closest.candidate?.set?.printedTotal) || Number(closest.candidate?.set?.total) || 0;
                message = `Card reads ${card.card_number}, but the closest match is from a set of ${theirTotal} cards. Re-scan with the number in frame.`;
            } else if (!m.name) {
                message = `No card named "${card.card_name}" in the database — the name may have been misread.`;
            } else if (!m.number && printed.number) {
                message = `Found ${closest.candidate?.name} but nothing numbered ${card.card_number}. The number may have been misread.`;
            }
        }
        report('verify_failed', { reason: 'low_match', message });
        return null;
    }

    return {
        ...card,
        card_name: bestCandidate.name || card.card_name,
        card_name_en: bestCandidate.name || card.card_name_en || '',
        card_set: bestCandidate.set?.name || card.card_set || '',
        card_number: bestCandidate.number || card.card_number || '',
        rarity: bestCandidate.rarity || card.rarity || 'Unknown',
        year: parseInt((bestCandidate.set?.releaseDate || '').slice(0, 4), 10) || card.year || 0,
        language: 'english',
        image_url: bestCandidate.images?.large || bestCandidate.images?.small || '',
        tcgplayer_url: bestCandidate.tcgplayer?.url || '',
        cardmarket_url: bestCandidate.cardmarket?.url || '',
        verified_source: 'pokemontcg',
        types: serializeTypes(typesFromCard(bestCandidate)),
        // Pricing is deliberately NOT taken from this candidate. It runs through
        // lookupMarketPrice so a scanned card and a refreshed card are priced by
        // exactly the same rules.
        confidence: Math.max(Number(card.confidence) || 0, bestScore >= 10 ? 0.98 : bestScore >= 8 ? 0.92 : 0.85)
    };
}

function analysisLooksTooWeak(card) {
    const confidence = Number(card?.confidence) || 0;
    const hasNumber = Boolean(normalizeCardNumber(card?.card_number));
    const hasSet = Boolean(normalizeText(card?.card_set));
    return confidence < 0.65 || (!hasNumber && !hasSet);
}

const GEMINI_SUPPORTED_TYPES = new Set([
    'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif'
]);

/**
 * Image sizes. These used to be produced here with sharp; on Workers the
 * browser produces them before upload (public/worker-tools.js), at exactly
 * these sizes and qualities, and the server only checks what it was sent:
 *
 *   AI copy       ≤1280 px long edge, JPEG q0.88  — sent to Gemini, not stored
 *   stored photo  ≤700×980, JPEG q0.80            — the card sheet, re-reads
 *   grid thumb    ≤220×308, JPEG q0.72            — the collection grid
 *
 * Multi-card photos are cut into single cards in the browser too, from the
 * box_2d coordinates Gemini returns, using the same geometry as
 * lib/card-crop.js (boxToRegion + uprightRotation).
 */
const AI_IMAGE_MAX_EDGE = 1280;
const AI_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const GRID_THUMB_EDGE = 220;
const STORED_PHOTO_EDGE = 700;

function dataUrlToBuffer(dataUrl) {
    const m = /^data:([^;]+);base64,(.+)$/s.exec(String(dataUrl || ''));
    if (!m) return null;
    try {
        const buf = Buffer.from(m[2], 'base64');
        return buf.length ? buf : null;
    } catch {
        return null;
    }
}

/**
 * Classify a recognition failure. The Gemini SDK throws plain Errors rather
 * than HTTP errors, so the status has to be read out of the message — but a
 * quota error and an unreachable network are different problems for the person
 * holding the card, and reporting both as "no card found" sent them off
 * re-photographing a card that was never the issue.
 */
function describeAiError(err) {
    const message = String(err?.message || 'Unknown error');
    if (/\b429\b|quota|rate.?limit|RESOURCE_EXHAUSTED/i.test(message)) {
        return { kind: 'rate_limited', message: 'Card recognition has hit its rate limit. Wait a minute and scan again.' };
    }
    if (/\b40[13]\b|API.?key|PERMISSION_DENIED|UNAUTHENTICATED/i.test(message)) {
        return { kind: 'auth', message: 'Card recognition rejected our API key — it needs to be renewed in the server settings.' };
    }
    if (/\b50\d\b|UNAVAILABLE|overloaded/i.test(message)) {
        return { kind: 'upstream', message: 'Card recognition is temporarily overloaded. Try again in a moment.' };
    }
    if (/timeout|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|fetch failed|network/i.test(message)) {
        return { kind: 'network', message: 'Could not reach the card recognition service.' };
    }
    if (/SAFETY|blocked/i.test(message)) {
        return { kind: 'blocked', message: 'Card recognition refused to read that image.' };
    }
    return { kind: 'error', message: message.slice(0, 240) };
}

/**
 * @returns {{ok:true, analysis:object} | {ok:false, kind:string, message:string}}
 * Never null: the caller has to be able to tell "the AI saw no card" from
 * "the AI never answered".
 */
async function analyzeImageBuffer(buffer, mimeType) {
    if (!geminiModel) {
        noteSource('gemini', { ok: false, kind: 'not_configured', message: 'GEMINI_API_KEY is not set' });
        return {
            ok: false,
            kind: 'not_configured',
            message: 'Card recognition is not switched on for this server — GEMINI_API_KEY is missing.',
        };
    }
    try {
        const base64Data = buffer.toString('base64');
        const result = await geminiModel.generateContent({
            contents: [{
                role: 'user',
                parts: [
                    { text: CARD_ID_PROMPT },
                    { inlineData: { data: base64Data, mimeType: mimeType } }
                ]
            }],
            generationConfig: {
                responseMimeType: "application/json",
                temperature: 0.1,
            }
        });
        const text = result.response.text();
        const analysis = parseAiJson(text);
        if (!analysis) {
            noteSource('gemini', { ok: false, kind: 'unparseable', message: 'Reply was not valid JSON' });
            return { ok: false, kind: 'unparseable', message: 'Card recognition returned something unreadable. Try that photo again.' };
        }
        noteSource('gemini', { ok: true, message: 'OK' });
        return { ok: true, analysis };
    } catch (err) {
        const failure = describeAiError(err);
        noteSource('gemini', { ok: false, ...failure });
        console.error(`  [Vision Analysis] ${failure.kind}: ${err.message}`);
        return { ok: false, ...failure };
    }
}

// ═══════════════════════════════════════════════════════════════
//  PRICING
// ═══════════════════════════════════════════════════════════════

const priceCache = new Map();
const PRICE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;


function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
// ═══════════════════════════════════════════════════════════════
//  SCRYDEX API (primary price + image source)
// ═══════════════════════════════════════════════════════════════

function scrydexHeaders() {
    const h = { 'Accept': 'application/json' };
    if (SCRYDEX_API_KEY) h['X-Api-Key'] = SCRYDEX_API_KEY;
    if (SCRYDEX_TEAM_ID) h['X-Team-ID'] = SCRYDEX_TEAM_ID;
    return h;
}

async function fetchScrydexCard(cardName, cardSet, cardNumber) {
    try {
        // Build Lucene-style query
        let q = `name:"${cardName}"`;
        if (cardNumber) {
            const num = cardNumber.split('/')[0].replace(/^0+/, '');
            q += ` number:${num}`;
        }
        if (cardSet) {
            // Try matching set name (partial)
            q += ` expansion.name:"${cardSet}"`;
        }

        const url = `https://api.scrydex.com/pokemon/v1/cards?q=${encodeURIComponent(q)}&pageSize=5`;
        const resp = await axios.get(url, { headers: scrydexHeaders(), timeout: 12000 });
        const cards = resp.data?.data || [];
        return cards[0] || null;
    } catch (err) {
        // Try a simpler query if the complex one fails
        try {
            const url = `https://api.scrydex.com/pokemon/v1/cards?q=${encodeURIComponent(`name:"${cardName}"`)}&pageSize=5`;
            const resp = await axios.get(url, { headers: scrydexHeaders(), timeout: 12000 });
            const cards = resp.data?.data || [];
            return cards[0] || null;
        } catch (err2) {
            const failure = describeAxiosError(err2);
            noteSource('scrydex', failure);
            console.error(`  [Scrydex] Error for "${cardName}": ${failure.message}`);
            throw new SourceUnavailable(failure);
        }
    }
}

function extractScrydexPrice(card) {
    if (!card) return null;
    // Scrydex card objects have tcgplayer and/or cardmarket price data embedded
    const p = card.tcgplayer?.prices;
    if (p) {
        const price = p.holofoil?.market
            || p.reverseHolofoil?.market
            || p.normal?.market
            || p['1stEditionHolofoil']?.market
            || p.unlimited?.market
            || p.holofoil?.mid
            || p.normal?.mid
            || null;
        if (price && price > 0) return { price, source: 'scrydex_tcgplayer', url: p.url || card.tcgplayer?.url };
    }
    const cm = card.cardmarket?.prices;
    if (cm) {
        const price = cm.averageSellPrice || cm.trendPrice || cm.avg7 || null;
        if (price && price > 0) return { price, source: 'scrydex_cardmarket', url: card.cardmarket?.url };
    }
    return null;
}

function extractScrydexImage(card) {
    if (!card) return null;
    // Scrydex cards have images.large or images.small
    return card.images?.large || card.images?.small || null;
}

// ═══════════════════════════════════════════════════════════════
//  JUSTTCG API (TCGplayer pricing with condition breakdown)
// ═══════════════════════════════════════════════════════════════

async function fetchJustTCGPrice(cardName, cardSet, cardNumber) {
    if (!JUSTTCG_API_KEY) return null;
    try {
        const q = cardNumber && cardSet
            ? `${cardName} ${cardSet} ${cardNumber}`
            : cardNumber
                ? `${cardName} ${cardNumber}`
                : `${cardName} ${cardSet || ''}`;
        const url = `https://api.justtcg.com/v1/cards?q=${encodeURIComponent(q.trim())}&game=pokemon&condition=NM&limit=5`;
        const resp = await axios.get(url, {
            headers: { 'x-api-key': JUSTTCG_API_KEY },
            timeout: 10000
        });
        const cards = resp.data?.data || [];
        if (!cards.length) return null;

        // Find best matching card
        const needle = normalizeText(cardName);
        const setNeedle = normalizeText(cardSet);
        const numNeedle = normalizeCardNumber(cardNumber);
        let best = cards[0];
        for (const c of cards) {
            const cName = normalizeText(c.name);
            const cSet = normalizeText(c.set_name || c.set || '');
            const cNum = normalizeCardNumber(c.number);
            const isNameMatch = cName === needle || cName.includes(needle);
            const isSetMatch = !setNeedle || (cSet && cSet.includes(setNeedle));
            const isNumMatch = !numNeedle || cNum === numNeedle;

            if (isNameMatch && isSetMatch && isNumMatch) {
                best = c;
                break;
            }
        }

        const variant = best.variants?.find(v => v.condition === 'Near Mint' && v.price > 0)
            || best.variants?.find(v => v.price > 0);
        if (!variant || !variant.price) return null;

        return {
            price: variant.price,
            source: 'justtcg_tcgplayer',
            url: `https://www.tcgplayer.com/product/${best.tcgplayerId}`,
            condition: variant.condition,
            printing: variant.printing
        };
    } catch (err) {
        const failure = describeAxiosError(err);
        noteSource('justtcg', failure);
        console.error(`  [JustTCG] Error for "${cardName}": ${failure.message}`);
        throw new SourceUnavailable(failure);
    }
}

// ═══════════════════════════════════════════════════════════════
//  EBAY — where these cards actually change hands
//
//  Every other source here reports a catalogue price. eBay reports what people
//  are doing. That makes it the most valuable signal available and also the
//  most dangerous: the results for one card mix graded slabs, bulk lots,
//  proxies, sealed product and other languages, and averaging them produces a
//  number with no meaning. lib/ebay-comps.js does the filtering; this part
//  only fetches.
//
//  Sold prices are not obtainable. eBay's Marketplace Insights API is the sole
//  first-party source of completed sales and is a Limited Release closed to new
//  applicants; the Finding API's findCompletedItems was decommissioned in
//  February 2025. What the Browse API does give is live auctions with bids on
//  them, which are real buyers committing real money — the closest thing to
//  sold data we can legitimately reach.
// ═══════════════════════════════════════════════════════════════

let ebayToken = { value: '', expiresAt: 0 };

/**
 * Client-credentials token, cached until shortly before it expires.
 *
 * eBay tokens last two hours and minting one costs a round trip, so a refresh
 * over a large collection would otherwise spend a meaningful fraction of its
 * time re-authenticating.
 */
/**
 * eBay's daily allowance, counted across restarts.
 *
 * Persisted to app_meta rather than held in memory: the free tier restarts
 * whenever the service wakes from a spin-down, and a counter that forgot would
 * let each boot spend the whole allowance again.
 */
const ebayBudget = createBudget({
    limit: EBAY_DAILY_LIMIT,
    load: async (day) => {
        try {
            const r = await pool.query('SELECT value FROM app_meta WHERE key = $1', [`ebay_calls_${day}`]);
            return Number(r.rows[0]?.value) || 0;
        } catch { return 0; }
    },
    save: async (day, used) => {
        try {
            await pool.query(
                `INSERT INTO app_meta (key, value) VALUES ($1, $2)
                 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, applied_at = NOW()`,
                [`ebay_calls_${day}`, String(used)]);
        } catch { /* a lost count is better than a failed price lookup */ }
    },
});

async function ebayAccessToken() {
    if (!EBAY_APP_ID || !EBAY_CERT_ID) return null;
    if (ebayToken.value && Date.now() < ebayToken.expiresAt) return ebayToken.value;

    const basic = Buffer.from(`${EBAY_APP_ID}:${EBAY_CERT_ID}`).toString('base64');
    const resp = await axios.post(
        'https://api.ebay.com/identity/v1/oauth2/token',
        'grant_type=client_credentials&scope=' + encodeURIComponent('https://api.ebay.com/oauth/api_scope'),
        {
            headers: {
                Authorization: `Basic ${basic}`,
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            timeout: 12000,
        },
    );

    const expiresIn = Number(resp.data?.expires_in) || 7200;
    ebayToken = {
        value: resp.data?.access_token || '',
        // A minute of headroom, so a token cannot expire mid-refresh.
        expiresAt: Date.now() + (expiresIn - 60) * 1000,
    };
    noteSource('ebay', { ok: true, message: 'Authenticated' });
    return ebayToken.value;
}

/**
 * Live listings for one search string: both Buy-It-Now and auctions.
 *
 * eBay returns only fixed-price listings unless auctions are asked for
 * explicitly, and auctions are the half we care about most — so both are
 * fetched and merged.
 */
async function fetchEbayListings(card, q, { interactive = false } = {}) {
    const token = await ebayAccessToken();
    if (!token) return null;
    if (!q) return null;

    // Each search costs two calls: fixed-price listings and auctions are
    // separate requests. Checked before spending rather than after, so the
    // allowance cannot go negative mid-refresh.
    if (!(await ebayBudget.canSpend(2, { interactive }))) {
        throw new SourceUnavailable({
            ok: false,
            kind: 'quota',
            message: `eBay's daily allowance of ${EBAY_DAILY_LIMIT} calls is spent — it resets at midnight UTC`,
        });
    }
    await ebayBudget.spend(2);

    const headers = {
        Authorization: `Bearer ${token}`,
        'X-EBAY-C-MARKETPLACE-ID': EBAY_MARKETPLACE,
        Accept: 'application/json',
    };
    // 183454 is Trading Card Singles. Constraining the category removes most of
    // the sealed product and merchandise before the title filters have to.
    const base = {
        q,
        category_ids: '183454',
        limit: 100,
        filter: 'conditionIds:{4000|3000|2750|1000|1500|2000|2500|5000|6000}',
    };

    const [fixed, auctions] = await Promise.allSettled([
        axios.get('https://api.ebay.com/buy/browse/v1/item_summary/search', { params: base, headers, timeout: 15000 }),
        axios.get('https://api.ebay.com/buy/browse/v1/item_summary/search', {
            params: { ...base, filter: 'buyingOptions:{AUCTION}' }, headers, timeout: 15000,
        }),
    ]);

    const listings = [];
    for (const r of [fixed, auctions]) {
        if (r.status === 'fulfilled') listings.push(...(r.value.data?.itemSummaries || []));
    }
    if (fixed.status === 'rejected' && auctions.status === 'rejected') throw fixed.reason;

    noteSource('ebay', { ok: true, message: `${listings.length} listings` });
    // The same item can appear in both responses.
    const unique = new Map();
    for (const item of listings) if (item?.itemId) unique.set(item.itemId, item);
    return [...unique.values()];
}

/**
 * eBay's contribution to a card's price, as quotes the aggregator understands.
 *
 * The condition of the copy is deliberately NOT passed in. eBay comps describe
 * the printing, and lib/identity.js discounts each copy for its own condition
 * afterwards — applying both would discount twice.
 */
async function collectEbayQuotes(card, { interactive = false } = {}) {
    const subject = {
        name: card.card_name_en || card.card_name,
        number: normalizeCardNumber(card.card_number),
        rawNumber: card.card_number || '',
        printedTotal: printedSetTotal(card.card_number),
        setName: card.card_set || '',
        // Printed on the card, unlike the set name, and the only identifier a
        // promo or a brand-new subset has.
        setCode: card.set_code || '',
        language: normalizeLanguage(card.language),
        isFirstEdition: isTruthy(card.is_first_edition),
        // Graded slabs trade in a separate market; only match like with like.
        graded: Boolean(card.graded),
        grade: card.grade || null,
    };

    const queries = buildSearchQueries(subject);
    if (!queries.length) return [];

    // Walk the ladder until something holds.
    //
    // A single query was the whole bug behind "no price found" on a card with
    // 1,415 completed sales: eBay matches title text, sellers write the number
    // in several shapes, and one guess at which shape missed. Each rung is
    // tried in turn and the first that yields a defensible estimate wins, so
    // the common case still costs exactly one round trip.
    //
    // Every listing seen along the way is kept. If no rung produces an estimate
    // on its own, the pooled set gets one last pass with the thin-evidence rule
    // enabled — because two real listings at $8 is a better answer than none.
    let best = null;
    let bestQuery = '';
    const seen = new Map();
    const attempts = [];
    let lastError = null;

    for (const { q, requireNumber, strict } of queries) {
        let listings;
        try {
            listings = await fetchEbayListings(card, q, { interactive });
        } catch (err) {
            lastError = err;
            // A spent allowance is not a per-search failure: every remaining
            // rung would fail identically, so the ladder stops rather than
            // logging the same refusal four times over.
            if (err instanceof SourceUnavailable && err.failure?.kind === 'quota') break;
            attempts.push({ q, error: describeAxiosError(err, { usesKey: true }).message });
            continue;
        }
        if (!listings) return [];

        for (const item of listings) if (item?.itemId) seen.set(item.itemId, item);

        const result = compsFromListings(listings, { ...subject, requireNumber });
        attempts.push({ q, strict, considered: result.considered, accepted: result.accepted, priced: Boolean(result.estimate) });

        if (result.estimate) {
            best = { ...result, strict, query: q };
            bestQuery = q;
            break;
        }
    }

    // Nothing was reachable at all — that is an outage, not a priceless card,
    // and the two must not look alike.
    if (!best && lastError && !seen.size) {
        const failure = describeAxiosError(lastError, { usesKey: true });
        noteSource('ebay', failure);
        throw new SourceUnavailable(failure);
    }

    if (!best && seen.size) {
        const pooled = compsFromListings([...seen.values()], { ...subject, requireNumber: false }, { thin: true });
        if (pooled.estimate) best = { ...pooled, strict: false, query: `${queries.length} searches pooled` };
        else best = pooled;
    }

    if (best) {
        lastEbayWorkings.set(buildVariantKey(card), { ...best, attempts });
    }
    if (!best?.estimate) return [];

    const { estimate } = best;
    const fromBids = estimate.basis === 'auction bids';
    return [{
        price: estimate.price,
        currency: 'USD',
        marketplace: 'ebay',
        source: `ebay_${estimate.basis.replace(/\s+/g, '_')}`,
        variant: '',
        // A bid is a buyer committing to this exact card, which is a stronger
        // claim about the printing than a catalogue lookup makes — but only
        // when the search that found it demanded the printed number. A looser
        // rung found a card by name and set, which is not the same claim.
        variantMatched: fromBids && best.strict === true,
        basis: fromBids ? 'market' : 'listings',
        url: bestQuery ? `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(bestQuery)}` : '',
        samples: estimate.samples,
        // Carried through so the aggregator can discount a price that rests on
        // one or two listings rather than a market.
        thin: Boolean(estimate.thin),
    }];
}

/** The last comp breakdown per card, so the UI can show the workings. */
const lastEbayWorkings = new Map();
export function ebayWorkingsFor(card) {
    return lastEbayWorkings.get(buildVariantKey(card)) || null;
}

// ═══════════════════════════════════════════════════════════════
//  PRICE RESOLUTION
//
//  Every source below is queried in parallel and returns "quotes". A quote is
//  one marketplace's opinion in its own currency. lib/pricing.js normalises,
//  filters and reduces them to a single USD Near Mint price plus the evidence
//  behind it. Nothing here is allowed to invent a price: if no source answers,
//  the card stays unpriced and says so.
// ═══════════════════════════════════════════════════════════════

/** Cache key must include the printing — a reverse holo is not a holo. */
function priceCacheKey(card) {
    return buildVariantKey(card);
}

async function collectPokemonTcgQuotes(card, ctx) {
    const candidates = await fetchPokemonTcgCandidates(card);
    if (!candidates.length) {
        // fetchPokemonTcgCandidates handles its own retries, so the error it
        // recorded is the only evidence left that the request went wrong.
        const failure = candidateLookupError(card);
        if (failure) throw new SourceUnavailable(failure);
        return [];
    }

    // Candidates the card itself refutes are dropped before anything is priced.
    //
    // This matters more now that an unconfirmed card is priced rather than
    // skipped. "Highest score wins" has no floor, so without this a Steelix
    // printed 093/132 could be priced against a different Steelix numbered 93
    // in a 162-card set — the $206 valuation of a card worth cents. A set size
    // that disagrees is proof of a different printing, not a weaker match, and
    // an estimate that used one would make the label a lie: it promises a price
    // based on cards matching the name, number and language.
    const usable = candidates.filter(c => !compareCandidate(card, c).setSizeConflicts);
    if (!usable.length) return [];

    const { bestCandidate } = pickBestPokemonCardCandidate(card, usable);
    if (!bestCandidate) return [];
    return quotesFromPokemonTcgCandidate(bestCandidate, ctx);
}

async function collectTcgdexQuotes(card, ctx) {
    const tcgdexCard = await fetchTCGdexCard(card.card_name, card.card_set, card.card_number, {
        strict: true,
        lang: languageCode(card.language),
        fallbackName: card.card_name_en || '',
    });
    return quotesFromTcgdexCard(tcgdexCard, ctx);
}

async function collectScrydexQuotes(card, ctx) {
    const scrydexCard = await fetchScrydexCard(card.card_name, card.card_set, card.card_number);
    if (!scrydexCard) return [];
    // Scrydex mirrors the TCGplayer/Cardmarket shapes, so the same extractors apply.
    return quotesFromPokemonTcgCandidate(scrydexCard, ctx)
        .map(q => ({ ...q, source: q.source.replace('pokemontcg', 'scrydex') }));
}

async function collectJustTcgQuotes(card) {
    const result = await fetchJustTCGPrice(card.card_name, card.card_set, card.card_number);
    if (!result?.price) return [];
    return [{
        price: result.price,
        currency: 'USD',
        marketplace: 'tcgplayer',
        source: 'justtcg_tcgplayer',
        variant: result.printing || 'NM',
        // JustTCG is queried at Near Mint but not per-printing, so it is a
        // marketplace-level quote rather than a variant-exact one.
        variantMatched: false,
        url: result.url || '',
    }];
}

/** Human labels for the price sources, for anything the app shows a person. */
const PRICE_SOURCE_LABELS = {
    pokemontcg: 'Pokémon TCG API (TCGplayer + Cardmarket)',
    tcgdex: 'TCGdex',
    scrydex: 'Scrydex',
    justtcg: 'JustTCG',
    ebay: 'eBay (live listings and bids)',
};

/**
 * Resolve one card's market price.
 *
 * `onSource` is called as each source is asked and again as it answers, so a
 * scan or a re-price can show which marketplaces are being consulted instead of
 * a spinner. The returned object carries the same information as `sources`, so
 * a caller that only wants the outcome does not have to listen.
 */
async function lookupMarketPrice(card, { onSource, fresh = false, interactive = false, verified } = {}) {
    if (!card?.card_name) return null;

    const key = priceCacheKey(card);
    if (fresh) {
        priceCache.delete(key);
        forgetCandidates(card);
    }
    const cached = priceCache.get(key);
    if (cached && Date.now() - cached.ts < PRICE_CACHE_TTL_MS) {
        const { ts, ...rest } = cached;
        return { ...rest, cached: true };
    }

    // Whether the printing was ever confirmed is evidence about the price,
    // not just a label on it: a pool of listings that matched nothing, for a
    // card nobody could place, is not about this card at all.
    const ctx = { ...priceContextFor(card), verified };
    const nonEnglish = isNonEnglish(card.language);
    const langLabel = languageLabel(card.language);

    // A price is only a price for the printing it was quoted on. The Pokémon
    // TCG API and JustTCG both index the English TCGplayer catalogue, so their
    // numbers describe the English card — applying one to a Japanese or Chinese
    // printing would be a confident, plausible, wrong answer, which is worse
    // than no answer. Those sources are therefore not consulted at all for a
    // non-English card; TCGdex is, because it is queried in that language.
    const collectors = [
        {
            name: 'pokemontcg',
            configured: !nonEnglish,
            reason: nonEnglish ? `English-only catalogue — cannot price a ${langLabel} printing` : '',
            run: () => collectPokemonTcgQuotes(card, ctx),
        },
        { name: 'tcgdex', configured: true, run: () => collectTcgdexQuotes(card, ctx) },
        {
            name: 'ebay',
            configured: Boolean(EBAY_APP_ID && EBAY_CERT_ID),
            reason: 'no eBay credentials — set EBAY_APP_ID and EBAY_CERT_ID',
            run: () => collectEbayQuotes(card, { interactive }),
        },
        {
            name: 'scrydex',
            configured: Boolean(SCRYDEX_API_KEY && SCRYDEX_TEAM_ID) && !nonEnglish,
            reason: !SCRYDEX_API_KEY || !SCRYDEX_TEAM_ID ? 'no API key'
                : `English-only catalogue — cannot price a ${langLabel} printing`,
            run: () => collectScrydexQuotes(card, ctx),
        },
        {
            name: 'justtcg',
            configured: Boolean(JUSTTCG_API_KEY) && !nonEnglish,
            reason: !JUSTTCG_API_KEY ? 'no API key'
                : `English-only catalogue — cannot price a ${langLabel} printing`,
            run: () => collectJustTcgQuotes(card),
        },
    ];

    const sources = [];
    const report = (entry) => {
        sources.push(entry);
        try { onSource?.(entry); } catch { /* a listener must never break a lookup */ }
    };

    for (const { name, configured, reason } of collectors) {
        try {
            onSource?.({
                name, label: PRICE_SOURCE_LABELS[name] || name,
                state: configured ? 'asking' : 'skipped',
                reason: configured ? '' : (reason || 'not available'),
            });
        } catch { /* ignore */ }
    }

    const settled = await Promise.allSettled(collectors.map(async ({ name, configured, reason, run }) => {
        const label = PRICE_SOURCE_LABELS[name] || name;
        if (!configured) {
            report({ name, label, state: 'skipped', quotes: 0, reason: reason || 'not available' });
            return [];
        }
        const startedAt = Date.now();
        try {
            const quotes = await run();
            report({ name, label, state: quotes.length ? 'answered' : 'empty', quotes: quotes.length, ms: Date.now() - startedAt });
            return quotes;
        } catch (err) {
            const failure = err instanceof SourceUnavailable
                ? err.failure
                : describeAxiosError(err, { usesKey: SOURCE_USES_KEY[name] !== false });
            noteSource(name, failure);
            report({ name, label, state: 'failed', quotes: 0, ms: Date.now() - startedAt, reason: failure.message, kind: failure.kind });
            console.error(`  [Pricing] ${name} failed for "${card.card_name}":`, err.message);
            return [];
        }
    }));

    const quotes = settled.flatMap(r => (r.status === 'fulfilled' ? r.value : []));
    const result = await aggregateQuotes(quotes, { axios, context: ctx });
    const asked = sources.filter(s => s.state !== 'skipped');
    const allAskedFailed = asked.length > 0 && asked.every(s => s.state === 'failed');

    if (!result) {
        console.log(`  [Pricing] No usable quote for "${card.card_name}" (${quotes.length} raw quotes)`);
        const empty = {
            price: 0,
            source: allAskedFailed ? 'sources_unavailable' : 'not_found',
            url: '',
            confidence: 0,
            allSourcePrices: {},
            quotesSeen: quotes.length,
            quotesUsed: 0,
            sources,
            sourcesUnavailable: allAskedFailed,
        };
        // A price of zero because every source was down is not a fact about the
        // card, so it is not cached — otherwise the next six hours of re-prices
        // would answer instantly with the same nothing.
        if (!allAskedFailed) priceCache.set(key, { ...empty, ts: Date.now() });
        return empty;
    }
    result.sources = sources;
    result.sourcesUnavailable = false;

    console.log(
        `  [Pricing] "${card.card_name}" ${ctx.printing}${ctx.isFirstEdition ? '/1st' : ''} → ` +
        `$${result.price.toFixed(2)} via ${result.source} ` +
        `(${result.quotesUsed}/${result.quotesSeen} quotes, confidence ${result.confidence})`
    );

    priceCache.set(key, { ...result, ts: Date.now() });
    return result;
}

/**
 * Price a card and say how far to trust the answer.
 *
 * This is the only way anything should ask for a price. `lookupMarketPrice`
 * knows what the marketplaces said; it does not know how sure we are that they
 * were asked about the right card. That second question used to be answered by
 * not calling it at all when the printing was unconfirmed, which is why cards
 * the app had read perfectly showed no value and were parked in a review queue.
 *
 * Now every identifiable card gets a number, carrying the tier and the sentence
 * that explains it. Nobody is asked to confirm anything.
 */
async function priceCard(card, { verified, why = '', answered = true, onSource, fresh = false, interactive = false } = {}) {
    const market = await lookupMarketPrice(card, { onSource, fresh, interactive, verified });
    const price = Number(market?.price) || 0;

    // When there is no price the reason worth showing is why the lookup came
    // back empty, not why verification fell short — the user cannot act on the
    // latter and it would read as though the card is unpriceable.
    const tier = tierFor({
        verified,
        price,
        answered,
        why: price > 0 ? why : (market?.sourcesUnavailable ? 'no price source could be reached' : why),
    });

    // An unconfirmed card whose databases could not be reached is reported as
    // having no price, whatever a marketplace happened to say. The figure is
    // dropped rather than shown, because a number nothing corroborates is worse
    // than an admission — this is what put four-figure cards in the collection
    // total on the back of lookups that never completed.
    if (!(price > 0) || tier.unreached) {
        return {
            ...(market || {}),
            price: 0,
            tier: tier.tier,
            tierLabel: tier.label,
            explanation: tier.unreached ? tier.explanation : explainNoPrice(market),
            unreached: Boolean(tier.unreached),
        };
    }

    return {
        ...market,
        tier: tier.tier,
        tierLabel: tier.label,
        explanation: tier.explanation,
        // Two uncertainties, both in the number the user sees: how well the
        // sources agreed, and whether they were asked about the right card.
        confidence: scaleConfidence(market.confidence, tier.tier),
        sourceConfidence: market.confidence,
    };
}

/**
 * Say why a card has no price, naming the sources rather than the outcome.
 *
 * "No marketplace quotes a price for this card yet" is true and useless. It
 * reads as a fact about the card when it is usually a fact about the server:
 * a card printed in 2026 will not be in any free catalogue for months, and eBay
 * — the one source that lists it the day it exists — is skipped entirely when
 * no credentials are configured. Somebody looking at that message has no way to
 * know the only source that could have helped was never asked.
 */
function explainNoPrice(market) {
    const sources = market?.sources || [];
    if (!sources.length) return 'No price yet — no price source was reached.';

    const label = (s) => (s.label || s.name).replace(/\s*\(.*\)$/, '');
    /** "a", "a and b", "a, b and c" — a list a person would actually write. */
    const listOf = (names) => names.length <= 1
        ? (names[0] || '')
        : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    const missingKeys = sources.filter(s => s.state === 'skipped' && /credential|API key|no key/i.test(s.reason || ''));
    const failed = sources.filter(s => s.state === 'failed');
    const empty = sources.filter(s => s.state === 'empty' || s.state === 'answered');

    // The actionable case first: a source that could have answered was never
    // asked, because the server is missing its keys.
    if (missingKeys.length) {
        const names = listOf(missingKeys.map(label));
        return `No price yet — ${names} ${missingKeys.length === 1 ? 'was' : 'were'} not asked, because `
            + `${missingKeys.length === 1 ? 'its' : 'their'} credentials are not configured on the server. `
            + `${empty.length ? `The ${empty.length} source${empty.length === 1 ? '' : 's'} that were asked have no listing for this printing. ` : ''}`
            + 'A card this new is often only on eBay.';
    }

    if (failed.length && !empty.length) {
        return `No price yet — every source failed to answer (${listOf(failed.map(label))}). The app will try again.`;
    }

    const asked = sources.filter(s => s.state !== 'skipped').map(label);
    if (asked.length) {
        return `No price yet — ${listOf(asked)} ${asked.length === 1 ? 'has' : 'have'} no listing for this exact printing. `
            + 'The app tries again on every refresh.';
    }
    return 'No price yet — no price source was available to ask.';
}

/**
 * Save a price only when it is at least as trustworthy as the one already
 * stored, so a refresh that happens to miss verification cannot quietly
 * downgrade a card that was priced correctly yesterday.
 */
async function storePriceIfBetter(cardId, priced, existingTier) {
    if (!(priced?.price > 0)) return false;
    if (!shouldReplace(existingTier, priced.tier)) return false;
    await insertPricePoint(cardId, priced.price, priced.source || 'market', priced.url || '');
    await updatePortfolioCardMarketData(cardId, priced);
    return true;
}

// ═══════════════════════════════════════════════════════════════
//  LIVE EVENTS
// ═══════════════════════════════════════════════════════════════
//
// Same event shapes as the Express app's SSE broadcast. They now travel with
// the request that produced them — streamed when the client asked for a
// stream, otherwise in the X-App-Events header — see compat/events.js.

function broadcast(event) {
    emitEvent(event);
}

function broadcastActivity(type, message, data = null) {
    broadcast({ type: 'activity', activityType: type, message, data, timestamp: new Date().toISOString() });
}

/**
 * Progress for one scan, tagged with the client's scan id so concurrent scans
 * never interleave in one panel.
 */
function scanReporter(scanId) {
    if (!scanId) return () => {};
    let seq = 0;
    return (stage, payload = {}) => {
        broadcast({ type: 'scan_progress', scanId, seq: ++seq, stage, at: Date.now(), ...payload });
    };
}

// ═══════════════════════════════════════════════════════════════
//  RESUMABLE STEPS
// ═══════════════════════════════════════════════════════════════
//
// The Express app ran long jobs (full price refresh, re-check, artwork sweep,
// add-a-list) as background loops after answering. A free-plan Worker can do
// neither: 50 outbound requests per invocation, ~30 s of waitUntil, 10 ms CPU.
// So each job is a resumable step: it processes items until its outbound
// budget is nearly spent, records where it stopped, and says whether there is
// more. The browser (for buttons) or GitHub Actions (for the daily refresh)
// calls the step again until it reports done.

/** Do not start another item once this many outbound requests are spent. */
const STEP_START_BUDGET = 12;
/** Nor once a step has run this long (wall clock). */
const STEP_WALL_MS = 20 * 1000;

function stepHasRoom() {
    return subrequestsUsed() <= STEP_START_BUDGET && elapsedMs() < STEP_WALL_MS;
}

function stepBudgetSpent() {
    // compat/context.js refuses fetches past its hard limit; once there,
    // anything a lookup reported as "unreachable" may just be our own budget.
    return subrequestsUsed() >= 46;
}

// Between cards the Express app paced itself (700 ms with a key, 2.5 s
// without) to stay under the Pokémon TCG API's rate limit. Steps are spaced
// by the caller's round trip; within a step a shorter pause is enough.
const REFRESH_PACE_MS = POKEMON_TCG_KEY ? 250 : 1200;

/**
 * Pause between cards. A rate-limit cooldown longer than a few seconds is not
 * slept through inside a step; the step stops and the caller retries later.
 * @returns {Promise<number>} ms the caller should wait before the next step (0 = carry on)
 */
async function pacePriceRequests() {
    const cooling = sourceCooldownRemaining('pokemontcg');
    if (cooling > 5000) {
        broadcastActivity('info', `Rate limited by the card database — pausing ${Math.ceil(cooling / 1000)}s.`);
        return cooling;
    }
    await sleep(cooling > 0 ? cooling : REFRESH_PACE_MS);
    return 0;
}

const REFRESH_EVERY_DAYS = Math.max(0.25, Number(process.env.PRICE_REFRESH_DAYS) || 1);
const REFRESH_EVERY_MS = REFRESH_EVERY_DAYS * 24 * 60 * 60 * 1000;
const LAST_REFRESH_KEY = 'last_full_refresh';
const REFRESH_PASS_KEY = 'refresh_pass';
/** A step holds the pass for this long, so two callers never price the same card. */
const REFRESH_LEASE_MS = 45 * 1000;

async function getMeta(key) {
    const res = await pool.query('SELECT value FROM app_meta WHERE key = $1', [key]);
    return res.rows[0]?.value ?? null;
}

async function setMeta(key, value) {
    await pool.query(`
        INSERT INTO app_meta (key, value, applied_at) VALUES ($1, $2, NOW())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, applied_at = NOW()
    `, [key, String(value)]);
}

async function getLastRefreshAt() {
    try {
        const ts = Number(await getMeta(LAST_REFRESH_KEY));
        return Number.isFinite(ts) ? ts : 0;
    } catch {
        return 0;
    }
}

async function setLastRefreshAt(ts) {
    await setMeta(LAST_REFRESH_KEY, String(ts));
}

async function loadRefreshPass() {
    try {
        const raw = await getMeta(REFRESH_PASS_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
}

async function saveRefreshPass(pass) {
    await setMeta(REFRESH_PASS_KEY, JSON.stringify(pass));
}

export async function refreshSchedule() {
    const last = await getLastRefreshAt();
    const dueAt = last ? last + REFRESH_EVERY_MS : 0;
    const pass = await loadRefreshPass();
    const running = Boolean(pass && !pass.finishedAt);
    return {
        everyDays: REFRESH_EVERY_DAYS,
        lastRefreshAt: last || null,
        nextRefreshAt: dueAt || null,
        overdue: Date.now() >= dueAt,
        running,
        progress: running ? { done: pass.done, total: pass.total, updated: pass.updated } : null,
    };
}

const REFRESH_SELECT = `
    SELECT id, card_name, card_name_en, card_set, set_code, card_number, rarity, condition, is_holo,
           is_first_edition, confidence, image_url, artwork_match, year, language, holo_type,
           current_price, needs_review, price_tier, price_explanation, types
    FROM portfolio_cards
    -- A source photo is not a card: never listed, never priced.
    WHERE COALESCE(is_source_photo, 0) = 0
`;

/**
 * Re-price one card: artwork if missing, re-verify if unconfirmed, types if
 * missing, then price and store. This is the loop body of server.js's
 * refreshAllPrices, unchanged.
 * @returns {Promise<{updated?: boolean, unavailable?: boolean, resolved?: boolean, typed?: boolean, cached?: boolean}>}
 */
async function refreshOneCard(card) {
    const out = {};
    // Artwork that is missing or was never matched to the printed number
    // gets another try on every refresh.
    if (!card.image_url || card.image_url.includes('undefined') || card.artwork_match !== MATCH_PRINTED) {
        const art = await resolveArtwork(card);
        if (art.url) await updateCardImageUrl(card.id, art.url, art.match);
    }

    // An unconfirmed printing is re-verified first, so the price can be for
    // the exact card rather than an estimate.
    let subject = card;
    let unverifiedReason = '';
    let databasesAnswered = true;
    if (card.needs_review) {
        forgetCandidates(card);
        const { verified, why, answered } = await verifyWithReason({
            ...card,
            confidence: Math.max(Number(card.confidence) || 0, 0.9),
        });
        if (verified) {
            await applyVerifiedIdentity(card.id, verified);
            subject = { ...card, ...verified, needs_review: 0 };
            out.resolved = true;
            broadcastActivity('info', `Identified ${verified.card_name} (${verified.card_set}) — priced against that exact printing.`);
        } else {
            unverifiedReason = why || 'the exact printing could not be confirmed';
            databasesAnswered = answered;
        }
    }

    if (!subject.types) {
        const types = await backfillTypesIfMissing(subject);
        if (types) { subject = { ...subject, types }; out.typed = true; }
    }

    const result = await priceCard(subject, {
        verified: !subject.needs_review,
        why: unverifiedReason,
        answered: databasesAnswered,
        fresh: true,
    });
    out.cached = Boolean(result?.cached);
    if (result && result.price > 0) {
        if (await storePriceIfBetter(card.id, result, card.price_tier)) {
            out.updated = true;
            broadcastActivity('price_update', `${card.card_name}: $${result.price.toFixed(2)} (${result.tierLabel.toLowerCase()}, ${result.source})`);
        } else {
            await markPriceChecked(card.id);
        }
    } else if (result?.sourcesUnavailable) {
        // Not marked checked: it stays at the front of the queue.
        out.unavailable = true;
    } else {
        await markPriceChecked(card.id);
    }
    return out;
}

/**
 * One step of the full price refresh.
 *
 * A pass starts when the refresh is due (or is forced), covers every card
 * whose last_price_check is older than the pass, and survives across steps
 * in app_meta ('refresh_pass'). Each step prices as many cards as its
 * outbound budget allows — usually one to three.
 *
 * @returns {Promise<{done: boolean, started: boolean, reason?: string, message: string, progress?: object, retryAfterMs?: number}>}
 */
async function refreshPricesStep({ force = false } = {}) {
    let pass = await loadRefreshPass();
    const now = Date.now();

    if (!pass || pass.finishedAt) {
        const last = await getLastRefreshAt();
        if (!force && last && now - last < REFRESH_EVERY_MS) {
            const nextRefreshAt = last + REFRESH_EVERY_MS;
            return {
                done: true, started: false, reason: 'not_due', nextRefreshAt,
                message: `Next refresh due ${new Date(nextRefreshAt).toISOString()}. Pass ?force=1 to run now.`,
            };
        }
        const total = await pool.query(`SELECT COUNT(*) AS n FROM portfolio_cards WHERE COALESCE(is_source_photo, 0) = 0`);
        pass = {
            startedAt: new Date(now).toISOString(),
            total: Number(total.rows[0]?.n) || 0,
            done: 0, updated: 0, unavailable: 0, resolved: 0, typed: 0,
            skip: [],
            leaseUntil: 0,
        };
        console.log('  [PriceRefresh] Starting full price refresh...');
        broadcastActivity('refresh_start', 'Refreshing market prices...');
    } else if (pass.leaseUntil && pass.leaseUntil > now) {
        return {
            done: false, started: false, reason: 'already_running', retryAfterMs: pass.leaseUntil - now,
            message: 'A refresh step is already in progress.',
            progress: { done: pass.done, total: pass.total, updated: pass.updated },
        };
    }

    pass.leaseUntil = now + REFRESH_LEASE_MS;
    await saveRefreshPass(pass);

    let finished = false;
    let stopReason = '';
    let retryAfterMs = 0;
    try {
        const { rows } = await pool.query(`${REFRESH_SELECT}
              AND (last_price_check IS NULL OR last_price_check < $1)
              AND id NOT IN (SELECT value FROM json_each($2))
            ORDER BY COALESCE(needs_review, 0) DESC, last_price_check ASC NULLS FIRST, id ASC
            LIMIT 8
        `, [pass.startedAt, JSON.stringify(pass.skip || [])]);

        if (!rows.length) finished = true;

        let processed = 0;
        for (const card of rows) {
            if (!stepHasRoom()) break;
            let outcome = {};
            try {
                outcome = await refreshOneCard(card);
            } catch (err) {
                if (err?.code === 'SUBREQUEST_LIMIT') break;
                console.error(`  [PriceRefresh] Error for ${card.card_name}:`, err.message);
                await markPriceChecked(card.id).catch(() => {});
            }
            if (outcome.unavailable && stepBudgetSpent()) break;   // our budget, not the source
            processed++;
            pass.done++;
            if (outcome.updated) pass.updated++;
            if (outcome.resolved) pass.resolved++;
            if (outcome.typed) pass.typed++;
            if (outcome.unavailable) {
                pass.unavailable++;
                pass.skip = [...(pass.skip || []), card.id].slice(-50);
            }

            broadcast({
                type: 'refresh_progress',
                done: Math.min(pass.done, pass.total),
                total: pass.total,
                updated: pass.updated,
                card_name: card.card_name,
            });

            // When nothing is answering, stop rather than walking the whole
            // collection marking every card unreachable.
            if (pass.unavailable >= 5) {
                console.error('  [PriceRefresh] Stopping early — no price source is answering.');
                broadcastActivity('error', 'Stopped refreshing: no price source is answering right now.');
                finished = true;
                stopReason = 'sources_unavailable';
                break;
            }

            // eBay's daily allowance: stop the pass where it is; the next
            // pass resumes from the oldest-checked cards.
            const spend = await ebayBudget.state();
            if (spend.exhausted && EBAY_APP_ID && EBAY_CERT_ID) {
                const left = Math.max(0, pass.total - pass.done);
                broadcastActivity('info',
                    `Priced ${pass.updated} card${pass.updated === 1 ? '' : 's'}. eBay's daily allowance is now spent, `
                    + `so the remaining ${left} will be picked up tomorrow — the queue resumes where it stopped.`);
                finished = true;
                stopReason = 'ebay_allowance';
                break;
            }

            if (!outcome.cached) {
                retryAfterMs = await pacePriceRequests();
                if (retryAfterMs) break;
            }
        }
        if (!finished && processed === rows.length && rows.length < 8) {
            // Everything that was pending has been handled.
            const left = await pool.query(`SELECT COUNT(*) AS n FROM portfolio_cards
                WHERE COALESCE(is_source_photo, 0) = 0
                  AND (last_price_check IS NULL OR last_price_check < $1)
                  AND id NOT IN (SELECT value FROM json_each($2))`,
                [pass.startedAt, JSON.stringify(pass.skip || [])]);
            if (!(Number(left.rows[0]?.n) > 0)) finished = true;
        }
    } finally {
        pass.leaseUntil = 0;
        if (finished) pass.finishedAt = new Date().toISOString();
        await saveRefreshPass(pass).catch(() => {});
    }

    if (finished) {
        await setLastRefreshAt(Date.now());
        console.log(`  [PriceRefresh] Complete. Updated ${pass.updated}/${pass.total} cards, identified ${pass.resolved}, typed ${pass.typed}.`);
        broadcastActivity('refresh_complete', [
            `Updated prices for ${pass.updated} card${pass.updated === 1 ? '' : 's'}`,
            pass.resolved ? `identified ${pass.resolved} that had been awaiting review` : '',
            pass.unavailable ? `${pass.unavailable} could not be reached` : '',
        ].filter(Boolean).join('; ') + '.');
        broadcast({ type: 'portfolio_updated' });
    }

    return {
        done: finished,
        started: true,
        reason: stopReason || undefined,
        retryAfterMs: retryAfterMs || undefined,
        progress: {
            done: Math.min(pass.done, pass.total), total: pass.total, updated: pass.updated,
            unavailable: pass.unavailable, resolved: pass.resolved, typed: pass.typed,
        },
        message: finished
            ? `Refresh complete: ${pass.updated} of ${pass.total} card${pass.total === 1 ? '' : 's'} updated.`
            : `Refreshing… ${Math.min(pass.done, pass.total)} of ${pass.total}`,
    };
}

// ═══════════════════════════════════════════════════════════════
//  APP
// ═══════════════════════════════════════════════════════════════

// BUILD_ID is a hash of the files actually being served (index.html,
// script.js, worker-tools.js, styles.css), computed at build time by
// scripts/build-info.mjs — a Worker cannot read its own asset files at
// startup the way server.js hashed them with readFileSync.
// Workers freeze the clock while the module loads (it reads as 1970), so the
// boot time is taken on the first request instead.
let BOOTED_AT = '';
const bootedAt = () => (BOOTED_AT ||= new Date().toISOString());

async function readAsset(path) {
    const assets = currentContext()?.env?.ASSETS;
    if (!assets) throw new Error('ASSETS binding missing');
    const res = await assets.fetch(new Request(`https://assets.local${path}`));
    if (!res.ok) throw new Error(`asset ${path}: ${res.status}`);
    return res.text();
}

/**
 * Serve the app shell with versioned asset URLs, exactly as server.js did,
 * so a browser can never pair new HTML with old JS from its cache.
 */
async function sendIndex(res) {
    try {
        const html = (await readAsset('/index.html'))
            .replace('href="styles.css"', `href="/styles.css?v=${BUILD_ID}"`)
            .replace('src="worker-tools.js"', `src="/worker-tools.js?v=${BUILD_ID}"`)
            .replace('src="script.js"', `src="/script.js?v=${BUILD_ID}"`)
            .replace('</head>', `  <meta name="app-build" content="${BUILD_ID}" />\n</head>`);
        res.setHeader('Content-Type', 'text/html; charset=UTF-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(html);
    } catch (err) {
        console.error('Failed to serve index.html:', err.message);
        res.status(500).send('Application unavailable');
    }
}

/** The service worker, with the build stamped in so every deploy replaces it. */
async function sendServiceWorker(res) {
    try {
        const source = (await readAsset('/sw.js')).replaceAll('__BUILD_ID__', BUILD_ID);
        res.setHeader('Content-Type', 'application/javascript; charset=UTF-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(source);
    } catch (err) {
        res.status(500).send('// service worker unavailable');
    }
}

const app = createApp();

app.get('/api/version', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ build: BUILD_ID, commit: BUILD_COMMIT || null, bootedAt: bootedAt() });
});

// Static files are served by Workers static assets (wrangler.jsonc → assets),
// which handles ETags and compression. Only the two files that need the build
// stamped in come through here; index.ts routes them.
app.get('/', (req, res) => sendIndex(res));
app.get('/index.html', (req, res) => sendIndex(res));
app.get('/sw.js', (req, res) => sendServiceWorker(res));

// ═══════════════════════════════════════════════════════════════
//  AUTH
// ═══════════════════════════════════════════════════════════════

// Single-user app, exactly as before: every request is Jack.
const DEFAULT_USER_ID = 1;
const requireAuth = (req, res, next) => {
    req.user = { id: DEFAULT_USER_ID, username: 'jack' };
    next();
};

/**
 * Actually call every external dependency and report what happened.
 *
 * "The card analysis isn't working" has half a dozen possible causes that all
 * looked identical from the app: no Gemini key, a rejected key, the card
 * database rate limiting us, a network block. This probes each one and names
 * the failure, so the fix is obvious instead of guessed at.
 */
app.get('/api/diagnostics', requireAuth, async (req, res) => {
    const probe = async (name, label, fn, hint) => {
        const started = Date.now();
        try {
            const detail = await fn();
            return { name, label, ok: true, ms: Date.now() - started, detail };
        } catch (err) {
            const info = describeAxiosError(err, { usesKey: SOURCE_USES_KEY[name] !== false });
            return {
                name, label, ok: false, ms: Date.now() - started,
                detail: info.message, kind: info.kind,
                // A request stopped before it left the building is not a
                // credentials problem, and saying "check the key" would send
                // you to rotate one that was working fine.
                hint: info.kind === 'blocked'
                    ? 'This host is being refused by an outbound network rule. Allow it in the platform\'s egress settings — no key change will help.'
                    : hint,
            };
        }
    };

    const checks = await Promise.all([
        probe('database', 'Collection database', async () => {
            const r = await pool.query('SELECT COUNT(*)::int AS c FROM portfolio_cards');
            return `${r.rows[0].c} cards stored`;
        }, 'Check the D1 binding (DB) in wrangler.jsonc'),

        probe('gemini', 'Card recognition (Gemini)', async () => {
            if (!geminiModel) throw new Error('No GEMINI_API_KEY set — scanning is disabled');
            const result = await geminiModel.generateContent('Reply with the single word: ready');
            const text = (result.response.text() || '').trim().slice(0, 40);
            return text ? `Responding — "${text}"` : 'Responded but returned nothing';
        }, 'Set GEMINI_API_KEY, and check the key is enabled for the Gemini API'),

        probe('pokemontcg', 'Card database (Pokémon TCG API)', async () => {
            const headers = { Accept: 'application/json' };
            if (POKEMON_TCG_KEY) headers['X-Api-Key'] = POKEMON_TCG_KEY;
            const r = await axios.get('https://api.pokemontcg.io/v2/cards', {
                params: { q: 'name:"Charizard" number:"4"', pageSize: 1 }, headers, timeout: 12000,
            });
            const hit = r.data?.data?.[0];
            return hit ? `Found ${hit.name} (${hit.set?.name})${POKEMON_TCG_KEY ? '' : ' — no API key, rate limited'}`
                       : 'Reachable but returned no results';
        }, POKEMON_TCG_KEY
            ? 'A key is set. If this is rejected, the key is wrong or revoked — get a new one at https://pokemontcg.io'
            : 'Set POKEMON_TCG_KEY — without one this API rate limits quickly and every lookup fails'),

        probe('tcgdex', 'Card prices (TCGdex)', async () => {
            const r = await axios.get('https://api.tcgdex.net/v2/en/cards', {
                params: { name: 'Charizard' }, timeout: 12000,
            });
            return `${(r.data || []).length} results`;
        }, 'No key needed — a failure here means outbound network is blocked'),

        probe('fx', 'Exchange rate (EUR→USD)', async () => {
            const rate = await getUsdPerEur(axios);
            const status = fxStatus();
            return status.live ? `${rate} USD/EUR (live)` : `${rate} USD/EUR (fallback — live rate unavailable)`;
        }, 'Only affects Cardmarket prices'),
    ]);

    if (SCRYDEX_API_KEY && SCRYDEX_TEAM_ID) {
        checks.push(await probe('scrydex', 'Card prices (Scrydex)', async () => {
            const r = await axios.get('https://api.scrydex.com/pokemon/v1/cards', {
                params: { q: 'name:"Charizard"', pageSize: 1 }, headers: scrydexHeaders(), timeout: 12000,
            });
            return `${(r.data?.data || []).length} results`;
        }, 'Check SCRYDEX_API_KEY and SCRYDEX_TEAM_ID'));
    }
    if (EBAY_APP_ID && EBAY_CERT_ID) {
        checks.push(await probe('ebay', 'Live market (eBay)', async () => {
            const token = await ebayAccessToken();
            if (!token) throw new Error('Credentials were rejected');
            const r = await axios.get('https://api.ebay.com/buy/browse/v1/item_summary/search', {
                params: { q: 'pokemon charizard 4/102', category_ids: '183454', limit: 5 },
                headers: { Authorization: `Bearer ${token}`, 'X-EBAY-C-MARKETPLACE-ID': EBAY_MARKETPLACE },
                timeout: 12000,
            });
            return `${r.data?.total ?? 0} listings found for a test card`;
        }, 'Check EBAY_APP_ID and EBAY_CERT_ID are the PRODUCTION keyset, not sandbox'));
    }
    if (JUSTTCG_API_KEY) {
        checks.push(await probe('justtcg', 'Card prices (JustTCG)', async () => {
            const r = await axios.get('https://api.justtcg.com/v1/cards', {
                params: { q: 'Charizard', game: 'pokemon', limit: 1 },
                headers: { 'x-api-key': JUSTTCG_API_KEY }, timeout: 12000,
            });
            return `${(r.data?.data || []).length} results`;
        }, 'Check JUSTTCG_API_KEY'));
    }

    const scanningWorks = checks.find(c => c.name === 'gemini')?.ok === true;
    const pricingWorks = checks.some(c => ['pokemontcg', 'tcgdex', 'scrydex', 'justtcg'].includes(c.name) && c.ok);

    res.setHeader('Cache-Control', 'no-store');
    res.json({
        build: BUILD_ID,
        checks,
        summary: {
            scanning: scanningWorks ? 'working' : 'broken',
            pricing: pricingWorks ? 'working' : 'broken',
        },
        recentSourceActivity: sourceHealthSnapshot(),
    });
});


app.get('/api/auth/me', (req, res) => {
    res.json({ username: 'jack' });
});

// ── Portfolio API ──

const PORTFOLIO_CACHE_MS = 60 * 60 * 1000;
/** D1 rows max out at 2 MB; a larger payload is simply rebuilt each time. */
const PAYLOAD_CACHE_MAX_BYTES = 1_900_000;

app.get('/api/portfolio', requireAuth, async (req, res) => {
    try {
        // collection_rev moves on every write to the three tables this payload
        // is built from (triggers in 0001_init.sql). While it stands still the
        // serialized payload is served from one D1 row instead of re-running
        // the per-card history queries — D1's free plan counts rows read.
        // Entries also expire after an hour, because the "price a day / week
        // / month ago" comparisons move with the clock even when nothing is
        // written.
        const rev = await pool.query("SELECT value FROM app_meta WHERE key = 'collection_rev'");
        const stamp = `${req.user.id}:${rev.rows[0]?.value || '0'}`;
        const etag = `"p-${stamp.replace(/[^0-9a-z:-]/gi, '')}-${BUILD_ID}"`;

        const cached = await pool.query(
            `SELECT body FROM payload_cache WHERE key = $1 AND rev = $2 AND created_at > $3`,
            [`portfolio:${req.user.id}`, stamp, new Date(Date.now() - PORTFOLIO_CACHE_MS).toISOString()]);
        res.setHeader('Cache-Control', 'private, no-cache');
        res.setHeader('ETag', etag);
        if (cached.rows.length) {
            res.setHeader('X-Cache', 'HIT');
            if (req.headers['if-none-match'] === etag) return res.status(304).end();
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            return res.end(cached.rows[0].body);
        }

        const cards = await getAllPortfolioCards(req.user.id, { rawHistory: true });
        const stats = computePortfolioStats(cards);

        // Splice each card's price_history JSON text in as-is (see
        // getAllPortfolioCards): a placeholder string per card, serialised
        // once, then replaced with the raw JSON.
        const histories = [];
        for (const card of cards) {
            if (typeof card.price_history === 'string') {
                histories.push(card.price_history);
                card.price_history = `\u0000H${histories.length - 1}\u0000`;
            }
        }
        const body = JSON.stringify({ cards, stats, pricing: { fx: fxStatus(), conditions: CONDITIONS } })
            .replace(/"\\u0000H(\d+)\\u0000"/g, (_, i) => histories[Number(i)]);

        if (body.length < PAYLOAD_CACHE_MAX_BYTES) {
            await pool.query(`
                INSERT INTO payload_cache (key, rev, body, created_at) VALUES ($1, $2, $3, NOW())
                ON CONFLICT (key) DO UPDATE SET rev = EXCLUDED.rev, body = EXCLUDED.body, created_at = EXCLUDED.created_at
            `, [`portfolio:${req.user.id}`, stamp, body]).catch((err) => console.error('payload cache:', err.message));
        }
        res.setHeader('X-Cache', 'MISS');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(body);
    } catch (err) {
        console.error('Portfolio fetch error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Get price history for a single card
app.get('/api/portfolio/:id/history', requireAuth, async (req, res) => {
    try {
        const history = await getCardPriceHistory(parseInt(req.params.id), req.user.id);
        const summary = summarizePriceHistory(history);
        res.json({ history, summary });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get card image (base64 fallback for cards without image_url)
/**
 * Where one card came from, and whether anything of Jack's is behind it.
 *
 * This exists because of a question the app could not answer: "I don't think I
 * own that card — did I upload that image?" Nothing on screen distinguished a
 * card photographed in the room from a card the app inferred and then
 * illustrated with stock artwork downloaded from a database. The two looked
 * identical, so a wrong entry was indistinguishable from a right one.
 *
 * They are different things and this says which:
 *
 *   picture_shown  what the tile and sheet display. `database` means official
 *                  artwork fetched from api.pokemontcg.io or tcgdex.net — a
 *                  picture of the card, not a picture of YOUR card.
 *   scan_photo     whether a photograph taken during a scan is on file. This is
 *                  the only evidence the physical card was ever in front of a
 *                  camera. `false` means it was never scanned.
 *   from_spread    the id of the multi-card photo it was extracted from, if it
 *                  came out of one rather than a scan of its own.
 */
app.get('/api/portfolio/:id/provenance', requireAuth, async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT pc.id, pc.card_name, pc.card_set, pc.card_number, pc.added_at,
                   pc.image_url, pc.verified_source, pc.source_photo_id, pc.confidence,
                   pc.price_tier, pc.price_source,
                   (pc.image_data IS NOT NULL AND pc.image_data <> '') AS card_photo,
                   (SELECT COUNT(*)::int FROM card_copies cc
                     WHERE cc.card_id = pc.id AND cc.image_data <> '') AS copy_photos,
                   (SELECT MIN(cc.created_at) FROM card_copies cc WHERE cc.card_id = pc.id) AS first_copy_at
            FROM portfolio_cards pc
            WHERE pc.id = $1 AND pc.user_id = $2
        `, [parseInt(req.params.id, 10), req.user.id]);

        if (!rows.length) return res.status(404).json({ error: 'Card not found' });
        const r = rows[0];
        const hasScanPhoto = Boolean(r.card_photo) || r.copy_photos > 0;

        // Which host the artwork came from, named rather than implied — the
        // point of the answer is that it is somebody else's picture.
        let artworkFrom = '';
        if (r.image_url) {
            if (/pokemontcg\.io/i.test(r.image_url)) artworkFrom = 'the Pokémon TCG database (images.pokemontcg.io)';
            else if (/tcgdex/i.test(r.image_url)) artworkFrom = 'TCGdex (assets.tcgdex.net)';
            else artworkFrom = new URL(r.image_url).host;
        }

        res.json({
            success: true,
            id: r.id,
            card_name: r.card_name,
            added_at: r.added_at,
            first_seen_at: r.first_copy_at || r.added_at,
            picture_shown: r.image_url ? 'database' : (hasScanPhoto ? 'your photo' : 'none'),
            artwork_url: r.image_url || '',
            artwork_from: artworkFrom,
            scan_photo: hasScanPhoto,
            scan_photo_count: (r.card_photo ? 1 : 0) + r.copy_photos,
            from_spread: r.source_photo_id || null,
            identified_by: r.verified_source || '',
            read_confidence: Number(r.confidence) || 0,
            price_tier: r.price_tier || '',
            price_source: r.price_source || '',
        });
    } catch (err) {
        console.error('Provenance error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Photos are BLOB rows in D1 (photos.js). The card row holds "photo:<id>"
// references; these routes resolve them and serve the bytes with an ETag and
// long-lived caching, as server.js did.

app.get('/api/portfolio/:id/thumb.jpg', requireAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const r = await pool.query('SELECT thumb_data, image_data FROM portfolio_cards WHERE id = $1', [id]);
        if (!r.rows.length) return res.status(404).json({ error: 'No image' });
        // A card with no grid thumbnail falls back to its full photo.
        const ref = r.rows[0].thumb_data || r.rows[0].image_data;
        if (!ref) return res.status(404).json({ error: 'No image' });
        return servePhoto(req, res, ref);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/portfolio/:id/photo.jpg', requireAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const r = await pool.query('SELECT image_data FROM portfolio_cards WHERE id = $1', [id]);
        if (!r.rows.length || !r.rows[0].image_data) return res.status(404).json({ error: 'No image' });
        return servePhoto(req, res, r.rows[0].image_data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** A copy's own photo (new: the photo audit shows these as images by URL). */
app.get('/api/portfolio/copies/:copyId/photo.jpg', requireAuth, async (req, res) => {
    try {
        const r = await pool.query(`
            SELECT cc.image_data FROM card_copies cc JOIN portfolio_cards pc ON pc.id = cc.card_id
            WHERE cc.id = $1 AND pc.user_id = $2`, [parseInt(req.params.copyId, 10), req.user.id]);
        if (!r.rows.length || !r.rows[0].image_data) return res.status(404).json({ error: 'No image' });
        return servePhoto(req, res, r.rows[0].image_data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Legacy JSON endpoint: the photo as a data URL. Kept for API compatibility.
app.get('/api/portfolio/:id/image', requireAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const result = await pool.query('SELECT image_data FROM portfolio_cards WHERE id = $1', [id]);
        if (!result.rows.length || !result.rows[0].image_data) {
            return res.status(404).json({ error: 'No image' });
        }
        const ref = result.rows[0].image_data;
        const photoId = photoIdFromRef(ref);
        if (photoId) {
            const meta = await pool.query('SELECT etag FROM photos WHERE id = $1', [photoId]);
            const etag = meta.rows[0]?.etag;
            if (etag) {
                res.setHeader('ETag', etag);
                res.setHeader('Cache-Control', 'private, max-age=604800');
                if (req.headers['if-none-match'] === etag) return res.status(304).end();
            }
        }
        const loaded = await loadPhotoBytes(ref);
        if (!loaded) return res.status(404).json({ error: 'No image' });
        res.json({ image_data: `data:${loaded.mime || 'image/jpeg'};base64,${Buffer.from(loaded.bytes).toString('base64')}` });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Delete a card (its copies and price history cascade; photo bytes nothing
// else references are collected by trigger).
app.delete('/api/portfolio/:id', requireAuth, async (req, res) => {
    try {
        await deletePortfolioCard(parseInt(req.params.id), req.user.id);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * Correct a card's identity and immediately re-price it.
 *
 * Editing printing fields (holo type, 1st edition, language) matters as much as
 * the name: they are what selects the price bucket. The previous version called
 * updatePortfolioCardMarketData with an empty object, which zeroed the price
 * instead of refreshing it.
 */
app.post('/api/portfolio/:id/edit', requireAuth, express.json(), async (req, res) => {
    const cardId = parseInt(req.params.id, 10);
    try {
        const current = await pool.query('SELECT * FROM portfolio_cards WHERE id = $1 AND user_id = $2', [cardId, req.user.id]);
        if (!current.rows.length) return res.status(404).json({ error: 'Card not found' });
        const before = current.rows[0];

        const merged = {
            card_name: req.body.card_name ?? before.card_name,
            card_name_en: req.body.card_name_en ?? before.card_name_en ?? '',
            card_set: req.body.card_set ?? before.card_set,
            set_code: req.body.set_code ?? before.set_code ?? '',
            card_number: req.body.card_number ?? before.card_number,
            holo_type: req.body.holo_type ?? before.holo_type,
            language: normalizeLanguage(req.body.language ?? before.language),
            rarity: req.body.rarity ?? before.rarity,
            is_first_edition: req.body.is_first_edition !== undefined
                ? (req.body.is_first_edition ? 1 : 0)
                : before.is_first_edition,
            is_holo: req.body.is_holo !== undefined ? (req.body.is_holo ? 1 : 0) : before.is_holo,
        };
        const variantKey = buildVariantKey(merged);
        const identityChanged = variantKey !== before.variant_key;

        await pool.query(`
            UPDATE portfolio_cards
            SET card_name = $2, card_name_en = $3, card_set = $4, set_code = $5,
                card_number = $6, holo_type = $7,
                language = $8, rarity = $9, is_first_edition = $10, is_holo = $11,
                -- needs_review is not cleared here, only by a successful
                -- re-verify below. An edit is a claim about the card, not a
                -- confirmation of it, and the retry that would eventually turn
                -- an estimate into a market price hangs off this flag.
                variant_key = $12, last_price_check = NULL
            WHERE id = $1 AND user_id = $13
        `, [
            cardId, merged.card_name, merged.card_name_en, merged.card_set, merged.set_code,
            merged.card_number, merged.holo_type,
            merged.language, merged.rarity, merged.is_first_edition, merged.is_holo,
            variantKey, req.user.id,
        ]);

        // The price and its history belong to the old printing. A typo fix in a
        // set name leaves the identity alone and keeps both; a genuine change of
        // printing invalidates them, and carrying the old figure forward is how
        // a card came to show a confident price for something it is not.
        if (identityChanged) {
            await pool.query('DELETE FROM price_history WHERE card_id = $1', [cardId]);
            await clearStalePrice(cardId);
        }

        // The correction is honoured as given and the card is re-verified
        // against it, because a confirmed printing is worth far more than an
        // estimate. Failing to confirm no longer costs the card its price
        // though — someone who has just typed in the right set and number
        // should not be told their correction produced nothing.
        forgetCandidates(merged);
        const { verified, why, answered } = await verifyWithReason({ ...merged, confidence: 0.95 });
        let priceNote = '';

        const subject = verified ? { ...merged, ...verified } : merged;
        if (verified) {
            await applyVerifiedIdentity(cardId, verified);
        } else {
            // Set explicitly rather than left alone: a card edited into a
            // printing that cannot be confirmed is unconfirmed now, even if it
            // was confirmed a moment ago, and the refresh should keep trying.
            await pool.query('UPDATE portfolio_cards SET needs_review = 1 WHERE id = $1', [cardId]);
        }

        const market = await priceCard(subject, {
            verified: Boolean(verified),
            why: why || 'the exact printing could not be confirmed',
            answered,
            fresh: true,
            interactive: true,
        });

        if (market?.price > 0) {
            await insertPricePoint(cardId, market.price, market.source, market.url || '');
            await updatePortfolioCardMarketData(cardId, market);
            priceNote = verified
                ? `Confirmed and priced at $${market.price.toFixed(2)}.`
                : `Saved your correction and priced at $${market.price.toFixed(2)}. ${market.explanation}`;
        } else {
            await markPriceChecked(cardId);
            priceNote = verified
                ? 'Confirmed, but no marketplace quotes a price for this printing.'
                : 'Saved your correction, but no marketplace quotes a price for this card yet. It will be tried again on the next refresh.';
        }

        const after = await pool.query('SELECT current_price, price_source, price_confidence, needs_review FROM portfolio_cards WHERE id = $1', [cardId]);
        const row = after.rows[0] || {};

        broadcast({ type: 'portfolio_updated' });
        res.json({
            success: true,
            identityChanged,
            confirmed: Boolean(verified),
            message: priceNote,
            price: Number(row.current_price) || 0,
            source: row.price_source || 'not_found',
            confidence: Number(row.price_confidence) || 0,
        });
    } catch (err) {
        console.error('Edit error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ── Copies (duplicates) ──

app.get('/api/portfolio/:id/copies', requireAuth, async (req, res) => {
    try {
        res.json({ copies: await getCardCopies(parseInt(req.params.id, 10)) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** Record another physical copy of a card already held. */
app.post('/api/portfolio/:id/copies', requireAuth, express.json(), async (req, res) => {
    const cardId = parseInt(req.params.id, 10);
    try {
        const owned = await pool.query('SELECT id FROM portfolio_cards WHERE id = $1 AND user_id = $2', [cardId, req.user.id]);
        if (!owned.rows.length) return res.status(404).json({ error: 'Card not found' });

        await addCardCopy(cardId, req.body || {});
        const copies = await getCardCopies(cardId);
        broadcast({ type: 'portfolio_updated' });
        res.json({ success: true, copies, quantity: copies.length });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch('/api/portfolio/copies/:copyId', requireAuth, express.json(), async (req, res) => {
    const copyId = parseInt(req.params.copyId, 10);
    try {
        const owned = await pool.query(
            `SELECT cc.id, cc.card_id FROM card_copies cc
             JOIN portfolio_cards pc ON pc.id = cc.card_id
             WHERE cc.id = $1 AND pc.user_id = $2`,
            [copyId, req.user.id]
        );
        if (!owned.rows.length) return res.status(404).json({ error: 'Copy not found' });

        const b = req.body || {};
        await pool.query(`
            UPDATE card_copies
            SET condition      = COALESCE($2, condition),
                grade          = COALESCE($3, grade),
                grader         = COALESCE($4, grader),
                manual_value   = COALESCE($5, manual_value),
                acquired_price = COALESCE($6, acquired_price),
                notes          = COALESCE($7, notes)
            WHERE id = $1
        `, [
            copyId,
            b.condition !== undefined ? canonicalCondition(b.condition) : null,
            b.grade !== undefined ? String(b.grade) : null,
            b.grader !== undefined ? String(b.grader) : null,
            b.manual_value !== undefined ? Number(b.manual_value) || 0 : null,
            b.acquired_price !== undefined ? Number(b.acquired_price) || 0 : null,
            b.notes !== undefined ? String(b.notes) : null,
        ]);

        const copies = await getCardCopies(owned.rows[0].card_id);
        broadcast({ type: 'portfolio_updated' });
        res.json({ success: true, copies, quantity: copies.length });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * Remove one physical copy. Removing the last copy removes the card itself —
 * owning zero of something is not a holding.
 */
app.delete('/api/portfolio/copies/:copyId', requireAuth, async (req, res) => {
    const copyId = parseInt(req.params.copyId, 10);
    try {
        const owned = await pool.query(
            `SELECT cc.id, cc.card_id FROM card_copies cc
             JOIN portfolio_cards pc ON pc.id = cc.card_id
             WHERE cc.id = $1 AND pc.user_id = $2`,
            [copyId, req.user.id]
        );
        if (!owned.rows.length) return res.status(404).json({ error: 'Copy not found' });
        const cardId = owned.rows[0].card_id;

        await pool.query('DELETE FROM card_copies WHERE id = $1', [copyId]);
        const remaining = await getCardCopies(cardId);
        if (!remaining.length) {
            await deletePortfolioCard(cardId, req.user.id);
        }
        broadcast({ type: 'portfolio_updated' });
        res.json({ success: true, quantity: remaining.length, cardRemoved: remaining.length === 0 });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── Duplicate consolidation ──

/**
 * Cards added before the copies model exist as separate rows. This reports what
 * would be merged; nothing is changed until POST /merge-duplicates is called.
 */
app.get('/api/portfolio/duplicates', requireAuth, async (req, res) => {
    try {
        res.json({ groups: await findDuplicateGroups(req.user.id) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/portfolio/merge-duplicates', requireAuth, express.json(), async (req, res) => {
    try {
        if (req.body?.confirm !== true) {
            return res.status(400).json({ error: 'Refusing to merge without confirm:true' });
        }
        const result = await mergeDuplicateGroups(req.user.id, req.body?.variantKeys);
        broadcast({ type: 'portfolio_updated' });
        res.json({ success: true, ...result });
    } catch (err) {
        console.error('Merge error:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Re-price one card immediately and return the result, so a card showing an
 * unverified price can be fixed on the spot instead of waiting for the next
 * full refresh.
 */
/**
 * Re-price one card, on demand.
 *
 * This used to answer `{success:true, price:0, source:'not_found'}` whether the
 * card was genuinely unlisted, every source was rate limited, or the cached
 * nothing from ten minutes ago was replayed — so "Re-price" looked like it did
 * nothing at all. Now it forces a real lookup and says which it was.
 */
app.post('/api/portfolio/:id/reprice', requireAuth, async (req, res) => {
    const cardId = parseInt(req.params.id, 10);
    try {
        const owned = await pool.query('SELECT * FROM portfolio_cards WHERE id = $1 AND user_id = $2', [cardId, req.user.id]);
        if (!owned.rows.length) return res.status(404).json({ error: 'Card not found' });
        const card = owned.rows[0];
        const previousPrice = Number(card.current_price) || 0;

        // Re-pricing a card that was never confirmed means re-verifying it
        // first: the fields may have been corrected by hand since, and a
        // confirmed printing is worth far more than an estimate.
        //
        // But failing to confirm no longer ends the request. It used to return
        // `status:'unconfirmed'` with no price at all, on the theory that a
        // price we cannot pin to a printing is not worth having — which left
        // the user pressing Re-price on a card that had been read perfectly and
        // watching nothing happen. It is priced either way now; only the label
        // differs.
        let subject = card;
        let clearedReview = false;
        let unverifiedReason = card.price_explanation || '';
        let databasesAnswered = true;
        if (card.needs_review) {
            forgetCandidates(card);
            const { verified, why, answered } = await verifyWithReason({
                ...card,
                // The stored confidence is the AI's read of the photo. Re-verifying
                // works from the fields as they now stand, which the person may
                // have corrected by hand, so it must not be gated on that.
                confidence: Math.max(Number(card.confidence) || 0, 0.9),
            });
            if (verified) {
                await applyVerifiedIdentity(cardId, verified);
                subject = { ...card, ...verified, needs_review: 0 };
                clearedReview = true;
            } else {
                unverifiedReason = why || 'the exact printing could not be confirmed';
                databasesAnswered = answered;
            }
        }

        // `fresh` clears both the price cache and the candidate memo: the point
        // of asking is to get a new answer, not a fast one.
        const market = await priceCard(subject, {
            verified: !subject.needs_review,
            why: unverifiedReason,
            answered: databasesAnswered,
            fresh: true,
            interactive: true,
        });
        const price = Number(market?.price) || 0;

        if (price > 0) {
            await insertPricePoint(cardId, price, market.source, market.url || '');
            await updatePortfolioCardMarketData(cardId, market);
        } else {
            await markPriceChecked(cardId);
        }

        let delta = Number((price - previousPrice).toFixed(2));
        let status = 'priced';
        let message;

        if (market?.sourcesUnavailable) {
            // Named per source and capped: "which one is down" is actionable,
            // a paragraph of repeated transport errors is not.
            const failures = (market.sources || []).filter(s => s.state === 'failed');
            const named = failures.slice(0, 2)
                .map(s => `${s.label.replace(/\s*\(.*\)$/, '')}: ${s.reason.split('—')[0].trim()}`)
                .join('; ');
            status = 'sources_unavailable';
            message = `No price source could be reached${named ? ` — ${named}` : ''}`
                + `${failures.length > 2 ? ` and ${failures.length - 2} more` : ''}. Your saved price is unchanged.`;
            // Nothing was learned, so nothing changed. Reporting a price of
            // zero here would read as "this card is now worthless".
            delta = 0;
        } else if (price === 0) {
            status = 'not_found';
            message = isNonEnglish(subject.language)
                // Not a failure to find the card — a real gap in the data. The
                // English marketplaces are deliberately not substituted here.
                ? `Confirmed as a ${languageLabel(subject.language)} printing, but no marketplace quotes a price for it. English prices are not used as a stand-in because they are not this card's price.`
                : 'No marketplace listing found for this exact printing.';
        } else if (Math.abs(delta) < 0.005) {
            status = 'unchanged';
            message = `Still $${price.toFixed(2)} — re-checked against ${market.quotesUsed} of ${market.quotesSeen} quotes.`;
        } else {
            message = `${previousPrice > 0 ? `$${previousPrice.toFixed(2)} → ` : ''}$${price.toFixed(2)} (${delta > 0 ? '+' : ''}$${delta.toFixed(2)}) from ${market.quotesUsed} of ${market.quotesSeen} quotes.`;
        }

        if (clearedReview) {
            message = `Confirmed as ${subject.card_name}`
                + `${subject.card_set ? ` (${subject.card_set}${subject.card_number ? ` ${subject.card_number}` : ''})` : ''}`
                + `. ${message}`;
        } else if (market?.tier === 'estimated' && price > 0) {
            // Said once, plainly, so the number is not mistaken for a confirmed
            // market price — and so pressing Re-price again is understood to be
            // pointless rather than untried.
            message = `${message} ${market.explanation}`;
        }

        broadcast({ type: 'portfolio_updated' });
        res.json({
            success: true,
            status,
            message,
            clearedReview,
            // The card's price after this attempt. On an outage that is the one
            // it already had, not the zero the lookup came back with.
            price: status === 'sources_unavailable' ? previousPrice : price,
            previousPrice,
            delta,
            changed: status === 'priced',
            source: market?.source || 'not_found',
            marketplace: market?.marketplace || '',
            confidence: market?.confidence || 0,
            tier: market?.tier || 'unpriced',
            tierLabel: market?.tierLabel || '',
            explanation: market?.explanation || '',
            // Only a card with no price at all is still waiting on anything,
            // and even then it is waiting on a marketplace, not on the user.
            needsReview: !(price > 0) && Boolean(card.needs_review),
            quotesUsed: market?.quotesUsed || 0,
            quotesSeen: market?.quotesSeen || 0,
            sources: market?.sources || [],
        });
    } catch (err) {
        console.error('Reprice error:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Re-check everything awaiting review: re-verify against the card databases,
 * then re-price. Resumable — the client calls again with the returned cursor
 * and tally until done (see RESUMABLE STEPS above).
 *
 * Body (all optional): { cursor: lastIdProcessed, tally: {...} }
 */
app.post('/api/portfolio/recheck-review', requireAuth, async (req, res) => {
    try {
        const cursor = Math.max(0, Number(req.body?.cursor) || 0);
        const tally = {
            done: 0, total: 0, confirmed: 0, priced: 0, estimated: 0, stillUnknown: 0,
            ...(req.body?.tally || {}),
        };
        const first = !req.body?.tally;
        if (first) {
            const c = await pool.query(
                `SELECT COUNT(*) AS n FROM portfolio_cards
                 WHERE user_id = $1 AND COALESCE(needs_review, 0) = 1 AND COALESCE(is_source_photo, 0) = 0`,
                [req.user.id]);
            tally.total = Number(c.rows[0]?.n) || 0;
        }

        const { rows } = await pool.query(
            `SELECT * FROM portfolio_cards
             WHERE user_id = $1 AND COALESCE(needs_review, 0) = 1 AND COALESCE(is_source_photo, 0) = 0
               AND id > $2
             ORDER BY id ASC LIMIT 8`,
            [req.user.id, cursor]);

        let lastId = cursor;
        let retryAfterMs = 0;
        for (const card of rows) {
            if (!stepHasRoom()) break;
            try {
                forgetCandidates(card);
                const { verified, why, answered } = await verifyWithReason({
                    ...card,
                    confidence: Math.max(Number(card.confidence) || 0, 0.9),
                });
                if (verified) {
                    await applyVerifiedIdentity(card.id, verified);
                    tally.confirmed++;
                }
                const market = await priceCard(verified ? { ...card, ...verified } : card, {
                    verified: Boolean(verified),
                    why: why || 'the exact printing could not be confirmed',
                    answered,
                    fresh: true,
                });
                if (await storePriceIfBetter(card.id, market, card.price_tier)) {
                    tally.priced++;
                    if (market.tier === 'estimated') tally.estimated++;
                } else {
                    if (!(market?.price > 0)) tally.stillUnknown++;
                    await markPriceChecked(card.id).catch(() => {});
                }
            } catch (err) {
                if (err?.code === 'SUBREQUEST_LIMIT') break;
                console.error(`  [Recheck] ${card.card_name}:`, err.message);
                tally.stillUnknown++;
            }
            lastId = card.id;
            tally.done++;
            broadcast({
                type: 'recheck_progress',
                done: tally.done, total: tally.total, confirmed: tally.confirmed,
                priced: tally.priced, stillUnknown: tally.stillUnknown,
                card_name: card.card_name,
            });
            retryAfterMs = await pacePriceRequests();
            if (retryAfterMs) break;
        }

        const remaining = await pool.query(
            `SELECT COUNT(*) AS n FROM portfolio_cards
             WHERE user_id = $1 AND COALESCE(needs_review, 0) = 1 AND COALESCE(is_source_photo, 0) = 0 AND id > $2`,
            [req.user.id, lastId]);
        const done = !(Number(remaining.rows[0]?.n) > 0);

        if (done) {
            broadcastActivity('recheck_complete',
                `Re-checked ${tally.done} card${tally.done === 1 ? '' : 's'}: `
                + `${tally.confirmed} confirmed against an exact printing, ${tally.priced} priced`
                + `${tally.estimated ? ` (${tally.estimated} as estimates)` : ''}`
                + `${tally.stillUnknown ? `, ${tally.stillUnknown} with no marketplace price yet` : ''}.`);
            broadcast({ type: 'portfolio_updated' });
        }

        res.json({
            success: true,
            started: first ? tally.total : undefined,
            done,
            cursor: lastId,
            tally,
            retryAfterMs: retryAfterMs || undefined,
            message: first && !done
                ? `Re-checking ${tally.total} card${tally.total === 1 ? '' : 's'}…`
                : done ? `Re-checked ${tally.done} card${tally.done === 1 ? '' : 's'}.` : `Re-checking… ${tally.done} of ${tally.total}`,
        });
    } catch (err) {
        console.error('Recheck error:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Check the copy counts against the photos that produced them.
 *
 * Quantity is the only number here no marketplace can verify, and the
 * collection total is quantity × price — so a card photographed twice does not
 * merely clutter the list, it overstates what the collection is worth. Every
 * copy kept the thumbnail of the scan that created it, so the question is
 * answerable from data the app already holds.
 *
 * Read-only. Deleting a copy someone owns is worse than leaving a duplicate, so
 * this only reports; the correction is a separate, explicit call.
 */
/**
 * The source photos: pictures of many cards, listed as photos rather than cards.
 *
 * These are what the collection was built from — binder pages and tabletop
 * layouts, six or eight cards across. They are deliberately absent from
 * /api/portfolio, so the app can show them as what they are: material still
 * waiting to be read, not twenty-card "cards" that no marketplace can price.
 */
/**
 * The books: every card, what it is worth, and what that figure rests on.
 *
 * This exists because the collection reached $20,000 and could not account for
 * it. The question "where did this card come from and why does it say that
 * number" had no answer in the app, so speculation and evidence looked
 * identical once they were both a row in a list.
 *
 * Each card is placed in exactly one bucket, and the buckets sum to the total.
 * A card is in the first bucket it qualifies for, so nothing is counted twice:
 *
 *   confirmed  the printing was matched to a database and priced against it
 *   estimated  priced, but the exact printing was never confirmed
 *   unpriced   no marketplace quotes it yet
 *
 * Separately, and independently of price: does a photograph of this card exist?
 * A card with no photo was never scanned — it came out of a spread photo, or an
 * import — and that is the first thing to check when an entry looks wrong.
 */
/**
 * The raw row counts, straight from SQL, next to the database they came from.
 *
 * Because the app said 1,474 cards while the Neon console showed 657 rows, and
 * there was no way to tell which was wrong — or whether the two were even
 * looking at the same database. Render and the Neon console can easily point at
 * different branches, and nothing in the app said which one it had connected to.
 *
 * Every number here is a plain COUNT(*) with no joins, no filters and no
 * derivation, so it can be compared against the console directly. The host and
 * database name are reported too; the credentials are not.
 */
app.get('/api/portfolio/reconcile', requireAuth, async (req, res) => {
    try {
        const counts = await pool.query(`
            SELECT
                (SELECT COUNT(*)::int FROM portfolio_cards)                                          AS rows_all_users,
                (SELECT COUNT(*)::int FROM portfolio_cards WHERE user_id = $1)                       AS rows_yours,
                (SELECT COUNT(*)::int FROM portfolio_cards WHERE user_id = $1
                   AND COALESCE(is_source_photo,0) = 1)                                              AS source_photos,
                (SELECT COUNT(*)::int FROM portfolio_cards WHERE user_id = $1
                   AND COALESCE(is_source_photo,0) = 0)                                              AS cards_listed,
                (SELECT COUNT(*)::int FROM card_copies cc JOIN portfolio_cards pc ON pc.id = cc.card_id
                   WHERE pc.user_id = $1 AND COALESCE(pc.is_source_photo,0) = 0)                     AS copies,
                (SELECT COUNT(DISTINCT variant_key)::int FROM portfolio_cards
                   WHERE user_id = $1 AND COALESCE(is_source_photo,0) = 0 AND variant_key <> '')     AS distinct_printings,
                (SELECT COUNT(*)::int FROM price_history)                                            AS price_points,
                (SELECT COUNT(*)::int FROM users)                                                    AS users
        `, [req.user.id]);

        // Which database this process is actually talking to. Answering from
        // the live connection rather than from the environment variable, so a
        // stale or overridden setting cannot misreport it.
        // D1 has no current_database()/version(); report what identifies it
        // instead — the binding's database name/id from wrangler.jsonc.
        const env = currentContext()?.env || {};
        const where = { rows: [{ db: env.D1_DATABASE_NAME || 'jackspokemon', version: 'Cloudflare D1' }] };
        let host = 'Cloudflare D1';
        res.json({
            success: true,
            counts: counts.rows[0],
            database: {
                host,
                name: where.rows[0].db,
                server: (where.rows[0].version || '').split(' ').slice(0, 2).join(' '),
            },
            note: 'Every count is a plain SELECT COUNT(*) — compare them with `wrangler d1 execute jackspokemon --remote --command "SELECT COUNT(*) FROM portfolio_cards"`. If they disagree, the two are looking at different databases.',
        });
    } catch (err) {
        console.error('Reconcile error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/portfolio/accounting', requireAuth, async (req, res) => {
    try {
        const cards = await getAllPortfolioCards(req.user.id);

        /**
         * Four states, not three. A card carrying a price but no tier was
         * priced by an earlier engine that recorded no provenance — no source,
         * no confidence, no printing. That is not a confirmed price and it is
         * not an estimate either; calling it either one is how the books came
         * to disagree with the collection totals, which is precisely the
         * "no solid accounting" being complained about. It gets its own line
         * and gets re-priced on the next refresh.
         */
        const bucket = (card) => {
            if (!(card.unit_price > 0)) return 'unpriced';
            if (card.price_tier === 'confirmed') return 'confirmed';
            if (card.price_tier === 'estimated') return 'estimated';
            return 'unverified';
        };

        const buckets = { confirmed: [], estimated: [], unverified: [], unpriced: [] };
        for (const card of cards) buckets[bucket(card)].push(card);

        const summarise = (list) => ({
            cards: list.length,
            copies: list.reduce((n, c) => n + c.quantity, 0),
            value: Number(list.reduce((n, c) => n + c.total_value, 0).toFixed(2)),
            withoutPhoto: list.filter(c => !c.has_photo).length,
        });

        const describe = (card) => ({
            id: card.id,
            card_name: card.card_name,
            card_set: card.card_set,
            card_number: card.card_number,
            language: card.language_label,
            quantity: card.quantity,
            unit_price: card.unit_price,
            total_value: card.total_value,
            tier: card.price_tier || '',
            source: card.price_source || '',
            confidence: card.price_confidence || 0,
            explanation: card.price_explanation || '',
            has_photo: Boolean(card.has_photo),
            from_source_photo: card.source_photo_id || null,
        });

        res.json({
            success: true,
            // Ordered most valuable first: a wrong number matters in proportion
            // to its size, so the entries worth auditing are at the top.
            confirmed: { ...summarise(buckets.confirmed), items: buckets.confirmed.map(describe) },
            estimated: { ...summarise(buckets.estimated), items: buckets.estimated.map(describe) },
            unverified: { ...summarise(buckets.unverified), items: buckets.unverified.map(describe) },
            unpriced: { ...summarise(buckets.unpriced), items: buckets.unpriced.map(describe) },
            withoutPhoto: cards.filter(c => !c.has_photo).map(describe),
            total: Number(cards.reduce((n, c) => n + c.total_value, 0).toFixed(2)),
        });
    } catch (err) {
        console.error('Accounting error:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Every photo Jack ever uploaded, back out as one archive.
 *
 * The photos live inside Postgres as base64 data URLs; there is no folder on
 * Render or Neon to point a download at, and asking someone to copy base64 out
 * of a SQL console is not an answer. One click, one ZIP.
 *
 * Worth stating on the way out: these are the images AS STORED. Early scans
 * kept only a 400px thumbnail and discarded the original, so for those this is
 * everything that still exists — which is exactly why re-uploading fresh,
 * full-resolution photos is the right move, and why they are stored larger now.
 */
/**
 * The whole collection as one JSON file, and back again.
 *
 * This exists so the database is never a trap. Every free Postgres meters
 * something — Neon meters egress, Supabase pauses on idle, Render's free
 * instance expires — and the right answer to any of them is to be able to
 * leave in five minutes rather than to argue with a quota. The app itself is
 * provider-agnostic: it speaks plain Postgres over DATABASE_URL and nothing
 * else, so moving is an export, a paste, and an import.
 *
 * It doubles as the backup that never existed. A collection that lives in one
 * free-tier database and nowhere else is one suspension away from gone.
 *
 * Photos are excluded by default because they are 95% of the bytes and already
 * have their own download; `?photos=1` includes them for a true full backup.
 */
app.get('/api/portfolio/export.json', requireAuth, async (req, res) => {
    try {
        if (req.query.photos === '1') {
            return res.status(400).json({
                error: 'Backups with embedded photos are not built on this host (too large for one request). '
                    + 'Download photos separately with the Download button; the card data backup is complete without them.',
            });
        }
        const withPhotos = false;
        const photoCols = withPhotos ? 'image_data, thumb_data,' : '';
        const cards = await pool.query(`
            SELECT id, card_name, card_name_en, card_set, set_code, card_number, rarity,
                   condition, is_holo, is_first_edition, confidence, ${photoCols} image_url,
                   notes, year, language, holo_type, variant_key, needs_review, verified_source,
                   types, current_price, price_source, price_source_url, price_confidence,
                   price_marketplace, price_variant, price_variant_matched, price_low, price_high,
                   price_tier, price_explanation, is_source_photo, source_photo_id,
                   source_cards_found, added_at, last_price_check
            FROM portfolio_cards WHERE user_id = $1 ORDER BY id ASC
        `, [req.user.id]);
        const copies = await pool.query(`
            SELECT cc.id, cc.card_id, cc.condition, cc.grade, cc.grader, cc.manual_value,
                   cc.acquired_price, cc.acquired_at, cc.notes, cc.created_at
                   ${withPhotos ? ', cc.image_data' : ''}
            FROM card_copies cc JOIN portfolio_cards pc ON pc.id = cc.card_id
            WHERE pc.user_id = $1 ORDER BY cc.id ASC
        `, [req.user.id]);
        const history = await pool.query(`
            SELECT ph.card_id, ph.price, ph.source, ph.source_url, ph.recorded_at
            FROM price_history ph JOIN portfolio_cards pc ON pc.id = ph.card_id
            WHERE pc.user_id = $1 ORDER BY ph.id ASC
        `, [req.user.id]);

        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Disposition',
            `attachment; filename="jackspokemon-backup-${new Date().toISOString().slice(0, 10)}.json"`);
        res.end(JSON.stringify({
            format: 'jackspokemon/v1',
            exportedAt: new Date().toISOString(),
            includesPhotos: withPhotos,
            counts: { cards: cards.rowCount, copies: copies.rowCount, history: history.rowCount },
            cards: cards.rows,
            copies: copies.rows,
            price_history: history.rows,
        }));
    } catch (err) {
        console.error('Export error:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Restore a backup made by /api/portfolio/export.json.
 *
 * Same contract as before — refuses to restore over a live collection unless
 * ?replace=1 — but written as D1 batches (D1 has no interactive transactions;
 * each batch is atomic). Photos embedded as data URLs (a backup made with
 * ?photos=1 by the Express app) are decoded to BLOBs on the way in.
 *
 * Large photo-bearing backups should go through the one-time migration
 * script instead (worker/scripts/migrate-neon-to-d1.mjs): a request body is
 * capped at 100 MB on Workers and photo decoding costs CPU.
 */
app.post('/api/portfolio/import', requireAuth, async (req, res) => {
    const backup = req.body;
    if (backup?.format !== 'jackspokemon/v1') {
        return res.status(400).json({ error: 'Not a jackspokemon backup file.' });
    }

    try {
        const existing = await pool.query(
            'SELECT COUNT(*) AS n FROM portfolio_cards WHERE user_id = $1', [req.user.id]);
        if (existing.rows[0].n > 0 && req.query.replace !== '1') {
            return res.status(409).json({
                error: `This database already holds ${existing.rows[0].n} card(s). `
                    + 'Add ?replace=1 to wipe them and restore the backup in their place.',
            });
        }
        if (req.query.replace === '1') {
            await pool.query('DELETE FROM portfolio_cards WHERE user_id = $1', [req.user.id]);
        }

        const CARD_COLUMNS = new Set([
            'card_name', 'card_name_en', 'card_set', 'set_code', 'card_number', 'rarity', 'condition',
            'is_holo', 'is_first_edition', 'confidence', 'image_data', 'thumb_data', 'image_url', 'notes',
            'year', 'language', 'holo_type', 'variant_key', 'needs_review', 'verified_source', 'types',
            'current_price', 'price_source', 'price_source_url', 'price_confidence', 'price_marketplace',
            'price_variant', 'price_variant_matched', 'price_low', 'price_high', 'price_tier',
            'price_explanation', 'is_source_photo', 'source_photo_id', 'source_cards_found', 'added_at',
            'last_price_check', 'price_sources', 'highest_recent_sale', 'highest_recent_sale_source',
            'highest_recent_sale_url', 'best_sold_price', 'best_sold_source', 'artwork_match',
            'source_extracted_at',
        ]);
        const COPY_COLUMNS = new Set([
            'condition', 'grade', 'grader', 'manual_value', 'acquired_price', 'acquired_at', 'notes',
            'image_data', 'created_at',
        ]);

        const photoFrom = async (value, kind) => {
            if (!value || typeof value !== 'string' || !value.startsWith('data:')) return value?.startsWith?.('photo:') ? '' : (value || '');
            const buffer = dataUrlToBuffer(value);
            if (!buffer || buffer.length > MAX_PHOTO_BYTES || !sniffImageType(buffer)) return '';
            return savePhoto(new Uint8Array(buffer), { kind });
        };

        const idMap = new Map();
        for (const card of backup.cards || []) {
            const row = {};
            for (const [k, v] of Object.entries(card)) if (CARD_COLUMNS.has(k)) row[k] = v;
            if (row.image_data) row.image_data = await photoFrom(row.image_data, 'full');
            if (row.thumb_data) row.thumb_data = await photoFrom(row.thumb_data, 'thumb');
            const cols = Object.keys(row);
            const placeholders = cols.map((_, i) => `$${i + 2}`).join(', ');
            const r = await pool.query(
                `INSERT INTO portfolio_cards (user_id${cols.length ? ', ' + cols.join(', ') : ''})
                 VALUES ($1${cols.length ? ', ' + placeholders : ''}) RETURNING id`,
                [req.user.id, ...cols.map(c => row[c])]);
            idMap.set(card.id, r.rows[0].id);
        }

        // Copies and price history carry no new ids anyone needs back, so they
        // go in batches of 50 statements.
        const statements = [];
        for (const copy of backup.copies || []) {
            const target = idMap.get(copy.card_id);
            if (!target) continue;
            const row = {};
            for (const [k, v] of Object.entries(copy)) if (COPY_COLUMNS.has(k)) row[k] = v;
            if (row.image_data) row.image_data = await photoFrom(row.image_data, 'full');
            const cols = Object.keys(row);
            const placeholders = cols.map((_, i) => `$${i + 2}`).join(', ');
            statements.push({
                text: `INSERT INTO card_copies (card_id${cols.length ? ', ' + cols.join(', ') : ''}) VALUES ($1${cols.length ? ', ' + placeholders : ''})`,
                params: [target, ...cols.map(c => row[c])],
            });
        }
        for (const point of backup.price_history || []) {
            const target = idMap.get(point.card_id);
            if (!target) continue;
            statements.push({
                text: 'INSERT INTO price_history (card_id, price, source, source_url, recorded_at) VALUES ($1,$2,$3,$4,$5)',
                params: [target, point.price, point.source, point.source_url || '', point.recorded_at
                    ? new Date(point.recorded_at).toISOString() : new Date().toISOString()],
            });
        }
        for (let i = 0; i < statements.length; i += 50) {
            await pool.batch(statements.slice(i, i + 50));
        }

        broadcast({ type: 'portfolio_updated' });
        res.json({
            success: true,
            restored: { cards: idMap.size, copies: (backup.copies || []).length, history: (backup.price_history || []).length },
            message: `Restored ${idMap.size} card(s).`,
        });
    } catch (err) {
        console.error('Import error:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Add a list of already-identified cards (format jackspokemon/cards-v1).
 * Each entry is verified against the card databases and priced like a scan.
 *
 * Resumable: the client sends the whole list each time with `offset` (entries
 * already handled) and `tally`; the step handles what its budget allows and
 * returns the new offset.
 */
app.post('/api/portfolio/add-identified', requireAuth, async (req, res) => {
    const body = req.body;
    if (body?.format !== 'jackspokemon/cards-v1') {
        return res.status(400).json({ error: 'Not a jackspokemon card list.' });
    }
    const entries = (body.cards || []).filter(c => hasMeaningfulCardName(c?.card_name));
    if (!entries.length) return res.status(400).json({ error: 'That list has no named cards in it.' });

    const first = body.offset === undefined;
    let offset = Math.max(0, Math.floor(Number(body.offset) || 0));
    const tally = { added: 0, copiesAdded: 0, alreadyHeld: 0, failed: 0, ...(body.tally || {}) };

    try {
        while (offset < entries.length && stepHasRoom()) {
            const i = offset;
            const entry = entries[i];
            const quantity = Math.max(1, Math.floor(Number(entry.quantity) || 1));
            broadcast({
                type: 'add_identified_progress',
                done: i, total: entries.length, added: tally.added,
                message: `Identifying ${entry.card_name} (${i + 1} of ${entries.length})`,
            });

            try {
                const rawCard = {
                    card_name: entry.card_name,
                    card_name_en: entry.card_name_en || '',
                    card_set: entry.card_set || '',
                    set_code: entry.set_code || '',
                    card_number: entry.card_number || '',
                    language: entry.language || 'English',
                    condition: entry.condition || 'Near Mint',
                    is_first_edition: entry.is_first_edition ? 1 : 0,
                    notes: entry.notes || '',
                };

                const { verified, why, answered } = await verifyWithReason(rawCard);
                const card = verified || { ...rawCard, needs_review: true };

                const printing = resolvePrinting(card);
                if (!card.holo_type && printing.printing !== 'unknown') {
                    card.holo_type = printing.printing === 'holo' ? 'Holofoil'
                        : printing.printing === 'reverse' ? 'Reverse Holo' : 'Non-Holo';
                    card.is_holo = printing.printing !== 'normal';
                }

                const existing = await findCardByVariant(storedVariantKey(card), req.user.id);
                if (existing) {
                    tally.alreadyHeld++;
                    broadcastActivity('info', `${card.card_name} is already in the collection — left as it is.`);
                } else {
                    const saved = await saveScannedCard(card, {
                        userId: req.user.id,
                        photo: null,
                        needsReview: !verified,
                        unverifiedReason: why,
                        databasesAnswered: answered,
                    });
                    tally.added++;
                    broadcastActivity('card_added_detail', `➕ ${card.card_name}`, saved);
                    for (let extra = 1; extra < quantity && saved?.id; extra++) {
                        await addCardCopy(saved.id, { condition: card.condition || 'Near Mint', image_data: '', notes: '' });
                        tally.copiesAdded++;
                    }
                }
            } catch (err) {
                if (err?.code === 'SUBREQUEST_LIMIT') break;
                console.error(`  [AddList] ${entry.card_name}:`, err.message);
                tally.failed++;
            }
            offset++;
        }

        const done = offset >= entries.length;
        broadcast({ type: 'portfolio_updated' });
        if (done) {
            const parts = [];
            if (tally.added) parts.push(`${tally.added} added`);
            if (tally.copiesAdded) parts.push(`${tally.copiesAdded} extra cop${tally.copiesAdded === 1 ? 'y' : 'ies'}`);
            if (tally.alreadyHeld) parts.push(`${tally.alreadyHeld} already in the collection`);
            if (tally.failed) parts.push(`${tally.failed} could not be identified`);
            broadcastActivity('add_identified_complete',
                parts.length ? `Card list: ${parts.join(', ')}.` : 'Nothing in that list was new.');
        }
        res.json({
            success: true,
            started: first ? entries.length : undefined,
            done,
            offset,
            total: entries.length,
            tally,
            message: first && !done
                ? `Adding ${entries.length} card${entries.length === 1 ? '' : 's'} — each one is being identified and priced…`
                : `Added ${tally.added} of ${entries.length}`,
        });
    } catch (err) {
        console.error('Add-identified error:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Re-resolve artwork for every card whose picture was never matched to its
 * printed number. ?preview=1 only counts. Resumable by id cursor; ?limit=N
 * caps the whole sweep as before.
 */
app.post('/api/portfolio/refresh-artwork', requireAuth, async (req, res) => {
    const QUEUE_WHERE = `
        WHERE user_id = $1 AND COALESCE(is_source_photo, 0) = 0
          AND (image_url IS NULL OR image_url = '' OR image_url LIKE '%undefined%'
               OR COALESCE(artwork_match, '') <> $2)
    `;

    if (req.query.preview) {
        try {
            const { rows } = await pool.query(`SELECT id, image_url FROM portfolio_cards ${QUEUE_WHERE}`, [req.user.id, MATCH_PRINTED]);
            return res.json({
                success: true,
                queued: rows.length,
                missing: rows.filter(r => !r.image_url).length,
                unprovenanced: rows.filter(r => r.image_url).length,
            });
        } catch (err) {
            console.error('Artwork preview error:', err);
            return res.status(500).json({ error: err.message });
        }
    }

    try {
        const cursor = Math.max(0, Number(req.body?.cursor) || 0);
        const first = !req.body?.tally;
        const tally = { done: 0, total: 0, settled: 0, replaced: 0, unresolved: 0, ...(req.body?.tally || {}) };
        const limit = Math.max(0, Math.floor(Number(req.query.limit || req.body?.limit) || 0));
        if (first) {
            const c = await pool.query(`SELECT COUNT(*) AS n FROM portfolio_cards ${QUEUE_WHERE}`, [req.user.id, MATCH_PRINTED]);
            const all = Number(c.rows[0]?.n) || 0;
            tally.total = limit ? Math.min(limit, all) : all;
            tally.remainingAfter = all - tally.total;
        }

        const { rows } = await pool.query(`
            SELECT id, card_name, card_name_en, card_set, set_code, card_number, language, image_url, artwork_match
            FROM portfolio_cards ${QUEUE_WHERE} AND id > $3
            ORDER BY id ASC LIMIT 10
        `, [req.user.id, MATCH_PRINTED, cursor]);

        let lastId = cursor;
        for (const card of rows) {
            if (tally.done >= tally.total) break;
            if (!stepHasRoom()) break;
            broadcast({
                type: 'artwork_progress',
                done: tally.done, total: tally.total, added: tally.settled,
                message: `Looking up ${card.card_name} (${tally.done + 1} of ${tally.total})`,
            });
            try {
                const art = await resolveArtwork(card);
                if (art.url) {
                    if (card.image_url && card.image_url !== art.url) tally.replaced++;
                    await updateCardImageUrl(card.id, art.url, art.match);
                    tally.settled++;
                } else {
                    // Nothing matched the printed number: the card keeps its
                    // own photo rather than borrowing a guess.
                    tally.unresolved++;
                }
            } catch (err) {
                if (err?.code === 'SUBREQUEST_LIMIT') break;
                console.error(`  [Artwork] ${card.card_name}:`, err.message);
                tally.unresolved++;
            }
            lastId = card.id;
            tally.done++;
        }
        const more = await pool.query(`SELECT COUNT(*) AS n FROM portfolio_cards ${QUEUE_WHERE} AND id > $3`,
            [req.user.id, MATCH_PRINTED, lastId]);
        const exhausted = tally.done >= tally.total || !(Number(more.rows[0]?.n) > 0);

        if (exhausted) {
            const parts = [];
            if (tally.settled) parts.push(`${tally.settled} settled by printed number`);
            if (tally.replaced) parts.push(`${tally.replaced} had been showing a different printing`);
            if (tally.unresolved) parts.push(`${tally.unresolved} kept their own photo`);
            broadcastActivity('artwork_complete',
                parts.length ? `Artwork: ${parts.join(', ')}.` : 'No artwork changed.');
        }
        broadcast({ type: 'portfolio_updated' });

        res.json({
            success: true,
            started: first ? tally.total : undefined,
            remaining: first ? tally.remainingAfter : undefined,
            done: exhausted,
            cursor: lastId,
            tally,
            message: first && tally.total === 0
                ? 'Every card already has artwork matched to its printed number.'
                : first && !exhausted
                    ? `Finding proper artwork for ${tally.total} card${tally.total === 1 ? '' : 's'}…`
                    : `Artwork: ${tally.done} of ${tally.total}`,
        });
    } catch (err) {
        console.error('Artwork sweep error:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Every stored photo, for the browser to fetch and zip (public/worker-tools.js).
 * Building a zip of every photo inside one Worker request would blow the
 * free plan's CPU budget; the browser does it from these URLs instead, with
 * the same folder layout and file names as the old photos.zip.
 */
app.get('/api/portfolio/photos.list', requireAuth, async (req, res) => {
    try {
        const cards = await pool.query(`
            SELECT id, card_name, COALESCE(is_source_photo, 0) AS is_source, added_at
            FROM portfolio_cards
            WHERE user_id = $1 AND image_data IS NOT NULL AND image_data <> ''
            ORDER BY id ASC
        `, [req.user.id]);
        const copies = await pool.query(`
            SELECT cc.id, cc.card_id, cc.created_at, pc.card_name
            FROM card_copies cc
            JOIN portfolio_cards pc ON pc.id = cc.card_id
            WHERE pc.user_id = $1 AND cc.image_data IS NOT NULL AND cc.image_data <> ''
            ORDER BY cc.id ASC
        `, [req.user.id]);

        const files = [];
        for (const row of cards.rows) {
            const slug = safeEntryName(row.card_name, `card-${row.id}`);
            files.push({
                name: row.is_source ? `source-photos/photo-${row.id}.jpg` : `cards/${row.id}-${slug}.jpg`,
                url: `/api/portfolio/${row.id}/photo.jpg`,
                mtime: row.added_at,
            });
        }
        for (const row of copies.rows) {
            const slug = safeEntryName(row.card_name, `card-${row.card_id}`);
            files.push({
                name: `copies/${row.card_id}-${slug}-copy-${row.id}.jpg`,
                url: `/api/portfolio/copies/${row.id}/photo.jpg`,
                mtime: row.created_at,
            });
        }
        res.json({ success: true, filename: 'jackspokemon-photos.zip', files });
    } catch (err) {
        console.error('Photo list error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/portfolio/photos.zip', requireAuth, (req, res) => {
    res.status(501).json({
        error: 'On this host the photo archive is assembled in your browser — use the Download button in the app '
            + '(it reads /api/portfolio/photos.list).',
    });
});

app.get('/api/portfolio/source-photos', requireAuth, async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT pc.id, pc.source_cards_found, pc.source_extracted_at, pc.added_at,
                   (SELECT COUNT(*)::int FROM portfolio_cards c WHERE c.source_photo_id = pc.id) AS extracted
            FROM portfolio_cards pc
            -- A row with no stored image has nothing to show and nothing to
            -- read, so it is not offered as work.
            WHERE pc.user_id = $1 AND COALESCE(pc.is_source_photo, 0) = 1
              AND pc.image_data IS NOT NULL AND pc.image_data <> ''
            ORDER BY pc.id ASC
        `, [req.user.id]);

        // Rows that are not known pages but have never been looked at either.
        // A page photographed upright is indistinguishable from a card until
        // vision reads it, so this is where the ones the shape test cannot
        // condemn are counted — without them the panel reports "nothing to do"
        // to somebody staring at a grid full of pages.
        const { rows: [unread] } = await pool.query(`
            SELECT COUNT(*)::int AS n FROM portfolio_cards
            WHERE user_id = $1 AND COALESCE(is_source_photo, 0) = 0
              AND source_extracted_at IS NULL AND source_photo_id IS NULL
              AND image_data IS NOT NULL AND image_data <> ''
        `, [req.user.id]);

        res.json({
            success: true,
            photos: rows.map(r => ({
                id: r.id,
                cards_found: r.source_cards_found,
                extracted: r.extracted,
                done: Boolean(r.source_extracted_at),
            })),
            pending: rows.filter(r => !r.source_extracted_at).length,
            unchecked: unread?.n || 0,
            recognitionReady: Boolean(geminiModel),
        });
    } catch (err) {
        console.error('Source photos error:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Reading cards out of whole binder-page photos needs the server to crop each
 * card out of a large photo and ask the vision model about each one — dozens
 * of image operations and outbound calls per photo. That does not fit a
 * free-plan Worker (no sharp, 50 subrequests, 10 ms CPU), so it is not
 * offered on this host. The source photos themselves are still listed,
 * shown and downloadable; re-scanning a page with the camera (which splits
 * multi-card photos in the browser) adds its cards.
 */
app.post('/api/portfolio/extract-source-photos', requireAuth, (req, res) => {
    res.status(501).json({
        error: 'Reading cards out of stored binder-page photos is not available on this host. '
            + 'Scan the page again with the camera — multi-card photos are split into cards automatically.',
    });
});

/**
 * Copies whose photos are probably the same photograph — the signature of a
 * scan that was counted twice.
 *
 * The perceptual hash (lib/photo-audit.js's 9×8 difference hash) used to be
 * computed here with sharp on every request. It is now computed once, when
 * the photo is stored — by the browser at scan time, or by the browser for
 * older photos the first time this audit runs: the response lists photos
 * still missing a hash under `needsHashes`, the client hashes them and PUTs
 * the results to /api/photos/:id/phash, then asks again.
 */
app.get('/api/portfolio/photo-audit', requireAuth, async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT cc.id, cc.card_id, cc.condition, cc.created_at, cc.image_data,
                   pc.card_name, pc.card_set, pc.card_number, pc.current_price,
                   p.id AS photo_id, p.phash
            FROM card_copies cc
            JOIN portfolio_cards pc ON pc.id = cc.card_id
            LEFT JOIN photos p ON cc.image_data LIKE 'photo:%' AND p.id = CAST(substr(cc.image_data, 7) AS INTEGER)
            WHERE pc.user_id = $1 AND COALESCE(pc.is_source_photo, 0) = 0
            ORDER BY cc.card_id ASC, cc.id ASC
        `, [req.user.id]);

        const byCard = new Map();
        for (const row of rows) {
            if (!byCard.has(row.card_id)) {
                byCard.set(row.card_id, {
                    card: {
                        id: row.card_id, card_name: row.card_name, card_set: row.card_set,
                        card_number: row.card_number, unit_price: Number(row.current_price) || 0,
                    },
                    copies: [],
                });
            }
            byCard.get(row.card_id).copies.push(row);
        }

        // Only cards with two or more photographed copies can have a repeat.
        const needsHashes = [];
        for (const { copies } of byCard.values()) {
            if (copies.length < 2) continue;
            for (const c of copies) {
                if (c.photo_id && !c.phash) needsHashes.push({ photo_id: c.photo_id, url: `/api/portfolio/copies/${c.id}/photo.jpg` });
            }
        }
        const uniqueNeeds = [...new Map(needsHashes.map(n => [n.photo_id, n])).values()];

        const cards = [];
        for (const { card, copies } of byCard.values()) {
            if (copies.length < 2) continue;
            const hashed = copies.map(copy => ({
                id: copy.id,
                condition: copy.condition,
                created_at: copy.created_at,
                hash: copy.phash || null,
                image_data: copy.image_data ? `/api/portfolio/copies/${copy.id}/photo.jpg` : '',
            }));

            const groups = groupLikelySamePhoto(hashed);
            if (!groups.length) continue;

            const summary = summariseCard(card, copies, groups);
            summary.groups = groups.map(g => ({
                ...g,
                copies: g.ids.map(id => {
                    const c = hashed.find(h => h.id === id);
                    return { id, condition: c?.condition || 'Unknown', created_at: c?.created_at, image_data: c?.image_data || '' };
                }),
            }));
            cards.push(summary);
        }

        cards.sort((a, b) => b.overstatedValue - a.overstatedValue);

        res.json({
            cards,
            cardsAffected: cards.length,
            duplicateCopies: cards.reduce((n, c) => n + c.duplicateCopies, 0),
            overstatedValue: Number(cards.reduce((n, c) => n + c.overstatedValue, 0).toFixed(2)),
            copiesWithoutPhotos: rows.filter(r => !r.image_data).length,
            totalCopies: rows.length,
            needsHashes: uniqueNeeds.slice(0, 200),
        });
    } catch (err) {
        console.error('Photo audit error:', err);
        res.status(500).json({ error: err.message });
    }
});

/** Record perceptual hashes computed in the browser. Body: { hashes: { [photoId]: '0101…' } } */
app.put('/api/photos/phash', requireAuth, async (req, res) => {
    try {
        const entries = Object.entries(req.body?.hashes || {})
            .map(([id, hash]) => [Number(id), normalizePhash(hash)])
            .filter(([id, hash]) => Number.isInteger(id) && hash)
            .slice(0, 200);
        if (!entries.length) return res.json({ success: true, updated: 0 });
        await pool.batch(entries.map(([id, hash]) => ({
            text: "UPDATE photos SET phash = $2 WHERE id = $1 AND COALESCE(phash, '') = ''",
            params: [id, hash],
        })));
        res.json({ success: true, updated: entries.length });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * Act on the audit: keep one copy from each group, remove the rest.
 *
 * Takes explicit copy ids rather than re-running the detection, so what is
 * deleted is exactly what was shown on screen. A threshold that shifted between
 * looking and confirming must not be able to delete something never seen.
 */
app.post('/api/portfolio/photo-audit/resolve', requireAuth, express.json(), async (req, res) => {
    if (req.body?.confirm !== true) {
        return res.status(400).json({ error: 'Refusing to remove copies without confirm:true' });
    }
    const removeIds = Array.isArray(req.body?.removeCopyIds)
        ? req.body.removeCopyIds.map(Number).filter(Number.isInteger)
        : [];
    if (!removeIds.length) return res.json({ success: true, removed: 0 });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Ownership is resolved here, so another user's copy id cannot be
        // smuggled in through the request body.
        const owned = await client.query(`
            SELECT cc.id, cc.card_id FROM card_copies cc
            JOIN portfolio_cards pc ON pc.id = cc.card_id
            WHERE cc.id = ANY($1::int[]) AND pc.user_id = $2
        `, [removeIds, req.user.id]);
        const ids = owned.rows.map(r => r.id);
        const affectedCards = [...new Set(owned.rows.map(r => r.card_id))];

        // A card must never be left with zero copies: that is a card Jack owns
        // disappearing from the collection, which is worse than a wrong count.
        for (const cardId of affectedCards) {
            const total = await client.query('SELECT COUNT(*)::int AS c FROM card_copies WHERE card_id = $1', [cardId]);
            const removing = owned.rows.filter(r => r.card_id === cardId).length;
            if (removing >= total.rows[0].c) {
                await client.query('ROLLBACK');
                return res.status(400).json({
                    error: 'That would remove every copy of a card. At least one has to remain.',
                    cardId,
                });
            }
        }

        const result = await client.query('DELETE FROM card_copies WHERE id = ANY($1::int[])', [ids]);
        await client.query('COMMIT');

        broadcast({ type: 'portfolio_updated' });
        res.json({ success: true, removed: result.rowCount, cardsAffected: affectedCards.length });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Photo audit resolve error:', err);
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

/**
 * Report price-history points that were fabricated by the old backfill scripts
 * rather than observed. Read-only; purging is a separate confirmed action.
 */
app.get('/api/portfolio/history-audit', requireAuth, async (req, res) => {
    try {
        const audit = await auditSyntheticHistory();
        res.json({ cards: audit.cards, pointCount: audit.pointCount, totalPoints: audit.totalPoints });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/portfolio/purge-synthetic-history', requireAuth, express.json(), async (req, res) => {
    try {
        if (req.body?.confirm !== true) {
            return res.status(400).json({ error: 'Refusing to delete history without confirm:true' });
        }
        const audit = await auditSyntheticHistory();
        if (!audit.ids.length) return res.json({ success: true, deleted: 0 });

        const result = await pool.query('DELETE FROM price_history WHERE id = ANY($1::int[])', [audit.ids]);
        broadcast({ type: 'portfolio_updated' });
        res.json({ success: true, deleted: result.rowCount, cardsAffected: audit.cards.length });
    } catch (err) {
        console.error('Purge error:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * "Refresh prices" button: one step of the full refresh (starting a pass if
 * none is running). The front end calls again until `done`, showing
 * refresh_progress as it goes.
 */
app.post('/api/portfolio/refresh-prices', requireAuth, async (req, res) => {
    try {
        const step = await refreshPricesStep({ force: true });
        res.json({ success: true, ...step, message: step.done ? step.message : (step.message || 'Refreshing prices…') });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * Everything needed to answer "is this app actually keeping prices current?"
 * without reading logs: which sources are live, when prices last refreshed,
 * when the next one is due, and how much of the collection is verified.
 */
app.get('/api/health', requireAuth, async (req, res) => {
    try {
        const cards = await getAllPortfolioCards(req.user.id);
        const stats = computePortfolioStats(cards);
        const schedule = await refreshSchedule();
        const ebaySpend = await ebayBudget.state();

        const checked = cards.map(c => c.last_price_check).filter(Boolean).map(d => new Date(d).getTime());

        res.json({
            sources: [
                { name: 'Pokémon TCG API', live: true, detail: POKEMON_TCG_KEY ? 'API key set' : 'no key — rate limited', key: 'POKEMON_TCG_KEY' },
                { name: 'TCGdex', live: true, detail: 'free, no key needed', key: null },
                { name: 'Scrydex', live: Boolean(SCRYDEX_API_KEY && SCRYDEX_TEAM_ID), detail: 'needs SCRYDEX_API_KEY + SCRYDEX_TEAM_ID', key: 'SCRYDEX_API_KEY' },
                { name: 'JustTCG', live: Boolean(JUSTTCG_API_KEY), detail: 'needs JUSTTCG_API_KEY', key: 'JUSTTCG_API_KEY' },
                {
                    name: 'eBay live market', live: Boolean(EBAY_APP_ID && EBAY_CERT_ID),
                    detail: EBAY_APP_ID && EBAY_CERT_ID
                        // The allowance is stated because running out looks
                        // exactly like the card having no market, and only one
                        // of those is worth doing anything about.
                        ? `live listings and auction bids · ${ebaySpend.used} of ${ebaySpend.limit} calls used today`
                          + `${ebaySpend.exhausted ? ' — allowance spent, resets at midnight UTC' : ''}`
                        : 'needs EBAY_APP_ID + EBAY_CERT_ID — the only source that sees what buyers are doing',
                    key: 'EBAY_APP_ID',
                    quota: ebaySpend,
                },
            ],
            schedule,
            cards: {
                total: stats.totalCards,
                verified: stats.totalCards - stats.unverifiedPrices - stats.needsReview,
                unverified: stats.unverifiedPrices,
                needsReview: stats.needsReview,
                unpriced: stats.unpricedCopies,
            },
            oldestPriceCheck: checked.length ? new Date(Math.min(...checked)).toISOString() : null,
            newestPriceCheck: checked.length ? new Date(Math.max(...checked)).toISOString() : null,
            fx: fxStatus(),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ═══════════════════════════════════════════════════════════════
//  SCANNING
// ═══════════════════════════════════════════════════════════════
//
// The Express app took the original photo and did everything in one request:
// convert, resize, ask Gemini, crop each card out, re-read weak ones close
// up, verify, price, store. On a free-plan Worker that is too much for one
// invocation (no sharp; 50 outbound requests; 10 ms CPU), so it is split
// along the same seams, with the image work moved to the browser:
//
//   1. POST /api/portfolio/upload          the browser's ≤1280 px JPEG → Gemini.
//                                           Returns the cards it saw (with
//                                           box_2d), or why it saw none.
//   2. POST /api/portfolio/scan/closer-look  (multi-card photos only) a tight
//                                           crop of a card Gemini read weakly →
//                                           Gemini again, merged as before.
//   3. POST /api/portfolio/scan/save        one card: verify → store photo →
//                                           price → save. Called once per card,
//                                           with that card's photo and grid
//                                           thumbnail cut and resized in the
//                                           browser.
//
// Every step reports the same scan_progress stages as before, streamed live
// when the client sends X-Stream-Events: 1.

function firstFile(req, ...names) {
    for (const name of names) {
        const f = req.files?.[name]?.[0];
        if (f) return f;
    }
    return null;
}

function scanIdOf(req) {
    return typeof req.body?.scanId === 'string' ? req.body.scanId.slice(0, 64) : '';
}

function photoMeta(req) {
    const index = Math.max(0, Number(req.body?.index) || 0);
    const of = Math.max(1, Number(req.body?.of) || 1);
    return { index, of };
}

app.post('/api/portfolio/upload', requireAuth, async (req, res) => {
    try {
        if (req.bodyError) return res.status(400).json({ success: false, error: 'Upload failed: the form could not be read.' });
        const file = firstFile(req, 'cards', 'photos');
        if (!file) return res.status(400).json({ success: false, error: 'No photos provided.' });
        if (file.size > AI_IMAGE_MAX_BYTES) {
            return res.status(413).json({
                success: false,
                error: 'Photo too large. It should be resized in the browser before upload (max 1280 px).',
            });
        }

        const photo = photoMeta(req);
        const report = scanReporter(scanIdOf(req));
        broadcastActivity('upload_start', `Analyzing photo ${photo.index + 1} of ${photo.of}...`);
        report('start', { photos: photo.of });
        report('reading', { ...photo, message: 'Preparing the photo' });

        const mime = sniffImageType(file.buffer) || file.mimetype;
        if (!GEMINI_SUPPORTED_TYPES.has(mime)) {
            report('photo_failed', { ...photo, reason: 'unreadable', message: 'Could not read that image.' });
            return res.json({ success: true, phase: 'analyzed', cards: [], results: [{ status: 'error', reason: 'unreadable', message: 'Could not read that image.' }] });
        }

        report('identifying', { ...photo, message: 'Reading the card with AI' });
        const vision = await analyzeImageBuffer(Buffer.from(file.buffer), mime);

        if (!vision?.ok) {
            const message = vision?.message || 'Card recognition failed.';
            broadcastActivity('error', message);
            report('photo_failed', { ...photo, reason: vision?.kind || 'ai_failed', message, retryable: vision?.kind !== 'not_configured' });
            return res.json({ success: true, phase: 'analyzed', cards: [], results: [{ status: 'error', reason: vision?.kind || 'ai_failed', message }] });
        }

        const analysis = vision.analysis;
        if (!analysis?.cards?.length || analysis?.is_pokemon_card === false) {
            const message = 'No Pokémon card found in the frame. Fill more of the frame with the card and avoid glare.';
            broadcastActivity('info', `No Pokémon card detected in photo ${photo.index + 1}.`);
            report('photo_failed', { ...photo, reason: 'no_card', message, retryable: true });
            return res.json({ success: true, phase: 'analyzed', cards: [], results: [{ status: 'rejected', reason: 'no_card', message }] });
        }

        const cards = analysis.cards;
        const multi = isMultiCard(cards);
        if (multi) {
            report('multi_card', { ...photo, count: cards.length, message: `${cards.length} cards in this photo — adding each one` });
            broadcastActivity('info', `Found ${cards.length} cards in photo ${photo.index + 1}.`);
        }

        res.json({
            success: true,
            phase: 'analyzed',
            multi,
            cards,
            // Which cards deserve a close-up re-read (multi-card photos only),
            // by index into `cards`, capped as before.
            closerLook: multi ? needsCloserLook(cards).slice(0, CLOSER_LOOK_LIMIT).map(w => w.index) : [],
            results: [],
        });
    } catch (err) {
        console.error('Portfolio upload error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

/** How many weak cards in one photo get a second, close-up read. */
const CLOSER_LOOK_LIMIT = 8;

app.post('/api/portfolio/scan/closer-look', requireAuth, async (req, res) => {
    try {
        const file = firstFile(req, 'crop');
        let card;
        try { card = JSON.parse(req.body?.card || 'null'); } catch { card = null; }
        if (!file || !card) return res.status(400).json({ success: false, error: 'Need a crop and the card it is of.' });
        if (file.size > AI_IMAGE_MAX_BYTES) return res.status(413).json({ success: false, error: 'Crop too large.' });

        const closer = await analyzeImageBuffer(Buffer.from(file.buffer), sniffImageType(file.buffer) || 'image/jpeg');
        const first = closer?.ok ? closer.analysis?.cards?.[0] : null;
        res.json({ success: true, refined: Boolean(first), card: first ? mergeCloserLook(card, first) : card });
    } catch (err) {
        console.error('  [Closer look]', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/portfolio/scan/save', requireAuth, async (req, res) => {
    try {
        let rawCard;
        try { rawCard = JSON.parse(req.body?.card || 'null'); } catch { rawCard = null; }
        if (!rawCard || typeof rawCard !== 'object') return res.status(400).json({ success: false, error: 'No card to save.' });

        const photoFile = firstFile(req, 'photo');
        const thumbFile = firstFile(req, 'thumb');
        for (const f of [photoFile, thumbFile]) {
            if (f && f.size > MAX_PHOTO_BYTES) return res.status(413).json({ success: false, error: 'Photo too large — resize before upload.' });
        }

        const photo = photoMeta(req);
        const report = scanReporter(scanIdOf(req));
        const result = await saveDetectedCard(rawCard, {
            userId: req.user.id,
            photoFile,
            thumbFile,
            phash: req.body?.phash || '',
            forceSeparate: req.body?.forceSeparate === '1' || req.body?.forceSeparate === 'true',
            report: (stage, payload = {}) => report(stage, { ...photo, ...payload }),
        });

        if (result.status === 'added') {
            report('saved', { ...photo, card: result });
            broadcastActivity('card_added_detail', `${result.is_new_copy ? '➕' : '✅'} ${result.card_name}`, result);
            broadcast({ type: 'card_added' });
        }
        res.json({ success: true, result, cards: result.status === 'added' ? [result] : [], results: [result] });
    } catch (err) {
        console.error('Scan save error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * Verify, store and price one card Gemini found. This is the per-card loop
 * body of server.js's processPortfolioUpload, unchanged apart from where the
 * photo comes from.
 */
async function saveDetectedCard(rawCard, { userId, photoFile, thumbFile, phash, forceSeparate, report }) {
    report('identified', {
        card: {
            card_name: rawCard.card_name || '',
            card_name_en: rawCard.card_name_en || '',
            card_set: rawCard.card_set || '',
            set_code: rawCard.set_code || '',
            card_number: rawCard.card_number || '',
            rarity: rawCard.rarity || '',
            language: languageLabel(rawCard.language),
            is_non_english: isNonEnglish(rawCard.language),
            confidence: Number(rawCard.confidence) || 0,
        },
    });
    report('verifying', { message: 'Confirming the printing against the card database' });

    const { verified, why: unverifiedReason, answered: databasesAnswered } = await verifyWithReason(rawCard, report);
    const card = verified || { ...rawCard, needs_review: true };

    if (verified) {
        report('verified', {
            card: {
                card_name: verified.card_name,
                card_name_en: verified.card_name_en || '',
                card_set: verified.card_set,
                card_number: verified.card_number,
                rarity: verified.rarity,
                year: verified.year,
                language: languageLabel(verified.language),
                is_non_english: isNonEnglish(verified.language),
                image_url: verified.image_url || '',
                confidence: verified.confidence,
            },
            via: verified.verified_source || '',
        });
    } else {
        if (!hasMeaningfulCardName(card.card_name)) {
            const message = 'Could not read the card name. Try again with less glare.';
            report('photo_failed', { reason: 'unreadable_card', message, retryable: true });
            return { status: 'rejected', reason: 'unreadable_card', message, image_data: '' };
        }
        broadcastActivity('info', `Added "${card.card_name}" — pricing as an estimate, ${unverifiedReason || 'the exact printing could not be confirmed'}.`);
        report('estimating', {
            card_name: card.card_name,
            reason: unverifiedReason,
            message: `Pricing as an estimate — ${unverifiedReason || 'the exact printing could not be confirmed'}`,
        });
    }

    return saveScannedCard(card, {
        userId,
        photo: { file: photoFile, thumb: thumbFile, phash },
        needsReview: !verified,
        unverifiedReason,
        databasesAnswered,
        forceSeparate: forceSeparate === true,
        report,
    });
}

/** Store the scan's photo (and, for a new card, its grid thumbnail). */
async function storeScanPhotos(photo, { withThumb }) {
    const out = { full: '', thumb: '' };
    if (!photo?.file?.buffer?.length) return out;
    try {
        out.full = await savePhoto(photo.file.buffer, { kind: 'full', phash: photo.phash });
        if (withThumb && photo.thumb?.buffer?.length) out.thumb = await savePhoto(photo.thumb.buffer, { kind: 'thumb' });
    } catch (err) {
        console.error('  [Photo] Could not store scan photo:', err.message);
    }
    return out;
}

/**
 * Save a scanned card: a new copy of a printing already held, or a new card
 * priced on the spot. The photo is stored once and referenced from the card
 * and its first copy.
 */
async function saveScannedCard(card, { userId, photo = null, needsReview, unverifiedReason = '', databasesAnswered = true, forceSeparate, report = () => {} }) {
    const variantKey = storedVariantKey(card);
    const existing = forceSeparate ? null : await findCardByVariant(variantKey, userId);

    if (existing) {
        report('duplicate', { card_name: existing.card_name, message: `Already in the collection — adding another copy` });
        const stored = await storeScanPhotos(photo, { withThumb: false });
        const copy = await addCardCopy(existing.id, {
            condition: card.condition_estimate || card.condition,
            image_data: stored.full,
            notes: card.notes || '',
        });
        const copies = await getCardCopies(existing.id);
        const unitPrice = Number(existing.current_price) || 0;

        return {
            status: 'added',
            is_new_copy: true,
            id: existing.id,
            copy_id: copy.id,
            quantity: copies.length,
            card_name: existing.card_name,
            card_name_en: existing.card_name_en || '',
            language: normalizeLanguage(existing.language),
            language_label: languageLabel(existing.language),
            is_non_english: isNonEnglish(existing.language),
            card_set: existing.card_set,
            card_number: existing.card_number,
            rarity: existing.rarity,
            condition: copy.condition,
            image_url: existing.image_url || '',
            image_data: stored.full ? `/api/portfolio/copies/${copy.id}/photo.jpg` : '',
            current_price: unitPrice,
            unit_price: unitPrice,
            total_value: Number(copies.reduce((sum, c) => sum + copyValue(unitPrice, c), 0).toFixed(2)),
            price_source: existing.price_source || '',
            price_confidence: Number(existing.price_confidence) || 0,
            needs_review: Boolean(existing.needs_review),
            message: `Copy ${copies.length} of ${existing.card_name}`,
        };
    }

    // Artwork from the card databases, matched to the printed number.
    let imageUrl = card.image_url || '';
    let artworkMatch = imageUrl ? MATCH_PRINTED : '';
    if (!imageUrl) {
        const art = await resolveArtwork(card);
        imageUrl = art.url;
        artworkMatch = art.match;
    }

    const stored = await storeScanPhotos(photo, { withThumb: true });
    const cardId = await insertPortfolioCard({
        card_name: card.card_name,
        card_name_en: card.card_name_en || '',
        card_set: card.card_set || '',
        set_code: card.set_code || '',
        card_number: card.card_number || '',
        verified_source: card.verified_source || '',
        rarity: card.rarity || 'Unknown',
        condition: card.condition_estimate || card.condition,
        is_holo: card.is_holographic || card.is_holo || false,
        is_first_edition: card.is_first_edition || false,
        confidence: card.confidence || 0,
        image_data: stored.full,
        thumb_data: stored.thumb,
        image_url: imageUrl,
        artwork_match: artworkMatch,
        notes: card.notes || '',
        year: card.year || 0,
        language: card.language || 'English',
        holo_type: card.holo_type || 'Unknown',
        needs_review: needsReview,
    }, userId);

    await addCardCopy(cardId, {
        condition: card.condition_estimate || card.condition,
        image_data: stored.full,
        notes: card.notes || '',
    });

    // Price it now, so the scan result shows a value immediately.
    let market = null;
    report('pricing', {
        message: needsReview
            ? 'Checking marketplace prices — the exact printing is unconfirmed, so this will be an estimate'
            : 'Checking marketplace prices',
    });
    try {
        market = await priceCard(card, {
            verified: !needsReview,
            why: unverifiedReason || 'the exact printing could not be confirmed',
            answered: databasesAnswered,
            interactive: true,
            onSource: (entry) => report('price_source', entry),
        });
    } catch (err) {
        console.error(`  [Pricing] Inline lookup failed for ${card.card_name}:`, err.message);
    }

    if (market?.price > 0) {
        report('priced', {
            price: market.price,
            source: market.source,
            marketplace: market.marketplace || '',
            confidence: market.confidence,
            tier: market.tier,
            tier_label: market.tierLabel,
            explanation: market.explanation,
            low: market.low,
            high: market.high,
            quotesUsed: market.quotesUsed,
            quotesSeen: market.quotesSeen,
        });
    } else {
        report('unpriced', {
            tier: 'unpriced',
            message: market?.sourcesUnavailable
                ? 'No price source could be reached — this card will be priced on the next refresh.'
                : 'No marketplace listing found for this printing yet.',
        });
    }

    if (market && market.price > 0) {
        await insertPricePoint(cardId, market.price, market.source, market.url || '');
        await updatePortfolioCardMarketData(cardId, market);
    } else {
        await markPriceChecked(cardId);
    }

    const unitPrice = market?.price || 0;
    const condition = canonicalCondition(card.condition_estimate || card.condition);

    return {
        status: 'added',
        is_new_copy: false,
        id: cardId,
        quantity: 1,
        card_name: card.card_name,
        card_name_en: card.card_name_en || '',
        language: normalizeLanguage(card.language),
        language_label: languageLabel(card.language),
        is_non_english: isNonEnglish(card.language),
        card_set: card.card_set || '',
        set_code: card.set_code || '',
        card_number: card.card_number || '',
        rarity: card.rarity || 'Unknown',
        condition,
        is_holo: Boolean(card.is_holographic || card.is_holo),
        is_first_edition: Boolean(card.is_first_edition),
        confidence: card.confidence || 0,
        image_url: imageUrl || '',
        image_data: stored.full ? `/api/portfolio/${cardId}/photo.jpg` : '',
        current_price: unitPrice,
        unit_price: unitPrice,
        total_value: Number(copyValue(unitPrice, { condition }).toFixed(2)),
        price_source: market?.source || 'unpriced',
        price_source_url: market?.url || '',
        price_confidence: market?.confidence || 0,
        price_marketplace: market?.marketplace || '',
        price_tier: market?.tier || 'unpriced',
        price_tier_label: market?.tierLabel || '',
        price_explanation: market?.explanation || '',
        // Matches what getAllPortfolioCards reports: only "has no price".
        needs_review: Boolean(needsReview) && !(market?.price > 0),
        message: market?.price > 0
            ? undefined
            : `Added "${card.card_name}" — no marketplace price yet, it will be tried again on the next refresh`,
    };
}

// The Express app streamed events over SSE. Here, this answers the way the
// Vercel build of server.js did — "connected, polling" — which makes the
// front end fall back to periodic reloads; live progress now arrives with
// each request instead (compat/events.js).
app.get('/api/events', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ type: 'connected', mode: 'polling' });
});

function safeEqual(a, b) {
    const x = new TextEncoder().encode(String(a));
    const y = new TextEncoder().encode(String(b));
    if (x.length !== y.length) return false;
    let diff = 0;
    for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
    return diff === 0;
}

/**
 * Daily price refresh, driven by GitHub Actions (.github/workflows/
 * worker-refresh-prices.yml), which calls this repeatedly until it reports
 * done. Each call is one step (see refreshPricesStep). Requires
 * `Authorization: Bearer <CRON_SECRET>`; with no CRON_SECRET configured the
 * endpoint refuses everything rather than running open.
 */
const cronHandler = async (req, res) => {
    const cronSecret = process.env.CRON_SECRET || currentContext()?.env?.CRON_SECRET;
    if (!cronSecret) return res.status(503).json({ error: 'CRON_SECRET is not configured on this Worker.' });
    if (!safeEqual(req.headers.authorization || '', `Bearer ${cronSecret}`)) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    try {
        const force = req.query.force === '1' || req.query.force === 'true';
        const step = await refreshPricesStep({ force });
        res.json({ success: true, ...step });
    } catch (err) {
        console.error('[Cron] Refresh error:', err.message);
        res.status(500).json({ error: err.message });
    }
};
app.get('/api/cron/refresh-prices', cronHandler);
app.post('/api/cron/refresh-prices', cronHandler);

/**
 * Everything behind a card's price: every quote we received (in its own currency
 * and in USD), which ones were used, and how confident the result is.
 */
app.get('/api/portfolio/:id/prices', requireAuth, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT price_sources, current_price, price_source, price_source_url,
                   price_confidence, price_marketplace, price_variant,
                   price_variant_matched, price_low, price_high, last_price_check
            FROM portfolio_cards WHERE id = $1 AND user_id = $2
        `, [parseInt(req.params.id, 10), req.user.id]);
        if (!result.rows.length) return res.status(404).json({ error: 'Card not found' });
        const card = result.rows[0];
        res.json({
            sources: card.price_sources || {},
            currentPrice: Number(card.current_price) || 0,
            priceSource: card.price_source || '',
            priceSourceUrl: card.price_source_url || '',
            confidence: Number(card.price_confidence) || 0,
            marketplace: card.price_marketplace || '',
            variant: card.price_variant || '',
            variantMatched: Boolean(card.price_variant_matched),
            low: Number(card.price_low) || 0,
            high: Number(card.price_high) || 0,
            checkedAt: card.last_price_check,
            fx: fxStatus(),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Fallback to index.html
// Everything else is the app shell, served with build-stamped asset URLs.
app.get('*', (req, res) => sendIndex(res));

export default app;
export { getAllPortfolioCards, refreshPricesStep, pool };
