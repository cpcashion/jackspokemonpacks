/**
 * Just enough of Express to run the existing route handlers unchanged on a
 * Worker: an ordered router with `:param` and `*` paths (matched in
 * registration order, like Express), middleware chains with next(), and
 * req/res objects with the members the handlers use.
 *
 * Responses are built into a fetch Response. When the request carries
 * `X-Stream-Events: 1`, the response is an NDJSON stream instead: one
 * {"event": …} line per broadcast as it happens, then a final
 * {"status": n, "result": …} line with what the handler would have sent.
 */
import { encodeEventsHeader, EVENTS_HEADER } from './events.js';
import { currentContext } from './context.js';

function compilePath(path) {
    if (path === '*') return { regex: /^(.*)$/, keys: ['0'] };
    const keys = [];
    let pattern = '';
    for (const segment of path.split('/').filter(Boolean)) {
        pattern += '\\/';
        pattern += segment.replace(/:([A-Za-z_][A-Za-z0-9_]*)|\*|[.+?^${}()|[\]\\]/g, (m, key) => {
            if (key) { keys.push(key); return '([^\\/]+?)'; }
            if (m === '*') { keys.push(String(keys.length)); return '(.*)'; }
            return `\\${m}`;
        });
    }
    return { regex: new RegExp(`^${pattern || '\\/'}\\/?$`, 'i'), keys };
}

function parseQuery(searchParams) {
    const query = {};
    for (const [key, value] of searchParams) {
        if (key in query) query[key] = [].concat(query[key], value);
        else query[key] = value;
    }
    return query;
}

async function parseBody(request, req) {
    const type = (request.headers.get('content-type') || '').toLowerCase();
    if (request.method === 'GET' || request.method === 'HEAD') return;
    try {
        if (type.includes('application/json')) {
            const text = await request.text();
            req.rawBody = text;
            req.body = text ? JSON.parse(text) : {};
        } else if (type.includes('multipart/form-data') || type.includes('application/x-www-form-urlencoded')) {
            const form = await request.formData();
            req.body = {};
            req.files = {};
            for (const [key, value] of form) {
                if (typeof value === 'string') {
                    req.body[key] = value;
                } else {
                    const buffer = new Uint8Array(await value.arrayBuffer());
                    (req.files[key] ||= []).push({
                        fieldname: key,
                        originalname: value.name || key,
                        mimetype: value.type || 'application/octet-stream',
                        size: buffer.length,
                        buffer,
                    });
                }
            }
        }
    } catch (err) {
        req.bodyError = err;
        req.body = {};
    }
}

class Res {
    constructor({ stream }) {
        this.statusCode = 200;
        this.headers = new Headers();
        this.headersSent = false;
        this.finished = false;
        this.stream = stream;
        this.chunks = [];
        this.locals = {};
        this._done = null;
        this.done = new Promise((resolve) => { this._done = resolve; });
        this.writer = null;
        this.encoder = new TextEncoder();
    }

    status(code) { this.statusCode = code; return this; }
    setHeader(k, v) { this.headers.set(k, String(v)); return this; }
    set(k, v) {
        if (typeof k === 'object') { for (const [a, b] of Object.entries(k)) this.setHeader(a, b); return this; }
        return this.setHeader(k, v);
    }
    header(k, v) { return this.setHeader(k, v); }
    getHeader(k) { return this.headers.get(k); }
    removeHeader(k) { this.headers.delete(k); }
    type(t) { return this.setHeader('Content-Type', t.includes('/') ? t : `application/${t}`); }
    sendStatus(code) { return this.status(code).send(String(code)); }
    redirect(a, b) {
        const [code, url] = typeof a === 'number' ? [a, b] : [302, a];
        this.status(code).setHeader('Location', url);
        return this.end();
    }

    json(body) {
        if (this.stream) return this._finishStream(body);
        if (!this.headers.has('Content-Type')) this.setHeader('Content-Type', 'application/json; charset=utf-8');
        return this.end(JSON.stringify(body));
    }

    send(body) {
        if (body === undefined || body === null) return this.end();
        if (typeof body === 'object' && !(body instanceof Uint8Array) && !(body instanceof ArrayBuffer)) return this.json(body);
        if (this.stream) return this._finishStream(typeof body === 'string' ? body : null);
        if (typeof body === 'string' && !this.headers.has('Content-Type')) this.setHeader('Content-Type', 'text/html; charset=utf-8');
        if (body instanceof Uint8Array && !this.headers.has('Content-Type')) this.setHeader('Content-Type', 'application/octet-stream');
        return this.end(body);
    }

    writeHead(status, headers = {}) {
        this.statusCode = status;
        for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
        return this;
    }

    write(chunk) {
        if (this.finished) return false;
        this.chunks.push(typeof chunk === 'string' ? this.encoder.encode(chunk) : chunk);
        return true;
    }

    end(body) {
        if (this.finished) return this;
        if (body !== undefined && body !== null) this.write(body);
        this.finished = true;
        this.headersSent = true;
        this._done({ kind: 'buffered' });
        return this;
    }

