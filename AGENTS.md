# AGENTS.md

This file provides guidance to Codex (Codex.ai/code) when working with code in this repository.

## Doc routing — read the smallest path

| Task | Read |
| --- | --- |
| What this is / architecture / data flow | this file |
| Commands | this file (`## Commands`) |
| Signal rules, severities, thresholds | `src/signals.js` (one module, all rules) |
| Which RUM sessions count and which are "automated" (crawlers), and why | `src/bots.js` (the two browser rules, with the 2026-10-29 measurements behind them); the `Crawlers are counted as people by RUM` gotcha below |
| Planned work / why a thing is shaped this way | `docs/actionability-spec.md` |
| Secrets / env | this file (`## Secrets`) |
| Deploy | `deploy.sh` / `deploy.ps1` (+ README) |
| Home-screen icons / manifest / splash screens | `scripts/generate-icons.mjs` (regen with `npm run icons`) |
| Content / marketing / SEO / KPI docs | N/A — internal WAF-gated dashboard, not a marketing surface |
| Measurement data | the D1 database (`schema.sql`: `daily_traffic`, `daily_referrers`, `daily_query_pages`, `daily_keywords`, `daily_pages`, `daily_zone_bots`, `daily_zone_dims`, `daily_rum_filter`, `daily_browser_current`, `daily_r2_summary`, `daily_r2_ops`, `daily_r2_objects`, `daily_r2_dims`, `daily_forum_activity`, `daily_bing_summary`, `daily_bing_keywords`, `runs`), not docs |
| Making the dashboard actionable / open design work | `docs/actionability-spec.md` (items 1–8, 12–17 implemented; 9, 10, 11 and 18 proposed) |
| Which page ranks for a query, per-page opportunity lists, split (cannibalized) queries | `src/opportunities.js` (`groupQueryPages`, `attachPages`, `rankPageOpportunities`, `findCannibalized`) fed by `daily_query_pages`; the pull is `queryQueryPages` in `src/gsc.js` |
| What counts as a search "opportunity", and which of the two kinds it is | `src/opportunities.js` — one classifier, imported by both `index.js` and `render.js` |
| Expected CTR by position, and where the benchmark came from | `src/opportunities.js` (`CTR_ANCHORS`, sourced and dated in the comment above it) |
| How many search queries are stored per site, and why that number | `src/gsc.js` (`KEYWORD_ROW_LIMIT`) |
| RUM numbers that are round (1,000s) or zero, sampling guard, repairing bad nights | the `A sampled RUM answer is retried, then written and flagged` gotcha below, `src/cloudflare.js` (`rumSamplingProblem`), `GET /backfill-rum` + `npm run backfill:rum` |
| Why a night's writes are chunked, and the ordering rule that makes it safe | `src/index.js` (`D1_MAX_BATCH_STATEMENTS`, `batchInChunks`), asserted by `scripts/write-check.mjs` |
| Declining to pursue a query on a given site | `src/config.js` (`queryDenyPatterns`, shipped unset) |
| R2 bucket stats (storage, ops by billing class, cost estimate, objects read from the bucket), edge cache status | `src/r2.js` + `r2Bucket`/`r2Account` on a `SITES` row; checked by `scripts/r2-check.mjs` |
| Forum user login/activity stats | `src/discourse.js` + `FORUMS` in `src/config.js` — no API key, see the note below |
| Bing Search stats | `src/bing.js` + `bing` field in `src/config.js` — a flat API key (`BING_API_KEY`), not OAuth, see the note below |
| Why the Bing pull runs in GitHub Actions instead of the Worker's own cron | the note on `runBingDaily` in `src/index.js`, and `scripts/bing-pull.mjs` / `.github/workflows/bing-pull.yml` |
| Re-checking which sites Bing verifies, against `SITES` | `GET /bing-sites?key=…` (`diffBingSites` in `src/bing.js`) |
| Phone layout (what folds, sticky domain headings, size minimums) | the last `@media (max-width:560px)` block in `src/render.js`; `details.detail` folds on phones only and is always open above 560px. Guards in `scripts/render-check.mjs` |
| How the cards are grouped and ordered on the page | `groupByDomain` in `src/index.js` (+ `registrableDomain` in `src/config.js`) |
| Everything else | this file |

## What this is

A single Cloudflare Worker that powers **https://stats.davidveksler.com** — a daily
per-domain dashboard of traffic + referrers (Cloudflare Web Analytics) and search
keywords (Google Search Console). No framework, no build step beyond wrangler's esbuild
bundling. Plain ES modules under `src/`.

`public/` holds static "Add to Home Screen" assets (favicons, apple-touch-icons, manifest
icons, Apple splash screens) served directly by Workers Static Assets (`wrangler.jsonc`
`assets.directory`) — these never touch `src/index.js`. Every file in `public/` is generated
by `scripts/generate-icons.mjs`; re-run `npm run icons` after changing the brand mark or
colors, never hand-edit files under `public/` or `src/appleSplashLinks.js`.

## Commands

```sh
./deploy.sh                     # canonical deploy: token, ensure secrets, deploy, verify /health
./deploy.sh --refresh           # deploy, then trigger a live pull (/run) and print JSON result
./deploy.sh --gsc-key key.json  # also (re)set the GSC_SA_KEY secret
./deploy.sh --schema            # also (re)apply schema.sql (best-effort; see D1 gotcha below)
npm run refresh                 # trigger /run without deploying; reads .deploy/refresh_key.txt
npm run tail                    # live Worker logs (npx wrangler tail)
```

`npm run check` covers syntax, the browser rules (`scripts/bots-check.mjs`, the real 2026-10-29
version and segment shapes — a rule that counts a crawler fills the page with fiction, one that drops
real visitors hides the audience), the aggregation layer above it (`scripts/dashboard-check.mjs`
drives `loadDashboard` against a stubbed D1: counted rows shown as stored, automated beside them,
pre-rule rows dropped, and the signal rules exercised end-to-end against the 2026-08-13 fixtures), the **write** path
(`scripts/write-check.mjs` drives `runDaily` against a stubbed D1, Cloudflare and Search Console —
it is the only check that touches writes, and it exists because the night's batch is now chunked;
see the chunked-write gotcha below), and a render smoke test.
`node scripts/dashboard-check.mjs --signals` prints the signal list those fixtures produce, and
`--opportunities` prints both ranked opportunity classes; between them they are the fastest way to
see what a rule, threshold or CTR-curve change does. `node scripts/write-check.mjs --verbose` prints
the shape of a night's write (statements, batches, statements per table), which is the fastest way to
see what moving `KEYWORD_ROW_LIMIT` or `D1_MAX_BATCH_STATEMENTS` costs.
`npm run preview` writes `.preview/dashboard.html`
for inspection without deploying (the WAF blocks non-browser user agents on the live host, so parse
the file rather than curling the site). `npm run backfill:rum` calls the guarded `GET /backfill-rum`
once per night for the last 8 nights (or `--dates a,b`): the Worker re-reads each window and rewrites
that night's RUM rows itself, refusing any window Cloudflare now only serves sampled. Beyond that, verification is
end-to-end: hit `/run` and read the returned `{gscOk, totalVisits, humanVisits, botVisits, notes}`,
or inspect the `runs` table in D1. `npm run dev` runs
`wrangler dev` locally, but the data pulls need the real secrets and network.

## Data flow (the big picture)

The Worker has three entry points in `src/index.js`:

- **`scheduled`** (cron `0 13 * * *`; a second cron `0 17 * * *` only retries after a RUM-sampling failure, see the
  sampled-RUM gotcha) and **`GET /run?key=…`** both call `runDaily(env)`, which:
  1. `pullTraffic()` (`cloudflare.js`) → Cloudflare GraphQL → 24h sessions, split by the browser rules
     (`bots.js`) into **counted** (stored in `daily_traffic`/`daily_referrers`/`daily_cf_pages`) and
     **automated** (stored beside them in `daily_rum_filter`).
  2. `queryQueryPages()` (`gsc.js`) → Google Search Console → top (query, page) pairs, from which the
     per-query rows are **derived** (`summarizeQueryPages`) rather than fetched — see the query-to-page
     gotcha below; plus `queryPages()` for per-page totals (only if `GSC_SA_KEY` set).
  3. Writes one snapshot per domain into **D1** (`daily_traffic`, `daily_referrers`, `daily_query_pages`,
     `daily_keywords`, `daily_pages`, `daily_search_summary`, `daily_rum_filter`, `daily_browser_current`),
     plus a `runs` row.
  4. `sendNtfy()` pushes a summary to `ntfy.sh/$NTFY_TOPIC`.
