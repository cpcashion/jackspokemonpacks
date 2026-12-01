/**
 * Worker entry point.
 *
 * Requests reach this only for /api/*, the app shell (/, /index.html), the
 * service worker, and paths with no static file — everything else (script,
 * styles, icons, manifest) is served straight from Workers static assets
 * without running any code (wrangler.jsonc → assets.run_worker_first).
 */
import { installFetchMeter, newContext, runWithContext } from './compat/context.js';
import app from './app.js';

installFetchMeter();

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Stream-Events',
    'Access-Control-Expose-Headers': 'X-App-Events, X-Cache',
};

const WORKER_PATHS = new Set(['/', '/index.html', '/sw.js']);

function withCors(res) {
    for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
    return res;
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const isApi = url.pathname.startsWith('/api/');

        if (isApi && request.method === 'OPTIONS') return withCors(new Response(null, { status: 204 }));

        return runWithContext(newContext(env, ctx), async () => {
            try {
                // Static files normally never reach the Worker (assets are
                // served first except for run_worker_first paths). If one does
                // — local tooling, a misconfigured route — serve it rather than
                // letting the app's catch-all answer with index.html.
                if (!isApi && env.ASSETS && (request.method === 'GET' || request.method === 'HEAD')
                    && !WORKER_PATHS.has(url.pathname)) {
                    const asset = await env.ASSETS.fetch(request);
                    if (asset.status !== 404) return asset;
                }
                const res = await app.handle(request);
                if (res) return isApi ? withCors(res) : res;
                // No route: let static assets answer (404 if nothing there).
                if (env.ASSETS) return env.ASSETS.fetch(request);
                return new Response('Not found', { status: 404 });
            } catch (err) {
                console.error('Unhandled', err?.stack || err);
                return withCors(Response.json({ error: 'Internal error' }, { status: 500 }));
            }
        });
    },
};
