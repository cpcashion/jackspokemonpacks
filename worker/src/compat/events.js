/**
 * Live events without a long-lived connection.
 *
 * The Express app pushed every progress event to every open EventSource. A
 * Worker cannot hold a connection open between requests (and a free-plan
 * isolate cannot run a job in the background after it has answered), so the
 * events a request produces are delivered with that request instead:
 *
 *   * streamed, as NDJSON lines, when the client asks for it with
 *     `X-Stream-Events: 1` — used for scanning and the batch jobs, where the
 *     progress is the point;
 *   * otherwise collected and returned in the `X-App-Events` response header,
 *     which the front end's api() wrapper replays through the same handler the
 *     EventSource used to feed.
 *
 * Event shapes are unchanged from server.js, so the front end's handlers are
 * unchanged too.
 */
import { currentContext } from './context.js';

export const EVENTS_HEADER = 'X-App-Events';
const HEADER_BUDGET = 6000;

export function broadcast(event) {
    const ctx = currentContext();
    if (!ctx) return;
    if (ctx.onEvent) {
        try { ctx.onEvent(event); } catch { /* a closed stream must not break the work */ }
        return;
    }
    ctx.events.push(event);
}

/** Large inline images never ride in a header. */
function slim(event) {
    if (!event || typeof event !== 'object') return event;
    const out = { ...event };
    if (typeof out.image_data === 'string' && out.image_data.length > 300) delete out.image_data;
    if (out.data && typeof out.data === 'object' && typeof out.data.image_data === 'string'
        && out.data.image_data.length > 300) {
        out.data = { ...out.data };
        delete out.data.image_data;
    }
    return out;
}

function toBase64Url(text) {
    const bytes = new TextEncoder().encode(text);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Encode the collected events for the response header, keeping the newest
 * ones when there are too many to fit. Mutation notices (card_added,
 * portfolio_updated) are always kept: they are what makes the page reload.
 */
export function encodeEventsHeader(events) {
    if (!events?.length) return '';
    const slimmed = events.map(slim);
    const mutation = slimmed.filter(e => e?.type === 'portfolio_updated' || e?.type === 'card_added').slice(-1);
    let keep = slimmed.filter(e => e?.type !== 'portfolio_updated' && e?.type !== 'card_added');
    for (;;) {
        const encoded = toBase64Url(JSON.stringify([...keep, ...mutation]));
        if (encoded.length <= HEADER_BUDGET || !keep.length) return encoded.length <= HEADER_BUDGET ? encoded : '';
        keep = keep.slice(Math.ceil(keep.length / 4));
    }
}