- **Bing's pull is a scheduled GitHub Action, not a Worker cron** (`.github/workflows/bing-pull.yml`,
  `scripts/bing-pull.mjs`) — moved out 2026-09-11 after confirming Bing throttles every call routed
  through Cloudflare Workers' shared egress IPs (`ErrorCode 17 "ThrottleIP"`), independent of this
  account, key, or pacing: the identical `GetUserSites` call from a non-Cloudflare IP succeeded
  instantly. The Action fetches with the same `queryRankAndTraffic`/`queryKeywords` from `src/bing.js`
  and **`POST`s the raw per-URL results** to `POST /ingest-bing?key=…`, which does only the
  merge-and-write half (`ingestBingDaily` in `src/index.js`) — no fetch, no Bing IP to be throttled on.
  `runBingDaily(env)` and **`GET /run-bing?key=…`** still exist (kept as a manual diagnostic, e.g. to
  re-test whether Cloudflare's range is ever unblocked) but are expected to fail with `ThrottleIP` from
  inside the Worker. There is no longer a second cron in `wrangler.jsonc`. Writes only
  `daily_bing_summary`/`daily_bing_keywords` and does not touch `runs` or send an ntfy push, same as
  before.
- **`GET /bing-sites?key=…`** (same `REFRESH_KEY` guard, writes nothing) returns Bing's
  `GetUserSites` list plus `diffBingSites(SITES, verified)` — `ok` / `stale` (a config string Bing no
  longer returns, with the URL it does have for that host) / `missing` (a host this dashboard already
  covers, aliases included, that Bing verifies and no `bing` field pulls) / `untracked` (verified in
  Bing, on no `SITES` row — a dashboard decision, not a mapping fix). This is how the periodic
  Bing re-sync the section below asks for is actually run: one guarded request, no live key pasted
  into a local script. The response names every site in the Bing account, which is why it is guarded.
- **`GET /`** calls `loadDashboard()` → reads the latest snapshot from D1 → `computeSignals()` (`signals.js`) ranks what needs doing → `renderDashboard()` (`render.js`) returns a self-contained HTML page. The page is served from stored snapshots (not live pulls), which is what makes 14-day sparklines possible. `GET /api/json` returns the same data; `GET /health` returns `ok`.

**The signal engine** (`src/signals.js`) is where every rule lives. `computeSignals` is a **pure function of rows `loadDashboard` has already read** — it queries nothing — which is what lets `runDaily` reuse it for the ntfy push instead of growing a second copy of the rules. When a rule needs more history, **widen an existing read rather than adding a query** (`daily_zone_status` was widened from latest-day to the history window for the `error-spike` baseline). Signals are `{ severity, kind, host, headline, evidence, action, href, recurrence }`, severity 1 = act today, 2 = look at it, 3 = context; the top three severity-1/2 signals render as "Today's actions" above the KPI tiles, and the top severity-1 signal is appended to the ntfy push. `recurrence` is read from what `daily_signals` persisted (consecutive prior nights the same kind and host fired) — nothing guesses it, because a wrong "3rd consecutive day" is worse than an absent one.

**Cards are laid out domain-first.** `groupByDomain` (`src/index.js`) puts every host of a
registrable domain (`registrableDomain` in `src/config.js` — the naive last-two-labels rule, correct
for every host in `SITES` because they all sit under single-label suffixes; a `.co.uk`-shaped host
would need the Public Suffix List, not another hand-list) into one contiguous run, orders the runs by
the domain's aggregate of the active sort metric, and orders hosts inside a run by theirs. `render.js`
draws one grid per run under a heading naming the domain, its site count, and its total *in that
class's unit*. Two things to preserve: grouping runs **inside a measurement class**, so a domain
owning both a RUM host and a zone host (freecapitalists.org owns library.) gets a run in each section
rather than one ranking that adds HTTP requests to sessions; and the renderer **reads the order rather
than re-deriving it** (`domainRuns` only breaks a run where `site.domain` changes), so the page and
`/api/json` cannot disagree about which domain outranks which. The group metric is the same metric its
cards are ranked by — for `sort=change` that is the best single host gain, not a sum of ratios across
hosts of wildly different size, which would mean nothing.

**Two measurement classes, never mixed.** `loadDashboard` partitions `SITES` on
`site.trafficSource` into `measurement: "rum"` and `measurement: "zone"` (the `measurementOf`
helper — derived from config, never from a hostname; `site.zoneSourced` is the same fact as a
boolean). Every session-shaped aggregate in `totals.*` — `visits`, `views`, `pagesPerSession`,
`previousVisits`, `sourceMix`, and the crawler/partial counters — reduces over **RUM sites only**.
Zone volume is reported beside it in `totals.zone = { visits, requests, bytes, sites, hosts }`,
rendered as its own strip under the KPI tiles and its own `Zone-log measurement` card section, and
`options.sort` ranks within a class rather than across it. Why: a zone host has no RUM beacon, so
its numbers are HTTP request counts out of the zone log and its "visits" is Cloudflare's arrival
heuristic over those requests (crawler fetches of `robots.txt` included). They are not sessions and
are not comparable to them. Summing them produced a headline "pages / session" of 10.4 on
2026-08-13 — 20,897 "pageviews" of which 19,506 were library.freecapitalists.org HTTP requests —
against a true RUM figure of 1.46 over 953 sessions. Zone-sourced sites are not dropped: zone logs
are the only instrumentation those hosts have. They are reported in their own units.

The **search-opportunity classifier lives once**, in `src/opportunities.js` (`classifyOpportunity`
plus its named thresholds; `isOpportunity` is the boolean form and `rankOpportunities` the sorted
form). `loadDashboard` uses it for `site.opportunities` and the headline counts, `render.js` uses it
for the badge, `signals.js` reads the ranked lists, and the footer prose interpolates the same
constants. It used to exist twice, over different row sets, so the headline count could exceed the
visible badges with no way to tell that from a bug.

**Every KPI tile carries a comparator**, built in `loadDashboard` from history it has already read —
`totals.trend` holds 14-day **medians** for sessions, pageviews, search and AI (one crawler night of 4,244
had pulled the mean to 753 against a usual ~490) and 14-snapshot means for Google, and no new query was added for any of them. A number that
answers none of *is this normal? / what changed? / what do I do?* is decoration, so a bare figure on
a tile is a bug, not a style choice.

**R2-backed hosts get the bucket's own analytics beside the zone log.** library.freecapitalists.org
moved to the R2 bucket `freecapitalists-library` on 2026-09-27, served through an R2 custom domain on
the same zone, so the zone pull keeps working unchanged. A `SITES` row with `r2Bucket` (+ `r2Account`)
also gets `pullR2` (`src/r2.js`): one aliased GraphQL request against the account-scoped
`r2OperationsAdaptiveGroups`/`r2StorageAdaptiveGroups` datasets for the day's operations by
(actionType, actionStatus), R2 status codes, eyeball regions, the top GetObject keys, month-to-date ops
and the latest storage sample. Stored in `daily_r2_summary`/`_ops`/`_objects`/`_dims`, rendered as an
R2 panel plus details on the zone card, and returned from `/run` as `r2Buckets`. Rules to keep: (1) R2
operations and zone edge requests are **different populations** (R2 sees cache misses plus S3-API
calls that never touch the zone; the zone sees every edge hit) and are never added, subtracted or
divided into each other; the cache figure comes from the zone log's own `cacheStatus`
(`daily_zone_dims`, `summarizeCache`). (2) Op classes and prices in `R2_PRICING` are verbatim from
Cloudflare's pricing page with the date read; an op type the page does not list is `unlisted`, never
guessed into a class. The cost line is an upper-bound estimate (errors counted, decimal GB), labelled
as not a bill. (3) R2 DELETEs are gated on a successful pull, like the GSC tables.

**Forum activity (Discourse) is a third, independent pull**, alongside Cloudflare/RUM and GSC —
`FORUMS` in `src/config.js`, pulled by `src/discourse.js`, stored in `daily_forum_activity`,
rendered as its own "Forum activity (Discourse)" section below the zone-log section rather than
folded into `sites`. It answers "how many people logged in / signed up," which SITES (traffic +
search) has no notion of. **No API key**: `pullForumStats` reads each forum's public
`/about.json`, whose `about.stats` object already carries the exact rolling-window counters
(`active_users_last_day/7_days/30_days`, `users_count`, `users_last_day/7_days/30_days`) Discourse's
own admin dashboard shows, served to anonymous requests on both live forums as of 2026-08-21. This
was a deliberate choice over paginating the admin-only `/admin/users/list/active.json` (which the
admin UI links to) — that endpoint needs an Admin API key and, at up to 59,639 users, would need
many paginated requests to answer the same three numbers about.json gives in one anonymous call.
Two read-only (`global:read`, GET-only) API keys were created and then revoked the same day once
the about.json approach proved sufficient — if `/admin/users/list/active.json` or
`/admin/reports/*.json` (visits, signups, dau_by_mau) are ever needed for a richer forum card, the
Rails-runner recipe for minting a scoped key lives in this session's history, not in this repo.
If a forum ever sets `login_required` or otherwise hides its about stats, the pull starts failing
loudly (a note in the `runs` table) rather than silently zeroing — see `parseAboutStats` in
`discourse.js` and `scripts/discourse-check.mjs`.

**Bing Search is a fourth, independent pull**, per-site rather than estate-wide like Discourse —
sites opt in via an optional `bing` property in `src/config.js`, pulled by `src/bing.js`, stored in
`daily_bing_summary`/`daily_bing_keywords`, and rendered on that site's own card (a "Bing Search"
stat row plus a "Top search queries (Bing)" panel) rather than merged into that site's Google Search
figures above it. Per site it is a different search engine's audience measured by a different tool,
and combining the two there would repeat the RUM/zone population-mismatch mistake documented above.
**The one deliberate exception is the page-level "Search clicks"/"Search impressions" KPI tiles**
(`render.js`, `renderDashboard`): those two sum Google's `daily_search_summary` totals with every
site's `bingSummary` clicks/impressions, because at the estate level "how much search traffic in
total" is a real question a reader asks, and it's summed there instead of forcing them to add two
tiles by hand. Both tiles' subtitles name the Google/Bing split whenever any site has Bing data
(`hasBingSite`), so the combination is never silent. The **Search CTR · position** tile (one tile since
2026-09-24, `searchQualityTile` in `render.js`) extends the same sum to its headline CTR only: Google +
Bing whole-corpus clicks over impressions, the same populations as the two tiles beside it. Position is
**never pooled**: the headline is Google's median, and Bing's median (`totals.bingMedianPosition`, over
Bing's own stored query rows' `AvgImpressionPosition`, same `POSITION_MIN_IMPRESSIONS` floor, the `-1`
sentinel skipped) sits on its own line. The expected-CTR comparator and the 14-snapshot mean stay
Google-only and sit on the Google line, because `expectedCtr()` is a Google-CTR curve and no Bing
history is read. Per-site cards stay unmerged. Auth is a single flat
`BING_API_KEY` (Settings → API Access in Bing Webmaster Tools), not OAuth, and one key covers every
site verified under that Bing account — see `getUserSites` in `bing.js` for discovering the exact
`Url` string a site is registered under (Bing 400s on anything else, the same intolerance GSC has
for its `gsc` property). Which of `SITES` actually has a Bing Webmaster Tools property was discovered
live with a real `BING_API_KEY` on 2026-08-26 and re-synced 2026-08-27 (the account's verified list grew
from 9 sites to 24 in that one day — **re-run `getUserSites` periodically rather than assuming the
2026-08-27 list is final**), not guessed from the `gsc` list — the two tools are verified independently.
17 `SITES` entries carry a `bing` property as of the 2026-08-27 sync, four of them (archive.
freecapitalists.org, mises.freecapitalists.org, forum.freecapitalists.org, peikofflibrary.com) added as
brand-new `SITES` rows that same day — **only because the search-console MCP's `list_sites` also showed
a dedicated GSC property for that exact host**, not on Bing verification alone: adding a site to the
dashboard is a bigger decision (traffic tracking, a card on the page) than adding one more data source
to a site already tracked, so it needed both tools to agree before promoting anything. `mises.
freecapitalists.org` is GSC- and Bing-verified as `http://`, not `https://`, on both — kept exactly as
returned. `forum.freecapitalists.org` now has both a `SITES` row (traffic/search) and its pre-existing
`FORUMS` row (Discourse login/activity) — independent pulls about the same host, not a conflict.
Left deliberately untracked because Bing and GSC don't agree on the same exact host, re-verified
2026-08-27 against both tools: `mises.org` (GSC-verified; **present in the Bing account but with
`IsVerified: false`**, so there is nothing to pull until someone completes verification there —
"not in Bing" was the 2026-08-26 reading and is not quite what the account says), `fee.org` and
`liberty.me`/`tucker.liberty.me` (Bing-verified, no GSC property at all), `theobjectivestandard.com`
(Bing verifies the apex; GSC instead verifies a *different* host, `2020.theobjectivestandard.com` —
the two tools cover different parts of that domain, so neither could be added without picking one
arbitrarily), and `quotes.freecapitalists.org` (Bing-verified; **no dedicated GSC property, but the
`sc-domain:freecapitalists.org` property does cover it**, the same parent-plus-`gscPageFilter` shape
`davidveksler.freecapitalists.org` already uses — so unlike the others this one is a live candidate
for a `SITES` row rather than a dead end. Adding it is a dashboard decision (a new card, traffic
tracking) and is David's call, not an agent's). **`objectivismonline.com` used to expose a real gap
in the single-string `bing` field** and no longer does: it is Bing-verified as its own URL-prefix
property, separate from `forum.objectivismonline.com`'s, while the GSC row above covers both under
one `sc-domain:` property — so that row's Bing figures were the forum's alone. `bing` now accepts an
**array** of URL strings, and `runBingDaily` pulls each and merges them into the one row per
(date, host) the schema stores: `mergeBingSummaries`/`mergeBingKeywords` in `src/bing.js` add clicks
and impressions and recompute every rate and position from the summed counts (impression-weighted for
`AvgImpressionPosition`, click-weighted for `AvgClickPosition`, with the `-1` sentinel never averaged
in as though it were a rank), so nothing is an average of averages and a single-URL site is an exact
pass-through. Windows are merged the way `gsc_window` already works — a spread of freshness across
properties is stored as a `date–date` range rather than labelled with one of them. **Only list URLs
the site itself covers** (its `host` or an `alsoHosts` entry); a different site's property in the
array would silently merge two audiences. **Runs as its
own Worker invocation** (`runBingDaily`, its own cron and its own `/run-bing` endpoint — see Data
flow above), not a second phase inside `runDaily`, specifically so its subrequests spend a fresh
50/request budget instead of runDaily's, which the GSC pull already runs close to (see the
subrequest-budget gotcha below — this was caught and fixed before ever deploying, not after). And
**deliberately narrower than GSC** on top of that: only 2 Bing calls per site (summary + keywords)
rather than 3, and no `daily_bing_pages` table at all — see `src/bing.js` for the field-shape
differences too (two position fields instead of GSC's one; a daily-updating summary paired with
weekly-updating keyword rows, so a keyword snapshot can be several days further behind than the
summary beside it — each row carries its own `bing_window` for exactly that reason, same role as
`gsc_window`).

