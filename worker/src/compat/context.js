/**
 * Per-request context.
 *
 * The Express app kept a handful of process-wide things — the SSE client set,
 * in-memory caches, "a job is already running" flags. A Worker isolate is
 * shared by unrelated requests and can disappear between any two of them, so
 * what used to be process state is either moved into D1 or scoped to the
 * request here, via AsyncLocalStorage (available under nodejs_compat).
 *
 * The store carries:
 *   env          the Worker bindings (DB, ASSETS, secrets)
 *   events       live events broadcast during this request (see events.js)
 *   onEvent      set when the client asked for a streamed response
 *   subrequests  outbound fetches made so far (free plan: 50 per request)
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();

/** Free plan allows 50 external subrequests per invocation. Keep headroom. */
export const SUBREQUEST_HARD_LIMIT = 46;

export function currentContext() {
    return als.getStore() || null;
}

export function runWithContext(store, fn) {
    return als.run(store, fn);
}

export function newContext(env, executionCtx) {
    return {
        env,
        executionCtx,
        events: [],
        onEvent: null,
        subrequests: 0,
        startedAt: Date.now(),
    };
}

export function subrequestsUsed() {
    return currentContext()?.subrequests || 0;
}

/** Milliseconds since this request started (wall clock, not CPU). */
export function elapsedMs() {
    const ctx = currentContext();
    return ctx ? Date.now() - ctx.startedAt : 0;
}

export class SubrequestLimitError extends Error {
    constructor() {
        super('Outbound request budget for this step is spent (Workers free plan: 50 per request) — it will continue in the next step');
        this.code = 'SUBREQUEST_LIMIT';
    }
}

let installed = false;

/**
 * Count every outbound fetch against the request's budget, so a pricing run
 * fails one lookup cleanly instead of the platform killing the whole request.
 * Bindings (D1, static assets) do not go through global fetch and are not
 * counted; Cloudflare gives those a separate, much larger allowance.
 */
export function installFetchMeter() {
    if (installed) return;
    installed = true;
    const realFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = function meteredFetch(input, init) {
        const ctx = currentContext();
        if (ctx) {
            if (ctx.subrequests >= SUBREQUEST_HARD_LIMIT) {
                return Promise.reject(new SubrequestLimitError());
            }
            ctx.subrequests++;
        }
        return realFetch(input, init);
    };
}
