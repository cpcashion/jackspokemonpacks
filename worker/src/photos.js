/**
 * Card photos as BLOBs in D1.
 *
 * Why D1 and not R2: R2's free tier is generous, but turning R2 on requires a
 * payment method on the Cloudflare account, and the brief is "free, no card".
 * D1's free plan gives 5 GB, and a scanned card is stored as two small JPEGs
 * the browser has already resized (≤700×980 at q0.8 ≈ 60–120 KB, and a
 * ≤220×308 grid thumbnail ≈ 10–20 KB) — so even a few thousand cards is a
 * fraction of the allowance, well under D1's 2 MB row limit.
 *
 * Card rows hold a reference, "photo:<id>", in image_data / thumb_data. Every
 * existing "image_data <> ''" check therefore still means "has a photo", and
 * no card query drags photo bytes along with it.
 *
 * Serving: ETag (SHA-1 computed once at write) + immutable caching in the
 * browser, plus the Cloudflare edge cache once a custom domain is in front
 * (the Cache API is a no-op on *.workers.dev). A 304 costs one indexed row
 * read and no bytes.
 */
import { pool } from './compat/pg.js';
import { currentContext } from './compat/context.js';

export const PHOTO_PREFIX = 'photo:';
export const MAX_PHOTO_BYTES = 1_500_000;   // D1 rows max out at 2 MB

export function photoRef(id) {
    return id ? `${PHOTO_PREFIX}${id}` : '';
}

export function photoIdFromRef(ref) {
    const m = /^photo:(\d+)$/.exec(String(ref || ''));
    return m ? Number(m[1]) : null;
}

function isJpeg(bytes) {
    return bytes?.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}
function isPng(bytes) {
    return bytes?.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
}
function isWebp(bytes) {
    return bytes?.length > 12 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
}

export function sniffImageType(bytes) {
    if (isJpeg(bytes)) return 'image/jpeg';
    if (isPng(bytes)) return 'image/png';
    if (isWebp(bytes)) return 'image/webp';
    return '';
}

async function sha1Hex(bytes) {
    const digest = await crypto.subtle.digest('SHA-1', bytes);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function normalizePhash(phash) {
    return /^[01]{64}$/.test(String(phash || '')) ? String(phash) : '';
}

/**
 * Store one image. Returns its reference ("photo:<id>"), or '' when there is
 * nothing usable to store.
 */
export async function savePhoto(bytes, { kind = 'full', phash = '', width = 0, height = 0 } = {}) {
    if (!bytes?.length) return '';
    if (bytes.length > MAX_PHOTO_BYTES) throw new Error(`Photo too large to store (${Math.round(bytes.length / 1024)} KB) — it should have been resized in the browser`);
    const mime = sniffImageType(bytes);
    if (!mime) throw new Error('Not an image the app can store (expected JPEG, PNG or WebP)');
    const etag = `"${(await sha1Hex(bytes)).slice(0, 20)}"`;
    const r = await pool.query(
        `INSERT INTO photos (kind, mime, bytes, size, etag, phash, width, height)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [kind, mime, bytes, bytes.length, etag, normalizePhash(phash), Number(width) || 0, Number(height) || 0]);
    return photoRef(r.rows[0].id);
}

/** Photo bytes for a reference (or a legacy base64 data URL). */
export async function loadPhotoBytes(ref) {
    const id = photoIdFromRef(ref);
    if (id) {
        const r = await pool.query('SELECT bytes, mime FROM photos WHERE id = $1', [id]);
        const row = r.rows[0];
        if (!row) return null;
        return { bytes: row.bytes instanceof Uint8Array ? row.bytes : Uint8Array.from(row.bytes || []), mime: row.mime };
    }
    const m = /^data:([^;]+);base64,(.+)$/s.exec(String(ref || ''));
    if (m) {
        try { return { bytes: new Uint8Array(Buffer.from(m[2], 'base64')), mime: m[1] }; } catch { return null; }
    }
    return null;
}

function edgeCache() {
    try { return globalThis.caches?.default || null; } catch { return null; }
}

/**
 * Answer an image request for a photo reference: 304 on a matching ETag,
 * otherwise the bytes with long-lived caching.
 */
export async function servePhoto(req, res, ref) {
    const id = photoIdFromRef(ref);
    if (!id) {
        // A legacy inline data URL (only possible if one was imported raw).
        const legacy = await loadPhotoBytes(ref);
        if (!legacy) return res.status(404).json({ error: 'No image' });
        res.setHeader('Content-Type', legacy.mime || 'image/jpeg');
        res.setHeader('Cache-Control', 'private, max-age=86400');
        return res.end(legacy.bytes);
    }

    const meta = await pool.query('SELECT etag, mime, size FROM photos WHERE id = $1', [id]);
    if (!meta.rows.length) return res.status(404).json({ error: 'No image' });
    const { etag, mime } = meta.rows[0];

    res.setHeader('ETag', etag);
    // Same policy as the Express app: the URL is per card and the bytes only
    // change when the card's photo does, which also changes the ETag.
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('Content-Type', mime || 'image/jpeg');
    if (req.headers['if-none-match'] === etag) return res.status(304).end();

    const cache = edgeCache();
    const cacheKey = new Request(`https://photos.internal/${id}/${encodeURIComponent(etag)}`);
    if (cache) {
        try {
            const hit = await cache.match(cacheKey);
            if (hit) return res.end(new Uint8Array(await hit.arrayBuffer()));
        } catch { /* edge cache unavailable (workers.dev); fall through */ }
    }

    const loaded = await loadPhotoBytes(ref);
    if (!loaded) return res.status(404).json({ error: 'No image' });

    if (cache) {
        const put = cache.put(cacheKey, new Response(loaded.bytes, {
            headers: { 'Content-Type': mime || 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' },
        })).catch(() => {});
        currentContext()?.executionCtx?.waitUntil?.(put);
    }
    return res.end(loaded.bytes);
}