`src/config.js` is the source of truth for **which domains** (`SITES`) and **which Cloudflare
accounts** (`CF_ACCOUNTS`) to query. Each site maps a CF `host` (the Web Analytics
`requestHost`) to its exact GSC property string (`sc-domain:…` or a URL prefix). An optional
`gscPageFilter` RE2 expression narrows a broad GSC property by result page URL. An optional
`queryDenyPatterns` array excludes queries from the opportunity classes — see the gotcha below.

## Non-obvious gotchas (these will bite you)

- **Two API tokens.** `~/Projects/.cloudflare.env` holds **two** `CLOUDFLARE_API_TOKEN=` lines.
  Naively grabbing them with `grep … \S+` concatenates both into an invalid `Bearer` header.
  Use `grep -m1 … | head -1` (deploy.sh already does). The **first** token has Workers + DNS
  edit scope needed to deploy.
- **D1 management API is NOT in scope for that token.** The token deploys the Worker and binds
  D1 at *runtime* fine, but `wrangler d1 execute --remote` and the D1 REST/import API fail with
  `Authentication error [code 10000]` / `7500`. Apply `schema.sql` via the **Cloudflare D1
  console or the MCP `d1_database_query` connector** (separate OAuth), not the token. The schema
  is a one-time bootstrap; `deploy.sh` skips it by default.
- **Web Analytics (RUM) is account-scoped, not zone-scoped.** The dataset is
  `rumPageloadEventsAdaptiveGroups` under `viewer.accounts`, NOT under `zones` (querying it on a
  zone errors with "unknown field"). `pullTraffic` queries all `CF_ACCOUNTS` and merges rows by
  `requestHost`, because a host can live on any account.
- **The RUM pull is two requests that each cover every account (one `accounts` alias per account).**
  The census request groups every session by (host, browser, version, OS), the direct ones by the same,
  and 7 days of referred sessions by (browser, version); `pullTraffic` applies the browser rules to it
  exactly. The counted request then asks for per-(host, referrer) `refs` and per-(host, path) `pages`
  **filtered server-side** to the counted (browser, version) pairs minus the direct-only segments.
  Filtering in the query is the point: a crawler puts one session on each of 100,000+ paths and would
  fill the 5,000-row cap before any real landing page ranked (the old unfiltered `pages` grouping did,
  and on 2026-09-24 an unfiltered combined grouping left cheatsheets.davidveksler.com with zero
  referrers). Two subrequests total, down from one per account. `excludePaths` is applied in the query
  filter (`rumFilter`). A grouping that fills its cap is reported as `rumTruncated` from `/run` and in
  the `runs` note, without failing the run.
- **Every Cloudflare GraphQL call goes through `gqlPost` (`src/cloudflare.js`), and the cron goes through
  `runDailyGuarded`.** On 2026-09-29 the RUM query returned a transient `serviceUnavailable`, `runDaily`
  threw, and the page went a day stale with no `runs` row and no push. `gqlPost` retries only what
  Cloudflare marks retryable (5xx, 429, network faults, `serviceUnavailable`/`timeout`/`internalError`; 3
  attempts, 1.5s then 4s backoff) and never a real query error; `runDailyGuarded` writes an `ok=0` runs row
  (which feeds `/health` and the severity-1 `stale-pipeline` signal) and pushes a high-priority ntfy on any
  throw. Do not add a raw `fetch(GQL…)`; `scripts/gql-check.mjs` covers the retry rules.
