/**
 * Test harness: bundles the Worker exactly as wrangler would (esbuild, ESM,
 * workerd conditions), runs it in Miniflare (the same workerd runtime as
 * production) with a local D1 and the static assets, applies the migration,
 * and routes every outbound fetch to a mock so tests never touch the network.
 */
import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { readFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

let bundlePath = null;
async function bundle() {
    if (bundlePath) return bundlePath;
    const dir = join(ROOT, '.wrangler', 'test');
    mkdirSync(dir, { recursive: true });
    bundlePath = join(dir, 'worker.mjs');
    await build({
        entryPoints: [join(ROOT, 'src/index.js')],
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        target: 'es2022',
        conditions: ['workerd', 'worker', 'browser'],
        mainFields: ['module', 'main'],
        external: ['node:*'],
        outfile: bundlePath,
        logLevel: 'error',
    });
    return bundlePath;
}

/** Split a migration file into statements, keeping trigger bodies whole. */
export function splitSql(sql) {
    const lines = sql.split('\n').filter(l => !l.trim().startsWith('--'));
    const out = [];
    let buf = '';
    let inTrigger = false;
    for (const line of lines) {
        buf += line + '\n';
        if (/^\s*CREATE TRIGGER/i.test(line)) inTrigger = true;
        if (inTrigger) {
            if (/\bEND;\s*$/i.test(line)) { out.push(buf.trim()); buf = ''; inTrigger = false; }
        } else if (/;\s*$/.test(line)) {
            out.push(buf.trim()); buf = '';
        }
    }
    if (buf.trim()) out.push(buf.trim());
    return out.filter(s => s && !/^PRAGMA/i.test(s));
}

/**
 * @param {object} opts
 * @param {(req: Request) => Response|Promise<Response>} [opts.outbound] mock for external fetches
 * @param {Record<string,string>} [opts.bindings]
 */
export async function startWorker({ outbound, bindings = {} } = {}) {
    const calls = [];
    const mf = new Miniflare({
        modules: true,
        scriptPath: await bundle(),
        compatibilityDate: '2025-09-01',
        compatibilityFlags: ['nodejs_compat'],
        d1Databases: ['DB'],
        assets: {
            directory: join(ROOT, 'public'),
            binding: 'ASSETS',
            routerConfig: { has_user_worker: true, invoke_user_worker_ahead_of_assets: true },
        },
        bindings: { D1_DATABASE_NAME: 'jackspokemon', ...bindings },
        outboundService: async (req) => {
            calls.push(req.url);
            if (outbound) return outbound(req);
            return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        },
    });
    const db = await mf.getD1Database('DB');
    for (const stmt of splitSql(readFileSync(join(ROOT, 'migrations/0001_init.sql'), 'utf8'))) {
        await db.prepare(stmt).run();
    }
    const base = 'http://jackspokemon.test';
    // Miniflare bundles its own undici, so a FormData built here would not be
    // recognised; serialise it to bytes + boundary first.
    const fetchW = async (path, init = {}) => {
        if (init.body instanceof FormData) {
            const encoded = new Response(init.body);
            const headers = new Headers(init.headers);
            headers.set('content-type', encoded.headers.get('content-type'));
            init = { ...init, headers, body: new Uint8Array(await encoded.arrayBuffer()) };
        }
        return mf.dispatchFetch(base + path, init);
    };
    return { mf, db, fetch: fetchW, calls, dispose: () => mf.dispose() };
}

export function decodeEvents(res) {
    const value = res.headers.get('X-App-Events');
    if (!value) return [];
    const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
}

export async function readNdjson(res) {
    const text = await res.text();
    const lines = text.split('\n').filter(Boolean).map(l => JSON.parse(l));
    return { events: lines.filter(l => l.event).map(l => l.event), final: lines.find(l => 'result' in l) };
}

/** A tiny valid JPEG (1×1). */
export const TINY_JPEG = Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
    'base64');