    // ── streaming mode ────────────────────────────────────────────
    startStream() {
        const { readable, writable } = new TransformStream();
        this.writer = writable.getWriter();
        this.readable = readable;
        this.headersSent = true;
        this._done({ kind: 'stream' });
    }

    emitLine(obj) {
        if (!this.writer || this.closed) return;
        this.writer.write(this.encoder.encode(`${JSON.stringify(obj)}\n`)).catch(() => {});
    }

    _finishStream(result) {
        if (this.finished) return this;
        this.finished = true;
        this.emitLine({ status: this.statusCode, result });
        this.closed = true;
        this.writer?.close().catch(() => {});
        return this;
    }
}

function bodyOf(res) {
    if (!res.chunks.length) return null;
    if (res.chunks.length === 1) return res.chunks[0];
    const total = res.chunks.reduce((n, c) => n + c.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of res.chunks) { out.set(c instanceof Uint8Array ? c : new Uint8Array(c), offset); offset += c.byteLength; }
    return out;
}

export function createApp() {
    const routes = [];

    const register = (method) => (path, ...handlers) => {
        const { regex, keys } = compilePath(path);
        routes.push({ method, path, regex, keys, handlers: handlers.flat() });
        return app;
    };

    const app = {
        routes,
        get: register('GET'),
        post: register('POST'),
        put: register('PUT'),
        patch: register('PATCH'),
        delete: register('DELETE'),
        all: register('ALL'),

        match(method, pathname) {
            for (const route of routes) {
                if (route.method !== 'ALL' && route.method !== method
                    && !(method === 'HEAD' && route.method === 'GET')) continue;
                const m = route.regex.exec(pathname);
                if (!m) continue;
                const params = {};
                route.keys.forEach((k, i) => {
                    try { params[k] = decodeURIComponent(m[i + 1] ?? ''); } catch { params[k] = m[i + 1] ?? ''; }
                });
                return { route, params };
            }
            return null;
        },

        /** Run a request through the router. Returns null when no route matched. */
        async handle(request) {
            const url = new URL(request.url);
            const found = app.match(request.method, url.pathname);
            if (!found) return null;

            const headers = {};
            request.headers.forEach((v, k) => { headers[k] = v; });
            const req = {
                method: request.method,
                url: url.pathname + url.search,
                originalUrl: url.pathname + url.search,
                path: url.pathname,
                hostname: url.hostname,
                protocol: url.protocol.replace(':', ''),
                query: parseQuery(url.searchParams),
                params: found.params,
                headers,
                body: {},
                files: undefined,
                ip: headers['cf-connecting-ip'] || '',
                get(name) { return headers[String(name).toLowerCase()]; },
                header(name) { return headers[String(name).toLowerCase()]; },
                on() {},
                raw: request,
            };
            await parseBody(request, req);

            const stream = headers['x-stream-events'] === '1' && url.pathname.startsWith('/api/');
            const res = new Res({ stream });
            const ctx = currentContext();

            if (stream) {
                res.startStream();
                if (ctx) ctx.onEvent = (event) => res.emitLine({ event });
                // Anything broadcast before the stream opened.
                for (const event of ctx?.events || []) res.emitLine({ event });
                if (ctx) ctx.events = [];
            }

            const run = (async () => {
                // Express middleware calls next() without returning it, so the
                // chain is tracked here: every handler started is awaited.
                const handlers = found.route.handlers;
                const pending = [];
                let index = 0;
                const next = (err) => {
                    if (err) return Promise.reject(err);
                    const handler = handlers[index++];
                    if (!handler) return Promise.resolve();
                    const p = Promise.resolve().then(() => handler(req, res, next));
                    pending.push(p);
                    return p;
                };
                next();
                while (pending.length) await pending.shift();
            })().catch((err) => {
                console.error(`[${request.method} ${url.pathname}]`, err?.stack || err);
                if (!res.finished) res.status(500).json({ error: err?.message || 'Internal error' });
            }).finally(() => {
                // A handler that returned without answering.
                if (!res.finished) {
                    if (res.chunks.length) res.end();
                    else res.status(204).end();
                }
                if (res.stream && !res.closed) res._finishStream(null);
            });

            const outcome = await Promise.race([res.done, run.then(() => res.done)]);
            // Let work that continues after the answer finish (bounded by the
            // platform's waitUntil allowance).
            ctx?.executionCtx?.waitUntil?.(run);

            if (outcome.kind === 'stream') {
                const h = new Headers({
                    'Content-Type': 'application/x-ndjson; charset=utf-8',
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options': 'nosniff',
                });
                return new Response(res.readable, { status: 200, headers: h });
            }

            await run.catch(() => {});
            const events = encodeEventsHeader(ctx?.events);
            if (events) res.headers.set(EVENTS_HEADER, events);
            const status = res.statusCode;
            const body = (status === 204 || status === 304 || request.method === 'HEAD') ? null : bodyOf(res);
            return new Response(body, { status, headers: res.headers });
        },
    };
    return app;
}

/** express.json() and friends: the body is parsed before routing. */
export function json() { return (req, res, next) => next(); }
export function raw() { return (req, res, next) => next(); }
