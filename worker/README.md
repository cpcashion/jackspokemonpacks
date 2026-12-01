# Jack's Pokémon Collection: Cloudflare Workers + D1 (free plan)

This folder is the same app as the Render + Neon version in the repo root,
rebuilt to run free on Cloudflare: one Worker serves the API and the front
end, and the collection lives in a D1 (SQLite) database. Nothing in the repo
root changed. `server.js`, `render.yaml` and the live site keep working until
the DNS is moved.

| Old (Render + Neon)                     | New (Cloudflare, $0)                                           |
|-----------------------------------------|----------------------------------------------------------------|
| Express on a Render web service         | Worker (`src/index.js`, which runs the ported routes in `src/app.js`) |
| Static files served by Express          | Workers static assets (`public/`), free and unmetered           |
| Neon Postgres                           | D1 (`migrations/0001_init.sql`)                                 |
| Photos as base64 text in card rows      | BLOB rows in a D1 `photos` table, served with ETag + immutable caching |
| `sharp` resize/rotate/crop on the server | Done in the browser before upload (`public/worker-tools.js`)    |
| In-process scheduler + keep-alive pings | GitHub Actions daily cron → `/api/cron/refresh-prices`         |
| Server-Sent Events (`/api/events`)      | Events returned with each response, streamed live during scans and jobs |

All 37 Express routes are still there, at the same paths with the same request
and response shapes. Five routes are new: the scan is split into
`scan/closer-look` and `scan/save`, and there are `copies/:id/photo.jpg`,
`photos.list` and `PUT /api/photos/phash`.

## Local development

You need Node 22.13 or newer.

```bash
cd worker
npm install
cp /dev/null .dev.vars          # optional: put local-only secrets here, one NAME=value per line
npm run db:migrate:local        # creates the local D1 database under .wrangler/
npm run dev                     # http://localhost:8787
```

`.dev.vars` is gitignored. To try scanning locally, add `GEMINI_API_KEY=…` to
it. Price lookups work without keys (Pokémon TCG API, TCGdex and Frankfurter
are keyless), and the other keys only add sources.

```bash
npm test          # 38 tests: Miniflare + local D1, every outside API mocked
npm run check     # syntax check of the Worker and front-end scripts
```

The tests cover the app shell, portfolio payload and caching, photos, copies,
duplicate merge, export/import, the scan pipeline (analyze → closer look →
save, multi-card, no card, duplicate copy), the step jobs (price refresh,
re-check, artwork, add-a-list), the cron endpoint's auth, the subrequest
budget, the SQL translator (every query in the app is prepared against real
SQLite), and the Neon → D1 migration.

## Deploying

Everything stays on the free plan, and no payment method is needed.

1. Create a free Cloudflare account.
2. **API token.** Go to My Profile → API Tokens → Create Token → Custom, and give it:
   - Account → Workers Scripts → Edit
   - Account → D1 → Edit
   - Account → Account Settings → Read
3. **GitHub repository secrets** (Settings → Secrets and variables → Actions):
   - `CLOUDFLARE_API_TOKEN`: the token from step 2
   - `CLOUDFLARE_ACCOUNT_ID`: shown on the Workers & Pages overview page
   - `CRON_SECRET`: any long random string, e.g. `openssl rand -hex 32`
4. Run **Actions → Worker deploy → Run workflow**. It also runs on every push
   to `main` that touches `worker/`. The workflow:
   - runs the tests
   - creates the `jackspokemon` D1 database if it doesn't exist yet
   - applies the migrations
   - deploys to `https://jackspokemon.<your-subdomain>.workers.dev`
   - copies `CRON_SECRET` into the Worker

   Until both Cloudflare secrets exist, the workflow skips with a notice and
   stays green.
5. **API keys** live only as Worker secrets. They are never stored in the repo
   or in GitHub. Set them from this folder (`npx wrangler login` first), or in
   the dashboard under Worker → Settings → Variables and Secrets:

   ```bash
   npx wrangler secret put GEMINI_API_KEY     # required for scanning
   npx wrangler secret put POKEMON_TCG_KEY    # optional (higher rate limit)
   npx wrangler secret put SCRYDEX_API_KEY    # optional
   npx wrangler secret put SCRYDEX_TEAM_ID    # optional
   npx wrangler secret put JUSTTCG_API_KEY    # optional
   npx wrangler secret put EBAY_APP_ID        # optional (eBay sold prices)
   npx wrangler secret put EBAY_CERT_ID       # optional
   ```

   Use newly issued keys. The old ones appear in this repo's git history and
   should be rotated.
6. **Daily price refresh.** Add a repository *variable* `WORKER_URL` (the
   workers.dev URL, or `https://jackspokemon.com` after the DNS move). The
   **Worker daily price refresh** workflow then runs at 3:17 AM Central. It
   calls the endpoint in small steps until the pass is done, and the next
   run resumes anything left over. Until `CRON_SECRET` and `WORKER_URL` are
   set, it skips with a notice. Nothing pings the site to keep it awake,
   because Workers don't sleep.

Manual deploy without GitHub: run `npx wrangler login`, then
`npx wrangler d1 create jackspokemon`, put the printed id into
`wrangler.jsonc`, then run `npm run db:migrate:remote` and `npm run deploy`.

## Moving the data from Neon (one time)

`scripts/migrate-neon-to-d1.mjs` does this in three steps. Every step can be
repeated safely, and nothing is sent anywhere until step 3.

```bash
cd worker
npm install --no-save pg
DATABASE_URL='<Neon connection string>' npm run migrate:backup   # → migration-out/neon-backup.json
npm run migrate:convert                                           # → migration-out/sql/*.sql (+ local verification)
# then run the wrangler commands it prints, e.g.
npx wrangler d1 execute jackspokemon --remote --yes --file migration-out/sql/0001.sql
```