- **A sampled RUM answer is retried, then written and flagged; it never blocks the run (changed 2026-11-02 at David's instruction).** `rumPageloadEventsAdaptiveGroups` is
  adaptive: Cloudflare can answer with a coarse sample, and every count is then a multiple of the sample
  interval. (Inferred, not captured: the Worker's raw response on a bad night was never logged, so the first guarded
  bad night's `runs` note is the confirmation.) The 2026-10-17 run stored `forum.objectivismonline.com` at exactly 18,000 visits, three hosts at
  3,000/2,000/1,000 and eleven of seventeen sites at zero; earlier bad nights were 2026-09-21, 09-30, 10-06 and
  10-12. Re-reading the 10-12 and 10-17 windows days later returned exact figures at interval ~1.00, but the
  09-21, 09-30 and 10-06 windows read back at interval 10 (Cloudflare coarsens older RUM data, somewhere between 6 and
  12 days old), so those three nights are unrecoverable: run `backfill:rum` within a few days of a bad night. `pullTraffic` now asks for
  `avg { sampleInterval }` on the census (and the counted request's `refs`), judges each account with `rumSamplingProblem` (pageview-weighted interval
  over `RUM_MAX_SAMPLE_INTERVAL` 1.5, or no rows from the primary account), retries from ONE shared budget of
  `RUM_SAMPLING_RETRIES` (3, backed off 5/15/30 s, shared across both RUM requests),
  and on exhaustion returns the reasons as `sampled` and **carries on** with the sampled answer (the retries were
  once a gate that returned `degraded` and wrote no RUM host; they no longer are). `runDaily` writes the rows as
  returned, adds an informational `rum sampled by Cloudflare, rows written as returned` line to the `runs` note
  (`ok` stays 1, so `/health` and `stale-pipeline` do not fire), a line to the ntfy push, and returns `rumSampled`.
  **Exception (2026-11-08): an EMPTY answer is not written.** If the reasons include `no rows returned` (the primary
  account's census came back with no rows at all, the 13:00Z run on 2026-11-08 stored every RUM host as zero and the page
  showed 6 sessions against ~594), `runDaily` sets `rumEmpty`: no RUM rows, and no `daily_traffic` row for the date (the
  page reads `MAX(daily_traffic.date)`, so it keeps showing the last good night), `ok` stays 1, the note reads `rum sampled
  ... rows NOT written` so the 17:00 retry cron still fires. Covered by part 1a'-empty of `write-check.mjs`. Repair by hand
  with `npm run backfill:rum -- --dates <today>`.
  **Exception (2026-11-25): a sampled answer never replaces a finer one for the same date.** That day the 13:00Z
  pull had only a secondary account sampled, the 17:00 retry got the primary at interval 10000 and overwrote it, and
  the page showed 30 sessions against ~800. `pullTraffic` returns the weighted `interval`, `rumWriteStatements`
  stores it in `daily_rum_sampling`, and `runDaily` sets `rumKept` (no RUM rows written, note reads `NOT written
  (coarser than the stored pull, which is kept)`) when a sampled pull is no finer than the stored one.
  **Headline source (2026-12-24): the finer of the two requests.** Cloudflare samples the census and the counted
  request separately, and the census carries every crawler session, so it can be coarse while the counted one is
  exact. That day it was 1-in-10 and concordia.davidveksler.com showed 0 sessions beside 19 referred ones (31 on an
  exact re-read). When an account's census is sampled and its `refs` answer is finer, visits and views come from
  `refs` (`countedIsFiner` in `src/cloudflare.js`); automated counts still come from the coarse census. The night
  stays flagged `rum sampled`, so the repair cron still revisits it.
  `degraded` now means only "the browser rules could not run" (no referred sessions to date the current browsers
  from): that still writes no RUM host and is an `ok=0` note. A stored RUM count that is a multiple of 100 or
  1,000, or a RUM host at zero beside a live site, is a sampled night until proven otherwise (grep `runs.note` for
  `rum sampled`). Do not "fix" it by rounding, scaling by the interval, or loosening the threshold. Repair bad nights with `npm run backfill:rum -- --dates …`
  (`scripts/backfill-rum.mjs` → `GET /backfill-rum?key=…&date=…`, `backfillRum` in `src/index.js`): the Worker
  re-reads that night's window (its `runs.run_at`, else 13:00Z), applies the same guard and the same browser
  rules, and rewrites the night's RUM rows through its own D1 binding with the same `rumWriteStatements`
  runDaily uses. Unlike the nightly run, a repair still **refuses** a sampled re-read (reported, rows left alone): its job is to replace a sampled night with an exact one. `write-check.mjs` (part 1a') and
  `gql-check.mjs` cover the guard. The in-run retries only span ~50 s, so a **second cron, `0 17 * * *`
  (`RETRY_CRON`, `runRetryIfSampled` in `src/index.js`)** re-runs `runDailyGuarded` four hours later, and only
  when the newest `runs` row carries a `rum sampled` note from the last 12 hours; a healthy run, a thrown
  run or an older failure makes it a silent no-op (part 1a'' of `write-check.mjs`). Keep the string in
  `wrangler.jsonc` identical to `RETRY_CRON`. **Hourly repair (2026-12-26):** `37 * * * *`
  (`REPAIR_CRON`) runs `repairSampledNights` alone, **including today**, because most December 13:00 pulls were sampled and
  the page stayed wrong until the next day's 17:00 run (freecapitalists.org read 13 sessions on 2026-12-25, against 75 on
  the exact re-read). The 17:00 retry skips a day already repaired, and `backfillRum` fills a zone host's missing
  `daily_traffic` row. A primary-account answer with `direct sessions missing` or `browser evidence too thin` is now treated
  like an empty one (NOT written): it is misclassified, not coarse. **Automatic repair (2026-11-20):** the same
  17:00 cron then calls `repairSampledNights` (`src/index.js`): any night in the last 6 days whose `runs` note says
  `rum sampled` and that is not in `rum_repairs` is re-read through `backfillRum` (max 3 per run, today skipped). A night
  is marked repaired only when the re-read was exact and written; one still sampled is tried again next day until it ages
  out. Tested in part 1a'' of `write-check.mjs`. `npm run backfill:rum` remains the manual path. A retry that is still sampled just adds another noted row; the
  next 13:00 run starts clean. Nothing here changes the backfill advice for nights that stay sampled for days.
- **"visitors" = sessions, not uniques.** RUM `visits` is only counted on a session's first
  pageview, so navigation within one hostname (`refererHost === requestHost`) carries `visits: 0` and
  contributes nothing either way. A hop between a site's *own different* hostnames does start a
  session — see the `internal` kind below. Cloudflare's free tier doesn't expose unique visitors.
- **`kind: "internal"` in `daily_referrers` is FORWARD-ONLY and cannot be backfilled.** Referrer
  kinds are frozen into the row at write time by `topReferrers` → `classifyReferrer(ref, selfHost)`,
  so no row stored before 2026-08-13 carries it and no migration can add one — the referer that
  would decide it is not in D1 at all. A session arriving from one of a site's own alias hostnames
  (an apex landing page handing off to the forum) used to be counted in `rec.visits` with its
  referrer row dropped, so it reappeared as an unattributable residual in the traffic-source panel.
  Consequences to preserve: `totals.internalMeasured` says whether **any** row *in the selected
  window and for the selected hosts* carries the kind, and when it does not the channel is **omitted
  from the panel entirely** rather than drawn as `Internal 0 · 0.0%`. A rendered zero there would
  assert a measurement nobody took. This matters most in `?period=7` and `?period=30`, which still
  reach back over pre-change rows — test both, not only the 24h view.
- **AI referrals: a per-row badge AND an estate tile, never a mix-bar channel, because they undercount.**
  `classifyReferrer` tags referers matching `AI_ANSWER_ENGINES` (`src/config.js`, host substring plus
  engine name) as kind `ai`, write-time frozen like `internal`. `summarizeSources` folds `ai` into
  `referral` for every aggregate, so the source-mix bar is unaffected. Reason: most AI chat surfaces
  send no `Referer` (they land in Direct), and Google AI Overviews / Copilot in Bing pass
  `google.`/`bing.` referers, indistinguishable from search, so this only ever catches a fraction of
  AI-driven traffic. The **AI referrals** tile (`totals.ai`, `aiTile` in `render.js`) reports it as
  labelled floor, by engine, with previous-period delta and 14-day median (`trend.aiPerDay`). Unlike
  `internal`, the referer host IS stored, so the tile's read (`aiRefsQuery` in `loadDashboard`)
  **matches on the referer host via `aiEngineOf`, not on `kind`**: an engine added to the list counts
  retroactively on the tile, while the per-row badge stays frozen. The `ai-referral-rise` signal still
  reads `kind` (its baseline comes from the kind-grouped `histRefs`), so the two can differ for rows
  written before an engine was listed.
- **`Unattributed` is a residual, not a channel, and must never be rendered as one.** It is
  `visits - (direct + search + social + referral + internal)`, so it measures the disagreement
  between two tables rather than any behavior. It used to be called `Other / unlisted` and rendered
  as a fifth segment competing with Direct and Search — at which point the largest "channel" on the
  page (1,060 of 2,012 sessions, 52.7%) was an accounting hole. It now renders **outside** the
  percentage bar as a footnote with its causes named (top-50-per-host-day referrer truncation, and
  the pre-`internal` rows above). Do not put it back in the bar, and do not close the gap by
  inventing an attribution for it.
- **Two opportunity classes, two remedies, and deliberately TWO SORT METRICS.** `snippet` is a query
  at position ≤ `SNIPPET_MAX_POSITION` taking under `SNIPPET_CTR_RATIO` of `expectedCtr(position)`:
  it already ranks, so the fix is the title and meta description, and it is ranked by **lost
  clicks** = `impressions × (expectedCtr(position) − ctr)`. `rank` is a query between
  `SNIPPET_MAX_POSITION` and `RANK_MAX_POSITION`: nobody ever saw the snippet, so the fix is content
  and internal links, and it is ranked by **potential clicks** = `impressions ×
  expectedCtr(TARGET_POSITION) − clicks`. Past `RANK_MAX_POSITION` a query is neither badged nor
  counted. **Do not unify the two metrics.** Lost clicks measures what is recoverable *at the current
  rank*, which is right for a snippet and structurally near-zero for a ranking problem: every
  ranking-class query in the fixtures scores under `MIN_ACTIONABLE_CLICKS` on lost clicks, so a
  single lost-clicks gate would not demote that class, it would delete it. The live case is
  `bitcoin recovery` on walletrecovery.info — 13 impressions, 0 clicks, position 31.2, ~0.07 lost
  clicks and ~0.94 potential clicks. Every rendered badge reads `snippet` or `rank`; a bare
  `opportunity` badge is a regression, because it names a problem without naming which of two
  unrelated fixes applies.
- **BOTH SIDES OF A COMPARATOR MUST COME FROM THE SAME POPULATION, and the tile must name it.**
  This has gone wrong twice, in different shapes, so it is a rule rather than a habit.
  (1) **The Search CTR tile.** The headline `totals.gscCtr` is the whole corpus out of
  `daily_search_summary` — every query on every property, deep tail included, 58,832 impressions —
  but `expectedCtr` needs a per-query position and the only per-query rows stored are the top
  `KEYWORD_ROW_LIMIT` queries GSC returns per site, a better positioned sample than the corpus and
  (until the cap was raised from 25) a tiny one. The tile printed `0.4%` beside
  `expected ~5.9% at this position mix` and asserted a 15× shortfall; the corpus mean position of
  10.1 expects roughly 2.5%, so the real gap was nearer 6×. The comparator is now computed on both
  sides over `latestKeywordRows` (`totals.gscSampleCtr` and `totals.gscExpectedCtr` share the
  `gscSampleImpressions` denominator), the headline is labelled `headline covers every query`, and
  `totals.gscSampleShare` states the sample's impression coverage — `thin sample` below
  `THIN_SAMPLE_SHARE`. Same fix in the position tile's subtitle: `N of M **stored top** queries in
  the top 10`, because `7 of 11 queries` read as though the estate had 11 queries.
  (2) **The `error-spike` baseline** counted days with no `daily_zone_status` row as 0%-error days,
  so an unmeasured stretch dragged the mean down and manufactured a spike out of an ordinary day;
  `errorSeries` now builds the series from measured days only. `dashboard-check.mjs` asserts the CTR
  comparator's two sides against a fixture whose stored keyword rows deliberately disagree with the
  `daily_search_summary` totals, so a mismatch fails the check rather than shipping. Before adding
  any comparator, say out loud which rows each side is drawn from; if the answer differs, it is not
  a comparison.
- **`expectedCtr()` is an approximation and the page must never treat it as a target.** The anchors
  are the SISTRIX 2020 CTR study (positions 1, 2, 3, 10 measured over ~80M keywords); positions 4–9
  are log-linear interpolation between them, and everything past 10 is our own estimate of a flat
  tail. It is a 2020 average across every query intent there is, so branded queries beat it and
  AI-Overview queries lose to it badly. Hence: nothing derived from it renders with more than one
  decimal place, it is always prefixed `expected ~`, and no threshold fires on a small shortfall
  against it (`SNIPPET_CTR_RATIO` is 0.5 for exactly this reason). If you replace the curve, keep the
  sourced-and-dated comment and keep the measured/interpolated/estimated distinction explicit.
- **`queryDenyPatterns` exists and ships unset on every site — leave it that way.** It is an optional
  array of JS regex *sources* (matched case-insensitively against the query text) on a `SITES` entry
  in `src/config.js`. A matching query still renders in that site's query list, carries no badge, and
  is excluded from the two classes and the headline count, so the data stays honest while the
  recommendation list stays usable. To populate one, add the field to that site's entry and change
  nothing else; a malformed pattern denies nothing rather than throwing. **Which queries a site
  declines to pursue is the owner's editorial call**, so do not add patterns to any site on your own
  judgment — surface the query and ask.
- **`KEYWORD_ROW_LIMIT` (`src/gsc.js`, 500) is the SAME number on both sides of the pull.** It is
  what `runDaily` asks Search Console for *and* what it stores, because whatever GSC returns is what
  gets written; raising one side alone changes nothing. It was 25, which stored 119 query rows across
  the estate covering **647 of 58,832 impressions — 1.1%** — so the Search CTR comparator, which can
  only be computed over stored per-query rows, was drawn from a sample too thin to say anything (it
  labelled itself `thin sample` and was right to). Google accepts rowLimit up to 25,000, so the
  request side is not the constraint; storage is. **There is a ceiling this cannot cross:** Search
  Console omits anonymized queries from the query dimension entirely, so no limit reaches 100%
  coverage — a measured share that plateaus is the anonymization floor, not a cap to raise again.
  Tune it from the measured `totals.gscSampleShare` after a live pull. Two consequences to keep in
  mind: **per-site query counts are no longer uniform** (a small site stores 40 rows, a forum stores
  500), so nothing may assume a fixed count; and the median-position tile now sees the deep tail,
  which is what `POSITION_MIN_IMPRESSIONS` is for — the median got worse and more honest, it did not
  regress. Do **not** "fix" a surviving `thin sample` label by moving `THIN_SAMPLE_SHARE`.
- **Google totals and query rows are asked for, never derived (changed 2026-12-24).** Each GSC property costs
  four requests a night, three on a page-filtered host:
  1. `querySearchSummary` (no dimensions): the only source of `daily_search_summary`. Any request with a `query`
     dimension omits anonymized queries, so summing query rows is short. The old derivation showed
     walletrecovery.info at 25 clicks while its own top eight pages had 58.
  2. `queryKeywords` (`["query"]`): `daily_keywords`. Google counts it by property: one search is one
     impression however many of the site's pages it showed.
  3. `queryQueryPages` (`["query","page"]`, cap `QUERY_PAGE_ROW_LIMIT`): `daily_query_pages`, used only to say which
     page ranks. It counts one impression **per page shown**, so never sum it into a query's impressions: that put
     "freecapitalists" at 273 impressions (nine pages) when the homepage had 47. A truncated pull is reported as
     `gsc pairs truncated ... (page shares incomplete)`, not as a failure.
  4. `queryPages` (`["page"]`): `daily_pages`. Includes anonymized queries, so it is a different population from the
     pairs. Per-page figures computed from pairs (`site.pageOpportunities`, `site.cannibalized`) are labelled
     `over stored queries` and never share a line with a `daily_pages` figure.
  **Page-filtered hosts (`gscPageFilter`) are the exception to 2:** Google can only count a filtered request by
  page, so their rows come from the pairs (`summarizeQueryPages`). `countSearches` (`src/opportunities.js`) corrects
  those rows, and every snapshot before `SEARCH_TOTALS_SINCE` (2026-12-25), on read: where a query's impressions equal the sum over
  several pages, it uses the leading page's count. That is a floor on searches. Old rows are not rewritten, and
  snapshots either side of that date are never averaged together.
  A query with no stored pair carries `page: null` and consumers fall back to the page-less form. The page is
  attached **beside** the classifier's verdict (`attachPages`), never used to make it. `query-cannibalization` stays at
  **severity 3**: merging pages is the most destructive advice here. Promote it only after a real case is confirmed.
- **Search backlog does not escalate.** `BACKLOG_KINDS` (`src/signals.js`: snippet-gap, rank-gap,
  query-cannibalization) stay at their own severity however long they repeat, and sort below same-severity
  signals about a change or a fault. Everything else still goes up one level at 3 nights running. The streak is
  counted over a fixed `RECURRENCE_DAYS` (60), shown as `60+` at the cap; it used to follow the period toggle.
  `isNonSearchQuery` keeps `site:`-style lookups and pasted prompts (over 100 characters) out of both classes.
- **Every alias of the RUM census is judged (`censusSamplingProblems`, 2026-12-24).** Cloudflare samples each alias
  separately, and only `census` used to be checked. Missing or coarse `censusDirect` makes every segment read as
  0% direct, so the direct-only rule sets nothing aside and a crawler is counted. A nearly empty `evidence`
  (under `EVIDENCE_MIN_OBSERVED` sessions actually observed) drops real visitors because their browser is not
  recognised. Both now retry, then flag the night `rum sampled`, so the repair cron re-reads it. Nights stored
  before this are in `MISCOUNTED_NIGHTS` (`src/bots.js`), an audited list the page leaves out until `rum_repairs`
  shows a re-read. It is not a per-day verdict: add a night only after reading its segments, never because its total looks odd.
- **Sampled nights are announced and never compared.** `totals.sampledNights` comes from `daily_rum_sampling`
  (interval above `RUM_MAX_SAMPLE_INTERVAL`), not from the run note, which keeps its text after a repair. The page
  shows a warning, and no RUM delta is computed when either period holds a sampled night. The headline and AI
  deltas also need every RUM site to have equal counted nights on both sides, the rule each card already had.
- **The Worker's own subrequest budget is a real ceiling, and it was already close.** One `runDaily`
  invocation makes 2 (RUM: census + counted, every account aliased into each, since 2026-10-29; it was one
  per `CF_ACCOUNTS`) + 1 per zone host (one aliased request since
  2026-09-27; it was 5) + 1 per `r2Bucket`
  + up to 3 × `SITES.length` (GSC: keywords, pages, summary) + `FORUMS.length` + 1 (ntfy) fetches — with
  12 GSC sites that is up to 36 GSC calls alone. On 2026-08-26 vellum.capital, last in `SITES`, lost its
  summary call to Cloudflare's own `Too many subrequests by single Worker invocation` error, even though
  its keyword and page calls (earlier in the loop) succeeded — a site's data can go missing from being
  late in the array, not from anything wrong with that site. The first fix derived the summary from the keyword rows; that was wrong and was
  removed 2026-12-24 (see the Google totals note above). **Update 2026-11-12: the ceiling is no longer 50.** The account is on Workers Paid (`workers_paid` subscription, `/workers/standard` true), and `wrangler.jsonc` now sets `limits.subrequests: 200`; `SUBREQUEST_LIMIT` in `scripts/write-check.mjs` must equal it. With 22 `gsc` properties `runDaily` is 90 fetches (`node scripts/write-check.mjs --verbose`), and it costs 4 more per Search Console site added (3 if page-filtered). The paragraph below describes the old 50 ceiling and is kept for the reasoning. **Re-counted 2026-11-11 with 20 `gsc` properties: 2 RUM + 1 zone + 1 R2
  + 1 token + 40 GSC + 2 forums + 1 ntfy was 48 of 50** — then no new per-site fetch fit in `runDaily`
  at all; anything new either changes what an existing call asks for or runs as its own invocation (spec
  items 17 and 18 are shaped by exactly this). If the estate grows enough that this stops being enough
  headroom (more sites, more zone hosts, a forum's keyword pull starts truncating), the next lever is the
  Workers plan's subrequest ceiling itself, not another code trim — that is a billing decision, David's
  call. **Bing's pull deliberately does NOT spend out of this headroom at all.** `runBingDaily` (see
  the Bing paragraph above) runs as its own Worker invocation, on its own cron and its own
  `/run-bing` endpoint, specifically so growing the Bing site list can never re-create this exact
  failure inside `runDaily` — 6 Bing sites × 2 calls is 12 requests, which would have landed the
  combined invocation at 49/50 right back at the edge this fix just pulled it away from, if it had
  shared runDaily's budget. Bing's own invocation still has its own 50/request ceiling, and the
  figure to watch is **per property, not per site**: a `SITES` row's `bing` field can hold several
  URLs (objectivismonline.com's does), and each URL costs its own 2 calls. 17 Bing sites carrying 18
  properties is 36 of 50 as of 2026-08-27, which is no longer "cheap" — `runBingDaily` returns
  `properties` in its result for exactly this reason, and `write-check.mjs` asserts
  `2 x properties <= 50`. Roughly 7 more properties is the ceiling. If the list grows past that, the
  fix is the same lever restated for a different invocation: re-measure with a live `/run-bing` pull
  before assuming headroom, not another code trim first.
- **A Bing URL-prefix property can silently cover a site's SUBDOMAINS, and there is no Bing
  equivalent of `gscPageFilter` to narrow it.** The first live pull of `https://davidveksler.com/`
  (2026-08-27) returned cheatsheets.davidveksler.com's data — 32 clicks / 920 impressions against
  that subdomain's own property's 32 / 918, with an identical top-query list of cheat-sheet queries.
  Neither `GetRankAndTrafficStats` nor `GetQueryStats` accepts a page or host filter, so the only
  remedy is which URLs a row lists: `davidveksler.com` now carries **no** `bing` field (see the
  comment on that row), because pulling it printed one site's numbers on two cards, and the ~2
  impressions genuinely its own are not worth that. Consequences: **before adding a `bing` URL for an
  apex whose subdomains are tracked separately, compare the two properties' query lists after the
  first pull** — matching top queries mean the apex property is domain-wide. `freecapitalists.org`'s
  apex property is the open case: its queries read like library/mises subdomain topics, but every
  subdomain property returns zero rows so far, so there is nothing to compare against yet — recheck
  when one of them starts reporting. And `runBingDaily` clears the current date's Bing rows for
  every SITES row with **no** `bing` property, so removing a mapping takes effect that night instead
  of freezing the last bad pull on the card (asserted by `write-check.mjs`).
- **Bing's `AvgClickPosition` came back `-1` on every query row in the first live pull, including rows
  with real clicks.** A 2026-08-27 `/run-bing` against cheatsheets.davidveksler.com stored 12 keyword
  rows; every one had `avgClickPosition: -1`, one of them on a query with 4 clicks. `AvgImpressionPosition`
  on the same rows was populated normally (1, 2, 5, 6...). Read as Bing's own "not reported" sentinel for
  this field, not a real rank — and definitely not evidence the pull is broken. `src/bing.js` stores it
  as-is (a raw pass-through, the same as every other field), and `bingPos()` in `render.js` is what turns
  a negative value into "—" instead of a literal `-1.0`. If a future pull shows real (non-negative) click
  positions for some site, that is new information, not a regression to "fix" back to always-hidden.
- **Bing's own API throttle is a separate ceiling from Cloudflare's subrequest budget, and it can
  outlast a single invocation.** On 2026-09-09 the scheduled `BING_CRON` run failed every one of its
  ~36 calls (18 properties × summary + keywords) with Bing's undocumented `ErrorCode 17
  "ThrottleIP"` (one property, peikofflibrary.com, got `ErrorCode 4 "ThrottleUser"` instead). This is
  Bing's own rate limit on the calling side, unrelated to the 50-subrequest-per-invocation ceiling
  documented above — `runBingDaily` was nowhere near that ceiling (36 of 50). The calls are already
  sequential and awaited, never concurrent (see the per-URL loops in `runBingDaily`), so this is not
  the "thousands of requests per second" burst Microsoft's own throttle guidance describes — either
  Bing's real per-second threshold is much lower than that, or (more likely, since Cloudflare Workers
  egress from a shared, high-traffic IP pool) the throttle is on an IP this Worker doesn't control the
  rest of the traffic on. **The throttle outlasted the burst**: a single isolated `GET /bing-sites`
  call (one `GetUserSites` request, nothing else in flight) still failed with the same `ThrottleIP`
  20+ minutes after the last of the ~70 calls made that morning (the scheduled run plus two manual
  `/run-bing` triggers made while diagnosing this). **Do not spam `/run-bing` or `/bing-sites` while
  throttled** — each retry is itself another call against whatever window Bing is counting, so
  repeated manual triggers can only extend the block, never shorten it; wait and re-check later
  instead. `src/bing.js`'s `call()` now waits `BING_CALL_DELAY_MS` (300ms) before every request as a
  cheap, low-risk spacing measure per Microsoft's guidance, but this is unverified against the live
  throttle (a delay this short cannot fix an IP-pool-wide or longer-window block) — it is a
  precaution, not a confirmed fix. If this recurs, the next things to check are whether it clears on
  its own within a day (a rolling/daily window) and whether it happens again at a lower property
  count (isolating whether growth to 18 properties pushed this over a real quota).
- **RESOLVED 2026-09-11: the throttle was never about this account, key, or volume — it is Cloudflare
  Workers' shared egress IP pool.** The block above was still failing 4 days later, across every
  scheduled run, with a brand-new `BING_API_KEY`. The same `GetUserSites` call, same key, made
  directly from a non-Cloudflare machine, returned `200` instantly. Bing (or whatever's fronting it)
  has flagged the IP range Cloudflare Workers share across every one of its customers, which no
  amount of pacing, key rotation, or waiting inside the Worker can fix — it isn't this project's
  traffic being throttled. **Fix: the Bing pull no longer runs inside the Worker at all.**
  `.github/workflows/bing-pull.yml` runs `scripts/bing-pull.mjs` on GitHub's own runners (a different,
  unflagged IP) on the same daily schedule the old `BING_CRON` used, and `POST`s the fetched results to
  `POST /ingest-bing?key=…`, a new endpoint that only merges and writes them (`ingestBingDaily` in
  `src/index.js` — the same `applyBingHostWrite`/`mergeBingSummaries`/`mergeBingKeywords` logic
  `runBingDaily` always used, extracted so both callers share it rather than diverging). `runBingDaily`
  and `/run-bing` still exist and are still wired to the real Bing API — kept only as a manual way to
  re-test whether Cloudflare's range is ever unblocked — but are expected to keep failing with
  `ThrottleIP` from inside the Worker. If a *new* IP-shaped throttle ever shows up against GitHub's
  runners too, don't repeat the pacing/key-rotation cycle above — check from a third, unrelated network
  first, the same way this was root-caused.
- **The `/ingest-bing` POST itself then hit a second, unrelated block: `stats.davidveksler.com`'s zone
  has Bot Fight Mode on, and it JS-challenges the GitHub Actions runner even with a browser
  `User-Agent`.** This surfaced immediately after the fix above shipped: the Action's Bing fetch
  succeeded every time (16/16 sites), but the `POST /ingest-bing` got a Cloudflare "Just a moment…"
  challenge page back (HTTP 403), the same template `bots-check`-style WAF blocks use but from a
  different mechanism. Confirmed by checking the zone's actual settings, not guessing: `browser_check`
  was `on` and a WAF Custom Rule scoped to the exact path (`skip` action, `products: [..., "bic",
  "securityLevel", ...]`) and a Page Rule (`security_level: essentially_off`) both failed to let it
  through — because neither addresses Bot Fight Mode, which came back `"fight_mode": true` from
  `GET /zones/{id}/bot_management` and, on the Free plan, has **no per-path exception at all** (that
  needs the paid Super Bot Fight Mode, which does support Configuration Rule-style overrides — an
  actual Configuration Rule attempt here also 403'd with `request is not authorized`, i.e. blocked by
  plan, not by token scope). **Fix: `wrangler.jsonc` now also serves the Worker on its own
  `*.workers.dev` URL** (`workers_dev: true`, `preview_urls: false` to avoid enabling extra per-deploy
  URLs) — Cloudflare's own domain, not this zone, so Bot Fight Mode never sees it. The GitHub Actions
  workflow points `STATS_INGEST_BING_URL` at that URL instead of the custom domain (see the env var in
  `.github/workflows/bing-pull.yml`); `scripts/bing-pull.mjs`'s default endpoint stays
  `stats.davidveksler.com` for local/manual runs, which keep working from a residential/dev-machine IP
  the same zone doesn't challenge — Bot Fight Mode's decision is evidently IP-reputation-based, not a
  blanket non-browser block. `/ingest-bing` (and every other route) is reachable at **both** hostnames
  now; `REFRESH_KEY` is what actually gates it either way, so this doesn't weaken auth — it only routes
  around a challenge a script can never complete. If Bot Fight Mode is ever needed to *stay off* the
  workers.dev hostname too (e.g. it starts getting scraped), the two Cloudflare artifacts created and
  then reverted while diagnosing this — a `http_request_firewall_custom` skip rule and a Page Rule on
  `/ingest-bing` — are not the answer; they were confirmed not to touch Bot Fight Mode at all.
- **`/ingest-bing` trusts the request body's shape but not its content.** It writes only to hosts
  already in `SITES` with a `bing` property (`ingestBingDaily` filters everything else out and reports
  it in `notes` rather than trusting the caller) — the endpoint is reachable by anyone holding
  `REFRESH_KEY`, the same guard `/run` and `/run-bing` use, not restricted to the one Action that is
  supposed to call it. A host present in `SITES` but missing from a payload keeps its existing rows for
  that date rather than being cleared, the same "no fetch, no delete" rule `runBingDaily` always applied
  to a thrown per-URL error — a partial or crashed Action run must not erase yesterday's-still-good data.
- **Row growth is unpruned and that is a deliberate, human decision.** There is no retention deletion
  anywhere in this codebase. At 25 rows a site `daily_keywords` grew about 110k rows a year; at 500
  it is up to 6,000 rows a night, about **2.2M rows a year** (a few hundred MB against D1's 10 GB
  limit, so years of headroom). If that ever needs a retention policy, it is David's call — deleting
  stored history is irreversible and no agent should implement one on its own initiative.
- **The three GSC reads are deliberately NOT the same width, and the asymmetry is about cost.**
  `daily_search_summary` spans the history window because the search tiles' trailing comparators have
  no other source. `daily_keywords` and `daily_pages` are read for the **latest date only**: spec item
  8 widened all three, but every consumer of those two filters straight back down to `date`, so the
  trailing rows were read and discarded — a few thousand wasted rows a page load at 25 keywords per
  site, and up to **30 days × 12 sites × 500 = 180,000 rows on every dashboard load** at the raised
  cap. `dashboard-check.mjs` asserts the bind width of all three, so a widening cannot land silently.
  If spec item 11 (recurrence) needs per-query history, widen them back deliberately and price it
  first — and read a narrow projection or a pre-aggregated table rather than whole rows.
- **A night's writes are CHUNKED, and sequential execution is the whole safety argument.** `runDaily`
  builds one ordered statement stream and `batchInChunks` (`src/index.js`) feeds it to `env.DB.batch()`
  in groups of `D1_MAX_BATCH_STATEMENTS` (100), awaited **in order**. Roughly 6,300–7,000 statements a
  night, so about 64–70 batches. Idempotency is DELETE-the-day-then-INSERT-it-again per (table, host),
  and at 500 keyword rows a site those DELETEs and INSERTs land in *different* chunks — so running the
  chunks concurrently (`Promise.all`), sorting `stmts`, or moving a DELETE after its INSERTs would
  destroy a day of data with nothing else in the repo noticing. `scripts/write-check.mjs` asserts the
  ordering, the chunk sizes, that the flattened order is the order statements were prepared, that a
  delete/insert pair really does straddle a boundary, and that the keyword DELETEs stay inside the
  `if (env.GSC_SA_KEY)` guard. What chunking costs: a batch is a transaction, so a run that dies
  midway leaves the night partly written — self-healing, since the next run deletes and rewrites the
  same (table, host) rows wholesale, and `/run` can be triggered by hand.
- **GSC rows are a ROLLING WINDOW keyed by snapshot date, not a daily series.** All three tables
  store a row per day; only `daily_search_summary` is *read* that way (see the read-width bullet
  above — `daily_keywords` and `daily_pages` are latest-day-only, deliberately). Each
  snapshot asks Google for `date-4 … date-2`, so **consecutive rows overlap by two days out of
  three** and a day-over-day difference between them is not a like-for-like change. Only trailing
  means are computed from them, the comparator is stated per *snapshot* rather than per day
  (`trend.gscClicksPerSnapshot`, never a `PerDay` name — `dashboard-check.mjs` asserts no such field
  exists), and **any date a human reads comes from `gsc_window`**, which is what Google measured,
  never from the row's `date`, which is only when we asked.
- **Search position on the tile is a MEDIAN, not a mean.** Median across queries with at least
  `POSITION_MIN_IMPRESSIONS` impressions, with the top-10 count in the subtitle. An impression-
  weighted mean is dragged around by whichever position-60 stray happens to be in the stored rows and
  stays put when the work lands. `totals.gscPosition` still holds the old mean for `/api/json`
  continuity; do not put it back on a tile.
- **Crawlers are counted as people by RUM, and we do NOT block them.** These sites opt into AI
  training (`Content-Signal: ai-train=yes`); the fix is measurement, not blocking. Cloudflare's own `bot`
  dimension on the RUM dataset is 0 for all of it. Since 2026-10-29 two rules in `src/bots.js` decide,
  **per session at pull time**, what counts; everything else is stored as **automated** in
  `daily_rum_filter` and shown beside the count, never inside it:
  1. **Current browser.** A session counts only when its browser's major version is within
     `BROWSER_LAG` (2) behind, or `BROWSER_LEAD` (1) ahead of, the newest version real visitors use.
     "Newest" (`currentBrowsers`) is the highest version holding ≥ `NEWEST_MIN_SHARE` (5%) of that
     family's **referred** sessions over `EVIDENCE_DAYS` (7), per version series (`SERIES_GAP`: the Google
     app reports as "ChromeMobile 443/444" beside Chrome's own 156, real visitors both). Apple's 18→26
     renumbering is mapped (`browserMajor`). `Unknown` never counts. Crawler fleets rotate stale user
     agents: on 2026-10-29 the wiki.freecapitalists.org fleet spread 165k sessions over Chrome 103-151.
     Lag 2 was measured against lag 3 and 4 on live data (see the comment in `bots.js`); do not widen it
     without re-measuring.
  2. **Direct-only desktop segment.** A crawler sending a current version shows up as one (host, browser,
     version, OS) segment with ≥ `SEGMENT_MIN_VISITS` (50) sessions a night, ≥ `SEGMENT_DIRECT_SHARE`
     (97%) direct, on a desktop OS. The forum.objectivismonline.com crawler of 2026-10-22..28 (Chrome 156,
     even thirds across macOS/Windows/Linux) was 50-777 per segment at ≥99% direct; no real segment of
     25+ was above 93%. Pages/session does **not** separate them (the crawler ran 1.00-1.64), so it is not
     a test. Phones are exempt (apps strip referrers). The flagged segments are listed in the `runs` note
     and `/run`'s `segments`, so a wrong call is auditable.
  What to preserve: the rules need **no history and no baseline**. The flood classifier they replaced
  judged whole site-days against the host's "normal" days, and every long flood became its own baseline
  (by 2026-10-29 the wiki showed 165,832 "human sessions" at 1.0 pages/session); it also could not count a
  flooded day, only floor or ratio-estimate it. Do not reintroduce a baseline, a per-day verdict or an
  estimate. RUM rows written **before** 2026-10-29 hold raw totals, crawlers included; `loadDashboard`
  drops every RUM row without a `daily_rum_filter` marker for its (date, host), deltas require both
  periods to have the same number of counted nights, and `totals.countedSince` says where counting began.
  The cost of the rules is the few percent of real visitors on stale browsers, the same every day. A
  crawler small enough to slip under rule 2 still counts; `likely-bot-spike` is the alarm for that.
- **A zone-sourced host gets no browser rule, so it must never sit in a session total.** The zone log
  on this plan carries no user agent. Until the RUM/zone split landed, library.freecapitalists.org's raw crawler
  traffic flowed straight into "Human sessions", supplying 1,059 of 2,012 (52.6%) on 2026-08-13
  while its own top file was `/robots.txt` at 684 requests. Keep every session-shaped aggregate
  RUM-only (see "Two measurement classes" above). `crawlerAccounting(site)` in `src/bots.js` is the
  routing — see the next bullet for what it routes to.
- **Verified bots are a FLOOR on crawler volume, never a bot/human split.** Zone hosts get two
  independent lenses instead, both on the zone card, and **the renderer is
  required to say they must not be added** (they overlap: a verified crawler fetches `robots.txt`
  too, and there is no stored `(path, status)` pair to measure the overlap with).
  1. **Verified crawlers** — the `verifiedBotCategory` dimension on `httpRequestsAdaptiveGroups`,
     pulled with both `count` and `sum { visits }` (the visits figure is what lets the card
     decompose its own zone-visit headline), stored in `daily_zone_bots(date, host, category,
     requests, visits)` and summarized by `summarizeVerifiedBots`. Cloudflare labels **only** the
     bots it cryptographically verifies; everything else comes back with an empty category, which
     we store under the explicit name `(unverified)` so a bucket meaning "not verified" can never
     be read as one meaning "human". On library that bucket was 84.6% of a 21,929-request day
     (verified: Archiver 936, Search Engine Crawler 867, AI Crawler 696, SEO 446, AI Search 405,
     Page Preview 21, Monitoring 10, Accessibility 8 = 3,389, i.e. 15.4%).
  2. **Non-content requests** — `/robots.txt`, `/favicon.ico`, `/sitemap*`, `/.well-known/*`,
     `/cdn-cgi/*` from `daily_cf_pages`, plus every response `>= 400` from `daily_zone_status`
     (`summarizeNonContent`). No new query; both components are returned separately and there is
     deliberately **no combined total field**, because they overlap each other too.

  **Do not re-run the bot-dimension spike** (done 2026-08-12 against zone
  `066e5342a1531be2638029c2f1dde5f6`): `botScore` and `botScoreSrcName` are **plan-gated** —
  `"zone … does not have access to the field 'botscore'"`, `code: "authz"`, no workaround — and
  `clientRequestUserAgent` is **not a valid dimension** on this dataset (`unknown field`). Nothing
  can separate the unverified bucket on this plan, so **never derive a human count for a zone host**:
  do not subtract the floor and call the remainder human, do not interpolate, do not add the two
  lenses. `summarizeVerifiedBots` intentionally exposes no `human*` field and `bots-check.mjs`
  asserts that; the card says outright that the remainder cannot be characterized.
- **Two dimensions in one zone query are legal.** The one-dimension-per-grouping convention in
  `zoneQuery` (`src/cloudflare.js`) is a 5,000-row-cap workaround for high-cardinality combinations, not an
  API ceiling. The same spike confirmed `{ clientRequestPath, edgeResponseStatus }` filtered
  `edgeResponseStatus_geq: 400` returns 1,376 rows on this zone without approaching the cap. Pair
  dimensions only where a filter keeps the product that small.
- **Footer prose is interpolated, not retyped.** The browser-rule thresholds and the opportunity
  thresholds in `render.js`'s footer come from the exported constants in `src/bots.js`
  (`BROWSER_LAG`, `BROWSER_LEAD`, `NEWEST_MIN_SHARE`, `EVIDENCE_DAYS`, `SEGMENT_MIN_VISITS`,
  `SEGMENT_DIRECT_SHARE`) and
  `src/opportunities.js` (`SNIPPET_MAX_POSITION`, `RANK_MAX_POSITION`, `TARGET_POSITION`,
  `SNIPPET_CTR_RATIO`, `OPPORTUNITY_MIN_IMPRESSIONS`, `MIN_ACTIONABLE_CLICKS`,
  `POSITION_MIN_IMPRESSIONS`). `render-check.mjs` asserts the rendered sentence against those same
  imports, so changing a threshold and not the prose fails `npm run check`, and the same check fails if
  any flood-era wording ("flooded", "~", "ratio estimate") reappears on the page.
- **Signals respect measurement class, and the gate is not optional.** Session-delta and
  pages-per-session rules run on **RUM sites only**. A zone-sourced host is measured in HTTP requests
  out of the zone log, so "sessions rose 40%" or "pages/session fell by 2.1" about one is not a weak
  signal, it is a different quantity wearing the same words — the live NOTABLE list led with exactly
  that for library.freecapitalists.org. Zone hosts are eligible **only for zone-specific rules**;
  today that is `error-spike`. The gate reads `site.measurement` / `site.zoneSourced`, never a
  hostname. Adding a rule means deciding which class it belongs to first. The two search rules
  (`snippet-gap`, `rank-gap`) sit inside the RUM branch for the same reason the rest do; they
  replaced a single generic `search-opportunity` placeholder whose action text ("rewrite the titles
  and meta descriptions") was correct for only one of the two problems it fired on.
- **Every ratio rule carries an absolute floor.** A percentage on a single-digit base is noise
  dressed as signal (`whopaysforai.org ↑600%` was 6 sessions to 7). `DELTA_MIN_ABSOLUTE` in
  `src/signals.js` is imported by `deltaBadge` in `src/render.js` so the per-card badge and the
  signal list share one floor: below it the badge renders the raw change (`+13`) muted instead of a
  percentage. `likely-bot-spike` has its own, deliberately lower floor (≥ 50 sessions of change
  **and** ≥ 100 resulting sessions, not the ≥ 100 absolute change the spec first proposed, which
  would have missed the live wiki.freecapitalists.org spike it was written for at +97). The three
  shape tests beside it — flat pages/session, ≥ 80% direct, one landing page taking ≥ 80% of
  entrances — are what make a low volume floor safe there.
- **`likely-bot-spike` and `traffic-rise` are mutually exclusive by construction.** A spike is
  either growth or a crawler; reporting it as both is how the reader learns to ignore the list.
- **GSC lags ~2 days.** `runDaily` requests the window `date-4 … date-2`, so keyword data is
  never truly "last 24h". The dashboard labels this.
- **`runDaily` only deletes keyword rows inside the `if (env.GSC_SA_KEY)` block** — so a run with
  no GSC key refreshes traffic without wiping existing keywords. Preserve that guard.
- **Within that block, each GSC table's DELETE is gated on its own fetch succeeding, not issued
  up front.** `daily_keywords`/`daily_pages`/`daily_search_summary` used to each get an
  unconditional DELETE at the top of the per-host loop, before `queryKeywords`/`queryPages`/
  `querySearchSummary` ran — so a transient failure (timeout, 5xx) deleted that day's rows and
  left nothing to replace them, and a retry via `npm run refresh` or `/run` had no prior data left
  to recover. Each DELETE now sits immediately before its own table's INSERTs and only runs when
  `keywordsOk`/`pagesOk`/`summary` is truthy, so a failed fetch leaves the previous successful
  pull's rows for that (date, host) in place — the next successful run still deletes and rewrites
  them wholesale, same idempotency as everywhere else. The delete-before-insert ordering rule for
  chunked writes (see `batchInChunks` above) is unchanged: it just applies per table now instead
  of once per host. **`runBingDaily` gates the same way**, one level lower: `daily_bing_summary`/
  `daily_bing_keywords` are deleted only once at least one of that host's Bing URLs (a host can
  carry several, see the Bing paragraph above) actually returned for that table — `summaryOk`/
  `keywordsOk`, set per URL fetch, not per row. `queryRankAndTraffic`/`queryKeywords` returning
  null/empty rows on a *successful* call (Bing genuinely has no date for that property yet) still
  clears and rewrites the table, same as an empty-but-real GSC pull — only a thrown fetch error
  leaves the row alone. The opted-out-site cleanup loop below it (a host with no `bing` property
  at all) is unrelated and stays unconditional: that is a deliberate "stop tracking this host"
  delete, not a failed fetch, and must keep firing every run.
- **WAF blocks bot user-agents.** Requests to `stats.davidveksler.com` (davidveksler.com zone)
  from a non-browser UA get Cloudflare error **1010**. Use a real browser `User-Agent` when
  curling/fetching `/run` or `/health`.

## Secrets

Set via `wrangler secret put` (or auto-provisioned by `deploy.sh`): `CF_API_TOKEN`
(Worker's own analytics-scoped token for GraphQL), `REFRESH_KEY` (guards `/run`; persisted
locally in gitignored `.deploy/refresh_key.txt`), `GSC_SA_KEY` (Google service-account JSON,
one line), `BING_API_KEY` (a flat Bing Webmaster Tools API key — Settings → API Access in
Bing Webmaster Tools; set with `./deploy.sh --bing-key KEY` / `./deploy.ps1 -BingKey KEY`, a
string argument, not a file path like `--gsc-key`). `NTFY_TOPIC` is a plain var in `wrangler.jsonc`.