- **backup** reads every table from Neon into one JSON file. That file is also
  the private backup of the old database (photos included), so keep it off
  GitHub. `migration-out/` is gitignored, and the file is written with mode
  600. The connection string is never printed.
- **convert** decodes the base64 photos into BLOBs and stores identical photos
  once (a card and its first copy share one). It also normalises timestamps
  to ISO-8601 UTC and keeps card, copy and history ids unchanged, so photo
  URLs and links still work. Before it says anything is ready, it replays the
  schema and the output into a throwaway SQLite database and checks row
  counts, photo sizes, photo references and triggers.
- It works within D1's limits. Each statement stays under 100 KB: large photos
  are written as an INSERT followed by appends. D1's free plan allows 100k
  rows written per day, so if the import needs more than that (very long
  price histories), convert groups the files into "Day 1", "Day 2" and so on.
  Run each day's files at least 24 hours apart. The collection_rev triggers
  are paused during the import so they don't double the write count, and
  they are restored by the last file.
- Photos get no perceptual hash during the import. The first photo audit has
  the browser compute the missing hashes, then it runs as before.

Do the import after the final backup, then compare the card count and total
value with the live site before moving the DNS.

## DNS cutover: Namecheap → Cloudflare

A Worker custom domain needs the domain's DNS hosted on Cloudflare. The
domain stays registered at Namecheap, and DNS hosting on Cloudflare's free
plan costs nothing.

1. In Cloudflare, click **Add a domain**, enter `jackspokemon.com`, and choose
   the Free plan. Cloudflare imports the existing DNS records. Check that any
   mail records (MX/TXT) came across.
2. In Namecheap, go to Domain List → jackspokemon.com → Nameservers → *Custom
   DNS*, and enter the two nameservers Cloudflare shows. The change usually
   takes effect within an hour, and can take up to 24.
3. Once Cloudflare shows the zone as **Active**, go to Worker `jackspokemon` →
   Settings → Domains & Routes → **Add → Custom domain**, and add
   `jackspokemon.com` (and `www.jackspokemon.com` if you want it). Cloudflare
   replaces the old Render CNAME/A records for those names and issues the
   certificate.
4. Set the `WORKER_URL` variable to `https://jackspokemon.com`.
5. After a few days of normal use, suspend the Render service and the Neon
   project. They stay the fallback until then: pointing the custom domain
   back at Render undoes the cutover.

On the custom domain, photos are also cached at Cloudflare's edge, because
the Cache API is active there. On workers.dev, the browser cache does that
job.

## Staying inside the free limits

| Limit (free plan)               | How the app stays under it                                                                 |
|---------------------------------|--------------------------------------------------------------------------------------------|
| 100k Worker requests/day        | One person's collection uses hundreds a day. Static files don't count.                     |
| 10 ms CPU per request           | No image work on the server, because the browser resizes and hashes. The collection payload is served from a cached row. Photos are streamed as stored bytes. |
| 50 subrequests per request      | Long jobs run as resumable steps. A step stops starting new cards after 12 outside calls or 20 s, and a hard meter fails a request before it reaches 46. The browser or the cron calls the next step. |
| 5M D1 rows read/day             | `/api/portfolio` reads 1–2 rows while nothing has changed (`payload_cache`, keyed by a revision counter that triggers maintain). |
| 100k D1 rows written/day        | A daily re-price is about 6 writes per card, so about 6k for 1,000 cards. The import is split into days if needed. |
| 5 GB D1 storage, 2 MB per row   | Photos are about 60–90 KB each plus a 10 KB thumbnail, so 1,000 cards come to about 0.1 GB. Uploads are capped at 1.5 MB. |
| GitHub Actions                  | The repo is public, so Actions minutes are free.                                            |

### Why photos are in D1 and not R2

R2's free tier (10 GB) would also fit. But turning R2 on requires adding a
payment method to the Cloudflare account, and this move is meant to need no
card at all. D1 holds the photos comfortably: about 0.1 GB per 1,000 cards
against 5 GB. They are served with a strong ETag (computed once at write),
`Cache-Control: private, max-age=31536000, immutable`, and a 304 path, so a
browser fetches each photo once. If the collection ever outgrows D1,
`src/photos.js` is the only file that reads or writes photo bytes.

## What behaves differently from the Render app

- **Live updates from another device** used to arrive instantly over SSE.
  Now each response carries the events it caused, and scans and jobs stream
  their progress live, so the scanning screen and progress bars look the
  same. A change made on another phone shows up on reload or at the next
  5-minute refresh.
- **"Refresh prices" from the app** runs while the app is open. If you close
  it partway through, the daily cron finishes the rest. On Render it
  continued on the server.
- **Photos are prepared in the browser.** The browser resizes, rotates and
  crops them before upload. Results are equivalent but not byte-identical to
  `sharp`'s.
- **Download all photos (zip)** is built in the browser from the photo URLs.
  `/api/portfolio/photos.zip` answers 501, and the app no longer calls it.
- **`export.json?photos=1`** (embedding every photo in the JSON) answers 400,
  because one response can't carry them within the limits. The plain export,
  the photo zip and import, including old exports with embedded photos, all
  still work.
- **"Extract cards from source photos"** (re-cropping old multi-card photos on
  the server) answers 501, because it needs server-side image processing.
  New multi-card scans are cropped in the browser, so this only affected old
  uploads.
- **Upload API.** `/api/portfolio/upload` now only analyses the photo. The
  browser then saves each card with `scan/save`. Only the bundled front end
  uses these endpoints.
- The **photo audit's merge step** isn't wrapped in a single transaction (D1
  has no interactive transactions). If it is interrupted, run the audit
  again: it regroups whatever is left.
