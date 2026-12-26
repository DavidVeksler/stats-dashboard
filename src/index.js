import { SITES, FORUMS, CF_ACCOUNTS, registrableDomain, AI_ANSWER_ENGINES, aiEngineOf } from "./config.js";
import { pullTraffic, pullZoneTraffic, topReferrers, topPages, RUM_ROW_LIMIT, RUM_MAX_SAMPLE_INTERVAL } from "./cloudflare.js";
import { pullForumStats } from "./discourse.js";
import { pullR2, summarizeR2, summarizeCache, estimateR2Cost, opClass, R2_PRICING } from "./r2.js";
import { getAccessToken, queryKeywords, queryPages, querySearchSummary,
  queryQueryPages, summarizeQueryPages, KEYWORD_ROW_LIMIT, QUERY_PAGE_ROW_LIMIT } from "./gsc.js";
import { queryRankAndTraffic as queryBingSummary, queryKeywords as queryBingKeywords,
  getUserSites as getBingSites, diffBingSites, bingUrlsOf,
  mergeBingSummaries, mergeBingKeywords } from "./bing.js";
import { crawlerAccounting, summarizeVerifiedBots, summarizeNonContent, MISCOUNTED_NIGHTS, SAMPLED_BEFORE_TRACKING } from "./bots.js";
import { rankOpportunities, expectedCtr, POSITION_MIN_IMPRESSIONS,
  groupQueryPages, countSearches, pageForQuery, attachPages, rankPageOpportunities, findCannibalized } from "./opportunities.js";
import { computeSignals, signalOrder, BACKLOG_KINDS, STALE_PIPELINE_DAYS } from "./signals.js";
import { renderDashboard } from "./render.js";

// How many trailing days every KPI comparator averages over. One number, so the
// tiles cannot each claim a different window, and the renderer reads it back off
// totals.trend rather than restating it.
const COMPARATOR_DAYS = 14;

// How far back a signal's "N days running" is counted, whatever period is on
// screen. At the cap the page says "60+", because the true run is unknown.
const RECURRENCE_DAYS = 60;

// First snapshot whose search totals are Google's own for every site. Earlier rows
// were summed from query rows and are short by the anonymized queries, so the two
// are never averaged together. Old rows are not rewritten.
const SEARCH_TOTALS_SINCE = "2026-12-25";

// Which instrumentation a site's numbers come from. RUM sites carry the Web
// Analytics beacon and are measured in sessions; zone sites have no HTML page to
// fire that beacon, so their numbers are HTTP request counts out of the zone log
// and are a different quantity entirely (see loadDashboard's totals split, and
// the "Two measurement classes" gotcha in AGENTS.md). Derived from config so no
// aggregate has to know a hostname.
const measurementOf = (site) => (site.trafficSource === "zone" ? "zone" : "rum");

// How many prepared statements go into one `env.DB.batch()` call.
//
// The night's writes used to be one batch. At 25 keyword rows per site that was
// roughly 300 statements; at KEYWORD_ROW_LIMIT (500) it is closer to 7,000 bound
// statements in a single call, which is well past the size any D1 batch should be
// asked to carry. So the stream is cut into chunks and the chunks are awaited
// **in order**.
//
// ORDER IS THE WHOLE CONTRACT HERE. Idempotency in `runDaily` is DELETE-then-
// INSERT per (table, host) for the snapshot date, and the statements are appended
// in that order; executing the chunks sequentially is what keeps a DELETE ahead of
// its INSERTs even when the two land in different chunks. Never run these
// concurrently (`Promise.all` over the chunks would be a silent data-loss bug),
// and never reorder or sort `stmts`.
//
// What chunking costs: a batch is a transaction, so a run that dies midway now
// leaves the night partially written instead of not written at all. That is
// recoverable and self-healing — every affected (table, host) is deleted and
// rewritten wholesale by the next run, and `/run` can be triggered by hand — and
// it is the cheaper failure than a batch that is refused outright.
export const D1_MAX_BATCH_STATEMENTS = 100;

// Execute prepared statements in order, in safely sized batches. Returns the
// number of batches issued, which is what the write check asserts against.
export async function batchInChunks(db, stmts, size = D1_MAX_BATCH_STATEMENTS) {
  let batches = 0;
  for (let i = 0; i < stmts.length; i += size) {
    // Sequential on purpose. See the ordering note above.
    await db.batch(stmts.slice(i, i + size));
    batches += 1;
  }
  return batches;
}

const utcDate = (d) => d.toISOString().slice(0, 10);
function addDays(dateStr, n) {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return utcDate(d);
}

// Runtime D1 bindings can apply additive migrations even when the deployment
// token lacks permission for the D1 management/import API.
async function ensureSchema(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS rum_repairs (
      date TEXT PRIMARY KEY,
      repaired_at TEXT NOT NULL
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_rum_sampling (
      date TEXT PRIMARY KEY,
      sample_interval REAL NOT NULL
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_pages (
      date TEXT NOT NULL,
      host TEXT NOT NULL,
      page TEXT NOT NULL,
      clicks INTEGER NOT NULL DEFAULT 0,
      impressions INTEGER NOT NULL DEFAULT 0,
      ctr REAL NOT NULL DEFAULT 0,
      position REAL NOT NULL DEFAULT 0,
      gsc_window TEXT,
      PRIMARY KEY (date, host, page)
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_pages_dh ON daily_pages(date, host)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_search_summary (
      date TEXT NOT NULL,
      host TEXT NOT NULL,
      clicks INTEGER NOT NULL DEFAULT 0,
      impressions INTEGER NOT NULL DEFAULT 0,
      ctr REAL NOT NULL DEFAULT 0,
      position REAL NOT NULL DEFAULT 0,
      gsc_window TEXT,
      PRIMARY KEY (date, host)
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_search_summary_dh ON daily_search_summary(date, host)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_cf_pages (
      date TEXT NOT NULL,
      host TEXT NOT NULL,
      page TEXT NOT NULL,
      visits INTEGER NOT NULL DEFAULT 0,
      views INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, host, page)
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_cf_pages_dh ON daily_cf_pages(date, host)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_zone_countries (
      date TEXT NOT NULL, host TEXT NOT NULL, country TEXT NOT NULL,
      visits INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (date, host, country)
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_zone_countries_dh ON daily_zone_countries(date, host)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_zone_status (
      date TEXT NOT NULL, host TEXT NOT NULL, status INTEGER NOT NULL,
      requests INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (date, host, status)
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_zone_status_dh ON daily_zone_status(date, host)`),
    // Verified-crawler categories for zone-sourced hosts. A floor on crawler
    // volume, not a bot/human split — see summarizeVerifiedBots in bots.js.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_zone_bots (
      date TEXT NOT NULL, host TEXT NOT NULL, category TEXT NOT NULL,
      requests INTEGER NOT NULL DEFAULT 0, visits INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, host, category)
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_zone_bots_dh ON daily_zone_bots(date, host)`),
    // Small closed zone-log dimensions (cacheStatus, HTTP method) as (dim, value)
    // rows, so another one needs no new table.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_zone_dims (
      date TEXT NOT NULL, host TEXT NOT NULL, dim TEXT NOT NULL, value TEXT NOT NULL,
      requests INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, host, dim, value)
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_zone_dims_dh ON daily_zone_dims(date, host)`),
    // R2 bucket analytics for hosts with an `r2Bucket` (see src/r2.js). One
    // summary row per night — storage snapshot, the day's operations by billing
    // class, and month-to-date class A/B for the free-tier meter — plus the
    // per-operation, per-object and (status, region) breakdowns behind it.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_r2_summary (
      date TEXT NOT NULL, host TEXT NOT NULL, bucket TEXT NOT NULL,
      object_count INTEGER NOT NULL DEFAULT 0, payload_bytes INTEGER NOT NULL DEFAULT 0,
      metadata_bytes INTEGER NOT NULL DEFAULT 0, upload_count INTEGER NOT NULL DEFAULT 0,
      ia_object_count INTEGER NOT NULL DEFAULT 0, ia_payload_bytes INTEGER NOT NULL DEFAULT 0,
      storage_at TEXT,
      requests INTEGER NOT NULL DEFAULT 0, response_bytes INTEGER NOT NULL DEFAULT 0,
      class_a INTEGER NOT NULL DEFAULT 0, class_b INTEGER NOT NULL DEFAULT 0,
      class_free INTEGER NOT NULL DEFAULT 0, class_unlisted INTEGER NOT NULL DEFAULT 0,
      errors INTEGER NOT NULL DEFAULT 0,
      mtd_class_a INTEGER NOT NULL DEFAULT 0, mtd_class_b INTEGER NOT NULL DEFAULT 0, mtd_start TEXT,
      PRIMARY KEY (date, host)
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_r2_ops (
      date TEXT NOT NULL, host TEXT NOT NULL, action_type TEXT NOT NULL, action_status TEXT NOT NULL,
      requests INTEGER NOT NULL DEFAULT 0, response_bytes INTEGER NOT NULL DEFAULT 0,
      object_bytes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, host, action_type, action_status)
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_r2_ops_dh ON daily_r2_ops(date, host)`),
    // kind 'read' = successful GetObject, 'missing' = GetObject for a key
    // that is not in the bucket.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_r2_objects (
      date TEXT NOT NULL, host TEXT NOT NULL, kind TEXT NOT NULL, object TEXT NOT NULL,
      requests INTEGER NOT NULL DEFAULT 0, response_bytes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, host, kind, object)
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_r2_objects_dh ON daily_r2_objects(date, host)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_r2_dims (
      date TEXT NOT NULL, host TEXT NOT NULL, dim TEXT NOT NULL, value TEXT NOT NULL,
      requests INTEGER NOT NULL DEFAULT 0, response_bytes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, host, dim, value)
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_r2_dims_dh ON daily_r2_dims(date, host)`),
    // Forum user login/activity stats (see discourse.js). Independent of the
    // CF/GSC tables above — sourced from each Discourse forum's /about.json.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_forum_activity (
      date TEXT NOT NULL, host TEXT NOT NULL,
      users_count INTEGER NOT NULL DEFAULT 0, active_today INTEGER NOT NULL DEFAULT 0,
      active_7d INTEGER NOT NULL DEFAULT 0, active_30d INTEGER NOT NULL DEFAULT 0,
      new_today INTEGER NOT NULL DEFAULT 0, new_7d INTEGER NOT NULL DEFAULT 0,
      new_30d INTEGER NOT NULL DEFAULT 0, posts_today INTEGER NOT NULL DEFAULT 0,
      posts_count INTEGER NOT NULL DEFAULT 0, topics_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, host)
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_forum_activity_dh ON daily_forum_activity(date, host)`),
    // Bing Webmaster Tools search stats (see src/bing.js). Independent of the
    // GSC tables above and deliberately narrower — see schema.sql for why there
    // is no daily_bing_pages.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_bing_summary (
      date TEXT NOT NULL, host TEXT NOT NULL,
      clicks INTEGER NOT NULL DEFAULT 0, impressions INTEGER NOT NULL DEFAULT 0,
      ctr REAL NOT NULL DEFAULT 0, bing_window TEXT,
      PRIMARY KEY (date, host)
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_bing_summary_dh ON daily_bing_summary(date, host)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_bing_keywords (
      date TEXT NOT NULL, host TEXT NOT NULL, query TEXT NOT NULL,
      clicks INTEGER NOT NULL DEFAULT 0, impressions INTEGER NOT NULL DEFAULT 0,
      avg_click_position REAL NOT NULL DEFAULT 0, avg_impression_position REAL NOT NULL DEFAULT 0,
      bing_window TEXT,
      PRIMARY KEY (date, host, query)
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_bing_keywords_dh ON daily_bing_keywords(date, host)`),
    // Every computed signal, not just the top one (spec item 14) — see the
    // comment on this table in schema.sql for why host is '' rather than NULL.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_signals (
      date TEXT NOT NULL, host TEXT NOT NULL, kind TEXT NOT NULL,
      severity INTEGER NOT NULL, headline TEXT, evidence TEXT,
      PRIMARY KEY (date, host, kind)
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_signals_dh ON daily_signals(date, host)`),
    // One row per (query, page) pair from the nightly pair pull (spec item 17).
    // daily_keywords is derived from these; daily_pages is NOT — see the note on
    // queryPages in gsc.js for the population difference.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_query_pages (
      date TEXT NOT NULL, host TEXT NOT NULL, query TEXT NOT NULL, page TEXT NOT NULL,
      clicks INTEGER NOT NULL DEFAULT 0, impressions INTEGER NOT NULL DEFAULT 0,
      position REAL NOT NULL DEFAULT 0, gsc_window TEXT,
      PRIMARY KEY (date, host, query, page)
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_qp_dh ON daily_query_pages(date, host)`),
    // RUM sessions the current-browser rule set aside (see bots.js), one row per
    // RUM host per night. The row's existence is also what marks that night's
    // daily_traffic/daily_referrers/daily_cf_pages rows as counted under the
    // rule: older rows hold raw totals, crawlers included, and loadDashboard
    // reads no RUM row without a marker.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_rum_filter (
      date TEXT NOT NULL, host TEXT NOT NULL,
      automated_visits INTEGER NOT NULL DEFAULT 0, automated_views INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, host)
    )`),
    // The newest version per browser series that night's rule counted from.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS daily_browser_current (
      date TEXT NOT NULL, browser TEXT NOT NULL, newest INTEGER NOT NULL,
      evidence INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, browser, newest)
    )`),
  ]);
  // Additive column on a pre-existing table: D1 has no "ADD COLUMN IF NOT
  // EXISTS", so swallow the one error that means it's already there.
  try {
    await env.DB.prepare(`ALTER TABLE daily_traffic ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0`).run();
  } catch (e) {
    if (!/duplicate column/i.test(e.message)) throw e;
  }
}

// The R2 panel's data for one host (see src/r2.js). `measured` is false until
// a night's pull has written a summary row for the latest date, and the panel
// says so rather than rendering a bucket of zeros.
function shapeR2(site, date, summaryRows, opRows, objectRows, dimRows) {
  const num = (v) => Number(v || 0);
  const toSummary = (row) => ({ date: row.date, bucket: row.bucket,
    objectCount: num(row.object_count), payloadBytes: num(row.payload_bytes), metadataBytes: num(row.metadata_bytes),
    uploadCount: num(row.upload_count), iaObjectCount: num(row.ia_object_count), iaPayloadBytes: num(row.ia_payload_bytes),
    storageAt: row.storage_at ?? null, requests: num(row.requests), responseBytes: num(row.response_bytes),
    classA: num(row.class_a), classB: num(row.class_b), classFree: num(row.class_free),
    classUnlisted: num(row.class_unlisted), errors: num(row.errors),
    mtdClassA: num(row.mtd_class_a), mtdClassB: num(row.mtd_class_b), mtdStart: row.mtd_start ?? null });
  const history = summaryRows.map(toSummary);
  const latest = history.find((row) => row.date === date) ?? null;
  const previous = latest ? history.filter((row) => row.date < date).at(-1) ?? null : null;
  const dim = (name) => dimRows.filter((d) => d.dim === name)
    .map((d) => ({ value: d.value, requests: num(d.requests), responseBytes: num(d.response_bytes) }));
  return {
    bucket: site.r2Bucket,
    measured: Boolean(latest),
    summary: latest,
    previous,
    history,
    ops: opRows.map((op) => ({ actionType: op.action_type, actionStatus: op.action_status,
      opClass: opClass(op.action_type), requests: num(op.requests),
      responseBytes: num(op.response_bytes), objectBytes: num(op.object_bytes) })),
    objects: objectRows.filter((o) => (o.kind ?? "read") === "read")
      .map((o) => ({ object: o.object, requests: num(o.requests), responseBytes: num(o.response_bytes) })),
    missing: objectRows.filter((o) => o.kind === "missing")
      .map((o) => ({ object: o.object, requests: num(o.requests) })),
    statuses: dim("status"),
    regions: dim("region"),
    cost: latest ? estimateR2Cost(latest) : null,
    pricing: R2_PRICING,
  };
}

// The RUM half of a night's write: every RUM host's counted traffic, referrers
// and landing pages, its daily_rum_filter marker, and the browser versions the
// rule counted from. Shared by runDaily and /backfill-rum so a rebuilt night is
// written exactly the way a live one is. DELETE-then-INSERT per (table, host),
// in order — see batchInChunks.
function rumWriteStatements(env, date, traffic, browsers, interval) {
  const stmts = [];
  for (const { host } of SITES.filter((site) => site.trafficSource !== "zone")) {
    const rec = traffic.get(host) ?? { views: 0, visits: 0, automatedVisits: 0, automatedViews: 0,
      referrers: new Map(), pages: new Map() };
    stmts.push(
      env.DB.prepare(
        `INSERT INTO daily_traffic (date,host,visits,views,bytes) VALUES (?,?,?,?,?)
         ON CONFLICT(date,host) DO UPDATE SET visits=excluded.visits, views=excluded.views, bytes=excluded.bytes`
      ).bind(date, host, rec.visits, rec.views, 0),
      env.DB.prepare(
        `INSERT OR REPLACE INTO daily_rum_filter (date,host,automated_visits,automated_views) VALUES (?,?,?,?)`
      ).bind(date, host, rec.automatedVisits ?? 0, rec.automatedViews ?? 0),
      env.DB.prepare(`DELETE FROM daily_referrers WHERE date=? AND host=?`).bind(date, host),
      env.DB.prepare(`DELETE FROM daily_cf_pages WHERE date=? AND host=?`).bind(date, host),
    );
    // Keep enough rows for accurate source-mix totals; the dashboard still
    // renders only the top eight referrers per domain.
    for (const r of topReferrers(rec.referrers, 50, host)) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO daily_referrers (date,host,referrer,kind,visits) VALUES (?,?,?,?,?)`
        ).bind(date, host, r.referrer, r.kind, r.visits),
      );
    }
    for (const p of topPages(rec.pages, 50)) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO daily_cf_pages (date,host,page,visits,views) VALUES (?,?,?,?,?)`
        ).bind(date, host, p.page, p.visits, p.views),
      );
    }
  }
  stmts.push(env.DB.prepare(`DELETE FROM daily_browser_current WHERE date=?`).bind(date));
  for (const b of browsers ?? []) {
    stmts.push(env.DB.prepare(
      `INSERT OR REPLACE INTO daily_browser_current (date,browser,newest,evidence) VALUES (?,?,?,?)`
    ).bind(date, b.browser, b.newest, b.evidence));
  }
  // Last, so a night that dies midway is not recorded as finer than its rows.
  stmts.push(env.DB.prepare(`INSERT OR REPLACE INTO daily_rum_sampling (date,sample_interval) VALUES (?,?)`)
    .bind(date, interval));
  return stmts;
}

// "forum.objectivismonline.com Chrome 156 MacOSX 777, ..." for the runs note.
const segmentSummary = (segments) =>
  segments.map((seg) => `${seg.rawHost} ${seg.browser} ${seg.version} ${seg.os} ${seg.visits}`).join(", ");

// Rebuild one past night's RUM rows under the current-browser rule (GET
// /backfill-rum?date=YYYY-MM-DD). Re-reads the 24h window that night's run
// covered (its runs.run_at when there is one, else the 13:00 cron time) and
// writes it the way runDaily would. Refuses a sampled answer like the nightly
// pull does: Cloudflare serves exact RUM for roughly the last week and a
// 1-in-10 sample after that, so older nights cannot be rebuilt and are left as
// they are. Touches only RUM tables, plus a zone
// host's daily_traffic row when it is missing; R2, forum and search rows stay.
async function backfillRum(env, date) {
  await ensureSchema(env);
  const run = await env.DB.prepare(`SELECT run_at FROM runs WHERE date=? AND ok=1 ORDER BY run_at DESC LIMIT 1`)
    .bind(date).first().catch(() => null);
  const until = run?.run_at ?? `${date}T13:00:00.000Z`;
  const since = new Date(new Date(until).getTime() - 24 * 3600 * 1000).toISOString();
  const { hosts, truncated, sampled, interval, degraded, browsers, segments } = await pullTraffic(env, since, until);
  // Unlike the nightly run, a repair never writes a sampled answer: it exists to
  // replace a bad night with an exact one, and a sampled re-read is no better.
  if (degraded.length || sampled.length) return { date, written: false, window: [since, until], degraded: [...sampled, ...degraded] };
  // A night whose RUM answer was unusable has no zone daily_traffic row either (see
  // rumEmpty). Fill it here, or writing the RUM rows makes this the latest date with
  // the zone hosts at zero. Read before the write, so a failure leaves the night alone.
  const zoneStmts = [];
  for (const site of SITES.filter((s) => s.trafficSource === "zone")) {
    const have = await env.DB.prepare(`SELECT date FROM daily_traffic WHERE date=? AND host=?`).bind(date, site.host).first();
    if (have) continue;
    const z = await pullZoneTraffic(env, site.zoneTag, site.host, since, until);
    zoneStmts.push(env.DB.prepare(`INSERT OR IGNORE INTO daily_traffic (date,host,visits,views,bytes) VALUES (?,?,?,?,?)`)
      .bind(date, site.host, z.visits, z.requests, z.bytes));
  }
  const batches = await batchInChunks(env.DB, [...zoneStmts, ...rumWriteStatements(env, date, hosts, browsers, interval)]);
  const counted = [...hosts.values()].reduce((sum, rec) => sum + rec.visits, 0);
  const automated = [...hosts.values()].reduce((sum, rec) => sum + rec.automatedVisits, 0);
  return { date, written: true, window: [since, until], counted, automated, batches, truncated, browsers, segments };
}

// ---- Nightly pull: Cloudflare + GSC -> D1 -> ntfy -------------------------
async function runDaily(env, now = new Date()) {
  await ensureSchema(env);
  const date = utcDate(now);
  const since = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
  const until = now.toISOString();
  const notes = [];

  // 1. Traffic + referrers (Cloudflare Web Analytics)
  // `rumTruncated` names any grouping that filled its row cap. Informational
  // (see `info` below), not a failure: the per-host totals are exact either way.
  const { hosts: traffic, truncated: rumTruncated, sampled: rumSampled, interval: rumInterval, degraded: rumDegraded, browsers, segments } = await pullTraffic(env, since, until);
  // Cloudflare answered with a sampled RUM result (counts in multiples of the
  // sample interval, small hosts rounding to zero) and it stayed sampled through
  // the retry budget. That does NOT block the run: the rows are written as
  // returned and the night is flagged in the runs note (informational, so ok stays
  // 1 and nothing alarms) and in the push. The 17:00 retry cron then re-pulls, and
  // `npm run backfill:rum` repairs a night by hand; both overwrite the sampled rows.
  // Only `degraded` (no evidence to date the current browsers from, so nothing
  // could be classified) skips the RUM rows, as a note so the run is ok=0.
  const rumSkipped = rumDegraded.length > 0;
  if (rumSkipped) {
    traffic.clear();
    notes.push(`rum pull unusable, traffic rows not written: ${rumDegraded.join("; ")}`.slice(0, 200));
  }
  // The primary account returned NO rows at all after the retry budget (2026-11-08:
  // every RUM host stored as zero, the page showed 6 sessions against ~594). That is
  // an outage of the read, not a coarse answer, and writing it replaces a real night
  // with zeros. Write no RUM rows and no daily_traffic row for the date (the page's
  // "latest" date is MAX(daily_traffic.date), so it keeps showing the last good night),
  // and keep the `rum sampled` note so the 17:00 retry cron still fires. ok stays 1.
  // Same treatment when the direct or browser-evidence rows are missing: the counts are
  // then misclassified, not coarse. 2026-12-25 was stored that way and showed
  // freecapitalists.org at 13 sessions during a Reddit spike.
  const rumEmpty = !rumSkipped
    && rumSampled.some((r) => /no rows returned|direct sessions missing|browser evidence too thin/.test(r));
  if (rumEmpty) traffic.clear();
  // A sampled answer never replaces a finer one already stored for this date
  // (2026-11-25: the 17:00 retry, at interval 10000, overwrote a 13:00 pull whose
  // primary account was exact, and the page showed 30 sessions against ~800).
  const stored = !rumSkipped && !rumEmpty && rumSampled.length
    ? await env.DB.prepare(`SELECT sample_interval FROM daily_rum_sampling WHERE date=?`).bind(date).first()
    : null;
  const rumKept = Boolean(stored) && stored.sample_interval <= rumInterval;
  if (rumKept) traffic.clear();

  // 1b. Zone-log traffic for hosts with no RUM beacon (trafficSource: "zone").
  // Merged into the same `traffic` map so the rest of this function doesn't
  // need to know which source a host came from; bytes/countries/statuses,
  // which the RUM path has no equivalent of, are kept alongside in zoneExtra.
  const zoneExtra = new Map();
  for (const site of SITES.filter((s) => s.trafficSource === "zone")) {
    try {
      const z = await pullZoneTraffic(env, site.zoneTag, site.host, since, until);
      traffic.set(site.host, { views: z.requests, visits: z.visits, referrers: new Map(), pages: new Map() });
      zoneExtra.set(site.host, { bytes: z.bytes, paths: z.paths, countries: z.countries,
        statuses: z.statuses, bots: z.bots, dims: z.dims });
    } catch (e) {
      notes.push(`zone traffic ${site.host}: ${e.message}`.slice(0, 140));
    }
  }

  const stmts = rumSkipped || rumEmpty || rumKept ? [] : rumWriteStatements(env, date, traffic, browsers, rumInterval);
  for (const { host } of SITES.filter((site) => site.trafficSource === "zone")) {
    const rec = traffic.get(host) ?? { views: 0, visits: 0, referrers: new Map(), pages: new Map() };
    const zx = zoneExtra.get(host);
    stmts.push(
      ...(rumEmpty ? [] : [env.DB.prepare(
        `INSERT INTO daily_traffic (date,host,visits,views,bytes) VALUES (?,?,?,?,?)
         ON CONFLICT(date,host) DO UPDATE SET visits=excluded.visits, views=excluded.views, bytes=excluded.bytes`
      ).bind(date, host, rec.visits, rec.views, zx?.bytes ?? 0)]),
      env.DB.prepare(`DELETE FROM daily_referrers WHERE date=? AND host=?`).bind(date, host),
      env.DB.prepare(`DELETE FROM daily_cf_pages WHERE date=? AND host=?`).bind(date, host),
      env.DB.prepare(`DELETE FROM daily_zone_countries WHERE date=? AND host=?`).bind(date, host),
      env.DB.prepare(`DELETE FROM daily_zone_status WHERE date=? AND host=?`).bind(date, host),
      env.DB.prepare(`DELETE FROM daily_zone_bots WHERE date=? AND host=?`).bind(date, host),
      env.DB.prepare(`DELETE FROM daily_zone_dims WHERE date=? AND host=?`).bind(date, host),
    );
    // Keep enough rows for accurate source-mix totals; the dashboard still
    // renders only the top eight referrers per domain.
    for (const r of topReferrers(rec.referrers, 50, host)) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO daily_referrers (date,host,referrer,kind,visits) VALUES (?,?,?,?,?)`
        ).bind(date, host, r.referrer, r.kind, r.visits),
      );
    }
    if (zx) {
      // Zone-sourced host: "top files" ranked by requests, plus country and
      // status-code breakdowns the RUM path has no equivalent of.
      for (const p of zx.paths) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO daily_cf_pages (date,host,page,visits,views) VALUES (?,?,?,?,?)`
          ).bind(date, host, p.path, p.requests, p.visits),
        );
      }
      for (const c of zx.countries) {
        stmts.push(
          env.DB.prepare(`INSERT INTO daily_zone_countries (date,host,country,visits) VALUES (?,?,?,?)`)
            .bind(date, host, c.country, c.visits),
        );
      }
      for (const st of zx.statuses) {
        stmts.push(
          env.DB.prepare(`INSERT INTO daily_zone_status (date,host,status,requests) VALUES (?,?,?,?)`)
            .bind(date, host, st.status, st.requests),
        );
      }
      // Verified-crawler categories, including the "(unverified)" remainder,
      // which is stored rather than dropped so the card can show what share of
      // the day the floor does not cover.
      for (const b of zx.bots ?? []) {
        stmts.push(
          env.DB.prepare(`INSERT INTO daily_zone_bots (date,host,category,requests,visits) VALUES (?,?,?,?,?)`)
            .bind(date, host, b.category, b.requests, b.visits),
        );
      }
      for (const d of zx.dims ?? []) {
        stmts.push(
          env.DB.prepare(`INSERT INTO daily_zone_dims (date,host,dim,value,requests,bytes) VALUES (?,?,?,?,?,?)`)
            .bind(date, host, d.dim, d.value, d.requests, d.bytes),
        );
      }
    }
  }

  // 1b'. R2 bucket analytics for hosts served from an R2 bucket (`r2Bucket` in
  // config). One subrequest per bucket. The DELETEs sit behind a successful
  // pull, same rule as the GSC tables below: a transient GraphQL failure keeps
  // the last good snapshot instead of blanking the card's R2 panel.
  const r2Buckets = [];
  for (const site of SITES.filter((s) => s.r2Bucket)) {
    const { host, r2Bucket: bucket } = site;
    let pull;
    try {
      pull = await pullR2(env, site.r2Account ?? CF_ACCOUNTS[0], bucket, since, until);
    } catch (e) {
      notes.push(`r2 ${bucket}: ${e.message}`.slice(0, 140));
      continue;
    }
    const r2 = summarizeR2(pull);
    r2Buckets.push({ host, bucket, objects: r2.objectCount, payloadBytes: r2.payloadBytes,
      requests: r2.requests, classA: r2.classA, classB: r2.classB });
    stmts.push(
      env.DB.prepare(`DELETE FROM daily_r2_ops WHERE date=? AND host=?`).bind(date, host),
      env.DB.prepare(`DELETE FROM daily_r2_objects WHERE date=? AND host=?`).bind(date, host),
      env.DB.prepare(`DELETE FROM daily_r2_dims WHERE date=? AND host=?`).bind(date, host),
      env.DB.prepare(
        `INSERT OR REPLACE INTO daily_r2_summary (date,host,bucket,object_count,payload_bytes,metadata_bytes,
           upload_count,ia_object_count,ia_payload_bytes,storage_at,requests,response_bytes,class_a,class_b,
           class_free,class_unlisted,errors,mtd_class_a,mtd_class_b,mtd_start)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(date, host, bucket, r2.objectCount, r2.payloadBytes, r2.metadataBytes, r2.uploadCount,
        r2.iaObjectCount, r2.iaPayloadBytes, r2.storageAt, r2.requests, r2.responseBytes, r2.classA, r2.classB,
        r2.classFree, r2.classUnlisted, r2.errors, r2.mtdClassA, r2.mtdClassB, r2.mtdStart),
    );
    for (const op of pull.ops) {
      stmts.push(env.DB.prepare(
        `INSERT INTO daily_r2_ops (date,host,action_type,action_status,requests,response_bytes,object_bytes) VALUES (?,?,?,?,?,?,?)`
      ).bind(date, host, op.actionType, op.actionStatus || "unknown", op.requests, op.responseBytes, op.objectBytes));
    }
    for (const [kind, rows] of [["read", pull.objects], ["missing", pull.missing]]) {
      for (const o of rows) {
        stmts.push(env.DB.prepare(
          `INSERT INTO daily_r2_objects (date,host,kind,object,requests,response_bytes) VALUES (?,?,?,?,?,?)`
        ).bind(date, host, kind, o.object, o.requests, o.responseBytes ?? 0));
      }
    }
    for (const [dim, rows] of [["status", pull.statuses], ["region", pull.regions]]) {
      for (const r of rows) {
        stmts.push(env.DB.prepare(
          `INSERT INTO daily_r2_dims (date,host,dim,value,requests,response_bytes) VALUES (?,?,?,?,?,?)`
        ).bind(date, host, dim, r.value, r.requests, r.responseBytes));
      }
    }
  }

  // 1c. Forum user login/activity stats (Discourse). Independent of the CF pull
  // above and of each other — one forum's about.json erroring must not stop the
  // rest of the night's write, so each pull is its own try/catch and a failure
  // becomes a note rather than an exception.
  for (const { host } of FORUMS) {
    try {
      const f = await pullForumStats(host);
      stmts.push(
        env.DB.prepare(
          `INSERT INTO daily_forum_activity
           (date,host,users_count,active_today,active_7d,active_30d,new_today,new_7d,new_30d,posts_today,posts_count,topics_count)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(date,host) DO UPDATE SET
             users_count=excluded.users_count, active_today=excluded.active_today,
             active_7d=excluded.active_7d, active_30d=excluded.active_30d,
             new_today=excluded.new_today, new_7d=excluded.new_7d, new_30d=excluded.new_30d,
             posts_today=excluded.posts_today, posts_count=excluded.posts_count, topics_count=excluded.topics_count`
        ).bind(date, host, f.usersCount, f.activeToday, f.active7d, f.active30d,
          f.newToday, f.new7d, f.new30d, f.postsToday, f.postsCount, f.topicsCount),
      );
    } catch (e) {
      notes.push(`forum activity ${host}: ${e.message}`.slice(0, 140));
    }
  }

  // 2. Keywords (Google Search Console) — freshest full window, GSC lags ~2 days
  let gscOk = false;
  // Hosts whose Search Console property errored, named so the ntfy push can say
  // which sites lost their search data. A per-host 403 (property string doesn't
  // match a property the service account can read) otherwise shows up only as
  // one truncated note in the runs table, which is how five sites sat with no
  // keyword data from 2026-08-11 until it was noticed by eye.
  const gscFailedHosts = new Set();
  // Hosts whose query+page pair pull came back truncated at QUERY_PAGE_ROW_LIMIT
  // and so cost a second, ["query"]-only request (spec item 17). Recorded in the
  // runs row's note so the subrequest cost is visible, but deliberately NOT a
  // `notes` entry: a note marks the run failed (`ok`), which trips item 12's
  // severity-1 stale-pipeline signal, and a site outgrowing a row cap is not a
  // pipeline failure.
  const truncatedPairHosts = [];
  if (env.GSC_SA_KEY) {
    try {
      const sa = JSON.parse(env.GSC_SA_KEY);
      const token = await getAccessToken(sa, Math.floor(now.getTime() / 1000));
      const gStart = addDays(date, -4);
      const gEnd = addDays(date, -2);
      const gscWindow = `${gStart}–${gEnd}`;
      for (const { host, gsc, gscPageFilter } of SITES) {
        if (!gsc) continue; // no Search Console property for this host (e.g. a zone-sourced file host)
        // Each table's DELETE is pushed immediately before that table's own
        // INSERTs, and only once the fetch that feeds it actually succeeded —
        // never unconditionally up front. The write is chunked (see
        // batchInChunks) and sequential in-order execution is what keeps a
        // DELETE ahead of its INSERTs once a site's ~500 keyword rows straddle a
        // chunk boundary, so a DELETE/INSERT pair for one table must still stay
        // adjacent in the stream; but gating the DELETE on success is what stops
        // a transient per-host failure (a timeout, a 5xx) from erasing that
        // day's existing rows with nothing to replace them — which used to leave
        // a real "retry the refresh" path (npm run refresh / /run) with no data
        // to recover, because the DELETE had already run regardless. This block
        // also stays inside the `if (env.GSC_SA_KEY)` guard, so a run with no
        // GSC key refreshes traffic without wiping keyword history at all.
        let pairs = [], rows = [], pages = [], summary = null;
        let pairsOk = false, keywordsOk = false, pagesOk = false;
        // The (query, page) pairs say which page ranks; the per-query rows are a
        // separate request because the pairs count one impression per page shown,
        // not per search (see summarizeQueryPages in gsc.js). A page-filtered host
        // is the exception: Google can only count it by page, so its rows come from
        // the pairs unless those were truncated.
        try {
          pairs = await queryQueryPages(token, gsc, gStart, gEnd, QUERY_PAGE_ROW_LIMIT, gscPageFilter);
          pairsOk = true;
        } catch (e) {
          notes.push(`gsc query pages ${host}: ${e.message}`.slice(0, 140));
          gscFailedHosts.add(host);
        }
        if (gscPageFilter && pairsOk && pairs.length < QUERY_PAGE_ROW_LIMIT) {
          rows = summarizeQueryPages(pairs);
          keywordsOk = true;
        } else {
          if (pairsOk && pairs.length >= QUERY_PAGE_ROW_LIMIT) truncatedPairHosts.push(host);
          try {
            rows = await queryKeywords(token, gsc, gStart, gEnd, KEYWORD_ROW_LIMIT, gscPageFilter);
            keywordsOk = true;
          } catch (e) {
            notes.push(`gsc queries ${host}: ${e.message}`.slice(0, 140));
            gscFailedHosts.add(host);
          }
        }
        try {
          pages = await queryPages(token, gsc, gStart, gEnd, 15, gscPageFilter);
          pagesOk = true;
        } catch (e) {
          notes.push(`gsc pages ${host}: ${e.message}`.slice(0, 140));
          gscFailedHosts.add(host);
        }
        // Always Google's own total, never a sum over query rows: those omit
        // anonymized queries. See querySearchSummary in gsc.js.
        try {
          summary = await querySearchSummary(token, gsc, gStart, gEnd, gscPageFilter);
        } catch (e) {
          notes.push(`gsc summary ${host}: ${e.message}`.slice(0, 140));
          gscFailedHosts.add(host);
        }
        if (pairsOk) {
          stmts.push(env.DB.prepare(`DELETE FROM daily_query_pages WHERE date=? AND host=?`).bind(date, host));
          for (const p of pairs) {
            stmts.push(
              env.DB.prepare(
                `INSERT INTO daily_query_pages (date,host,query,page,clicks,impressions,position,gsc_window) VALUES (?,?,?,?,?,?,?,?)`
              ).bind(date, host, p.query, p.page, p.clicks, p.impressions, p.position, gscWindow),
            );
          }
        }
        if (keywordsOk) {
          stmts.push(env.DB.prepare(`DELETE FROM daily_keywords WHERE date=? AND host=?`).bind(date, host));
          for (const k of rows) {
            stmts.push(
              env.DB.prepare(
                `INSERT INTO daily_keywords (date,host,query,clicks,impressions,position,gsc_window) VALUES (?,?,?,?,?,?,?)`
              ).bind(date, host, k.query, k.clicks, k.impressions, k.position, gscWindow),
            );
          }
        }
        if (pagesOk) {
          stmts.push(env.DB.prepare(`DELETE FROM daily_pages WHERE date=? AND host=?`).bind(date, host));
          for (const p of pages) {
            stmts.push(
              env.DB.prepare(
                `INSERT INTO daily_pages (date,host,page,clicks,impressions,ctr,position,gsc_window) VALUES (?,?,?,?,?,?,?,?)`
              ).bind(date, host, p.page, p.clicks, p.impressions, p.ctr, p.position, gscWindow),
            );
          }
        }
        if (summary) {
          stmts.push(env.DB.prepare(`DELETE FROM daily_search_summary WHERE date=? AND host=?`).bind(date, host));
          stmts.push(
            env.DB.prepare(
              `INSERT INTO daily_search_summary (date,host,clicks,impressions,ctr,position,gsc_window) VALUES (?,?,?,?,?,?,?)`
            ).bind(date, host, summary.clicks, summary.impressions, summary.ctr, summary.position, gscWindow),
          );
        }
      }
      gscOk = !notes.some((note) => note.startsWith("gsc "));
    } catch (e) {
      notes.push(`gsc auth: ${e.message}`.slice(0, 160));
    }
  } else {
    notes.push("GSC_SA_KEY not set — keywords skipped");
  }

  // One ordered stream, several batches. Not one batch: a night's writes now run
  // to roughly 7,000 statements, most of them keyword rows.
  await batchInChunks(env.DB, stmts);

  // 3. Record the run
  const totalVisits = [...traffic.values()].reduce((a, r) => a + r.visits, 0);
  const ok = notes.length === 0;
  // Informational, appended to the stored note but not to `notes`: see
  // truncatedPairHosts above for why it must not flip `ok`.
  const info = [
    ...(truncatedPairHosts.length
      ? [`gsc pairs truncated at ${QUERY_PAGE_ROW_LIMIT} (page shares incomplete): ${truncatedPairHosts.join(", ")}`] : []),
    ...(rumSampled.length ? [`rum sampled by Cloudflare, rows ${rumEmpty ? "NOT written (unusable answer, last good night kept)"
      : rumKept ? "NOT written (coarser than the stored pull, which is kept)" : "written as returned"}: ${rumSampled.join("; ")}`.slice(0, 200)] : []),
    ...(rumTruncated.length ? [`rum rows truncated at ${RUM_ROW_LIMIT}: ${rumTruncated.join(", ")}`] : []),
    // Informational, not a failure: which direct-only desktop segments the
    // second browser rule set aside tonight (see isDirectOnlySegment), so a
    // wrong call can be spotted in the runs table.
    ...(segments?.length ? [`direct-only segments set aside: ${segmentSummary(segments)}`.slice(0, 300)] : []),
  ];
  await env.DB.prepare(`INSERT OR REPLACE INTO runs (run_at,date,ok,note) VALUES (?,?,?,?)`)
    .bind(now.toISOString(), date, ok ? 1 : 0, [...notes, ...info].join(" | ") || "ok").run();

  // 4. ntfy push — counted sessions, re-read from what was just written.
  const summary = await summarizeToday(env, date).catch(() => null);
  // The push carries the finding, not only the volumes. The signal engine runs
  // read-side over what was just written rather than being re-derived here: one
  // copy of the rules, exactly as spec item 3 established for the opportunity
  // predicate. Quiet-success discipline is preserved — only a severity-1 signal
  // ("act today") is worth waking a phone for, and with none the push is
  // byte-for-byte what it was before.
  const dashboard = await loadDashboard(env).catch(() => null);
  const topSignal = (dashboard?.signals ?? []).find((signal) => signal.severity === 1) ?? null;
  await sendNtfy(env, traffic, totalVisits, gscOk, notes, summary, gscFailedHosts, topSignal, rumSkipped, rumSampled.length > 0, rumKept);

  // 5. Persist every computed signal, not just the top one picked out above
  // (spec item 14) — the record item 15's recurrence reads, and what a
  // routine acting on this dashboard's findings (per the fleet's own
  // standards) would read instead of re-deriving the rules. DELETE-then-
  // INSERT for the date, same idempotency convention as every other table,
  // in one batch (a handful of rows a night, nowhere near
  // D1_MAX_BATCH_STATEMENTS — batchInChunks is not needed here) — but still
  // DELETE-before-INSERT in that one batch, the same ordering rule the rest
  // of this function follows. host is '' rather than NULL for an estate-wide
  // signal (item 12) so the primary key (date, host, kind) stays usable — see
  // schema.sql. Non-fatal: this is a convenience record, not a data path
  // anything else in this function depends on, so a write failure here must
  // never fail the run, the same discipline sendNtfy above already follows.
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM daily_signals WHERE date=?`).bind(date),
    ...(dashboard?.signals ?? []).map((signal) =>
      env.DB.prepare(
        `INSERT INTO daily_signals (date,host,kind,severity,headline,evidence) VALUES (?,?,?,?,?,?)`
      ).bind(date, signal.host ?? "", signal.kind, signal.severity,
        signal.headline ?? null, JSON.stringify(signal.evidence ?? null))),
  ]).catch((e) => notes.push(`daily_signals write: ${e.message}`.slice(0, 140)));
  return { date, totalVisits, humanVisits: summary?.humanVisits ?? null,
    botVisits: summary?.botVisits ?? null, gscOk, gscFailedHosts: [...gscFailedHosts],
    topSignal: topSignal ? { kind: topSignal.kind, host: topSignal.host, headline: topSignal.headline } : null,
    truncatedPairHosts, rumTruncated, rumSkipped, rumEmpty, rumKept, rumSampled, r2Buckets, browsers, segments: segments ?? [], notes };
}

// ---- Nightly pull: Bing Search -> D1 --------------------------------------
// A SEPARATE Worker invocation from runDaily above, on its own cron trigger
// (see wrangler.jsonc) and its own /run-bing endpoint — not a second phase
// inside runDaily. This is deliberate, not an oversight: runDaily's GSC pull
// already runs close to Cloudflare's own per-invocation subrequest ceiling
// (50/request on this account's plan — see AGENTS.md's subrequest-budget
// entry), and adding Bing's calls to that same invocation would have put it
// right back at the edge the 2026-08-26 GSC fix just pulled it back from.
// Splitting the cron gives Bing its own fresh 50-request budget instead of
// spending out of GSC's, so growing the Bing site list doesn't re-create the
// GSC failure mode. It writes to daily_bing_summary/daily_bing_keywords only —
// disjoint tables from everything runDaily touches — so the two invocations
// never contend for the same row even if their schedules overlap.
// Shared by runBingDaily (live Worker-side fetch — see the ThrottleIP note on
// it below, it is expected to fail) and ingestBingDaily (the primary path: a
// GitHub Action fetches Bing from a non-Cloudflare IP and POSTs the same
// per-URL results to /ingest-bing). Both hand this the same shape a
// queryRankAndTraffic/queryKeywords call produces, one entry per URL, so the
// merge logic and the delete-immediately-before-insert ordering rule (see
// AGENTS.md's chunked-write gotcha) only exist once. `summaryOk`/`keywordsOk`
// mean "at least one URL fetch for this table did not throw" — see the
// per-table gating note above the original call site for why that, and not
// "every URL succeeded", is the right gate.
function applyBingHostWrite(env, date, host, { summaryParts = [], summaryOk = false, keywordParts = [], keywordsOk = false }, stmts) {
  if (summaryOk) {
    stmts.push(env.DB.prepare(`DELETE FROM daily_bing_summary WHERE date=? AND host=?`).bind(date, host));
    const summary = mergeBingSummaries(summaryParts);
    if (summary) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO daily_bing_summary (date,host,clicks,impressions,ctr,bing_window) VALUES (?,?,?,?,?,?)`
        ).bind(date, host, summary.clicks, summary.impressions, summary.ctr, summary.window),
      );
    }
  }
  if (keywordsOk) {
    stmts.push(env.DB.prepare(`DELETE FROM daily_bing_keywords WHERE date=? AND host=?`).bind(date, host));
    const { window: bingWindow, rows } = mergeBingKeywords(keywordParts);
    for (const k of rows) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO daily_bing_keywords
           (date,host,query,clicks,impressions,avg_click_position,avg_impression_position,bing_window)
           VALUES (?,?,?,?,?,?,?,?)`
        ).bind(date, host, k.query, k.clicks, k.impressions, k.avgClickPosition, k.avgImpressionPosition, bingWindow),
      );
    }
  }
}

// A site that used to carry a `bing` property and no longer does
// (davidveksler.com, whose apex property turned out to report its subdomain's
// traffic — see config.js) would otherwise keep the rows an earlier run wrote
// for today: the write loop only deletes for hosts it is about to rewrite.
// Clearing the current date for opted-out hosts costs 2 statements each and
// keeps "no Bing property" from looking, on the card, exactly like "Bing had
// nothing today". Only today's rows; stored history is never deleted here.
function clearBingForOptedOutSites(env, date, stmts) {
  for (const site of SITES.filter((s) => !bingUrlsOf(s).length)) {
    stmts.push(env.DB.prepare(`DELETE FROM daily_bing_summary WHERE date=? AND host=?`).bind(date, site.host));
    stmts.push(env.DB.prepare(`DELETE FROM daily_bing_keywords WHERE date=? AND host=?`).bind(date, site.host));
  }
}

// NOTE (2026-09-11): confirmed this always fails from inside the Worker.
// Bing's `ErrorCode 17 "ThrottleIP"` is not this project's account, key, or
// volume being throttled — the identical GetUserSites call, same key, from a
// non-Cloudflare IP succeeded instantly, while every call routed through
// Cloudflare Workers' shared egress pool 400s. That pool is shared across
// every Workers customer, so this is a structural block on Cloudflare's IP
// range from Bing's side, not something pacing or a key rotation can fix (see
// the 2026-09-09 AGENTS.md note this superseded). The primary path is now
// ingestBingDaily below, fed by scripts/bing-pull.mjs running in GitHub
// Actions (a different, unflagged IP). This function and the BING_CRON
// scheduled trigger are gone from wrangler.jsonc; `/run-bing` is kept only as
// a manual diagnostic (e.g. to re-test whether Cloudflare's range is ever
// unblocked) and is expected to report ThrottleIP failures until it is.
async function runBingDaily(env, now = new Date()) {
  await ensureSchema(env);
  const date = utcDate(now);
  const notes = [];
  const stmts = [];

  // Only SITES entries with a `bing` property (populated once a site has
  // actually been verified in Bing Webmaster Tools and its exact URL string
  // discovered with getUserSites — see config.js). Deliberately 2 calls per
  // site (summary + keywords), not 3: see the subrequest-budget note in
  // src/bing.js for why GetPageStats is left out. One host's failure must not
  // stop the rest of the pull, same per-host try/catch discipline as GSC.
  const bingSites = SITES.filter((s) => bingUrlsOf(s).length);
  if (!bingSites.length) {
    notes.push("no SITES entry has a `bing` property set — nothing to pull");
  } else if (!env.BING_API_KEY) {
    notes.push("BING_API_KEY not set — Bing stats skipped");
  } else {
    // A site is usually one Bing property, but can be several: Bing verifies
    // objectivismonline.com and forum.objectivismonline.com separately even
    // though this dashboard shows them as one site and Search Console covers
    // both with one domain property. The URLs are pulled independently and
    // merged into the single row per (date, host) the schema stores — see the
    // merge functions in src/bing.js. One URL failing costs that URL's share of
    // the site, not the site, hence the try/catch inside each loop.
    for (const site of bingSites) {
      const host = site.host;
      const urls = bingUrlsOf(site);
      // Same discipline as GSC's per-table gating in runDaily: each table's
      // DELETE runs only once at least one of this host's URL fetches for that
      // table actually succeeded (didn't throw). `queryBingSummary`/
      // `queryBingKeywords` returning null/empty on success (Bing genuinely
      // has no date yet) is a real answer and still clears+rewrites the
      // table; only a thrown error (timeout, 5xx) leaves the existing day's
      // rows alone so a re-run can recover them instead of finding them
      // already erased.
      const summaryParts = [];
      let summaryOk = false;
      for (const url of urls) {
        try {
          summaryParts.push(await queryBingSummary(env.BING_API_KEY, url));
          summaryOk = true;
        } catch (e) {
          notes.push(`bing summary ${host} (${url}): ${e.message}`.slice(0, 140));
        }
      }
      const keywordParts = [];
      let keywordsOk = false;
      for (const url of urls) {
        try {
          keywordParts.push(await queryBingKeywords(env.BING_API_KEY, url));
          keywordsOk = true;
        } catch (e) {
          notes.push(`bing keywords ${host} (${url}): ${e.message}`.slice(0, 140));
        }
      }
      applyBingHostWrite(env, date, host, { summaryParts, summaryOk, keywordParts, keywordsOk }, stmts);
    }

    clearBingForOptedOutSites(env, date, stmts);
  }

  const batches = await batchInChunks(env.DB, stmts);
  // Deliberately no `runs` table row here: that table is read by loadDashboard
  // as "last run OK / see run log" for the main nightly write, and a second
  // writer racing it would make that indicator describe whichever of the two
  // pulls happened to run last rather than the one it was built to describe.
  // Failures are visible via `wrangler tail` and this function's own return
  // value (surfaced by /run-bing), the same as any other Worker invocation.
  // `properties` is the subrequest count this invocation actually spent (2 per
  // Bing URL, not per site) — the number to read against the 50/request ceiling
  // when the Bing list grows, since a site can now carry more than one URL.
  return { date, sites: bingSites.map((s) => s.host),
    properties: bingSites.reduce((sum, s) => sum + bingUrlsOf(s).length, 0),
    batches, ok: notes.length === 0, notes };
}

// The primary Bing write path as of 2026-09-11 (see the note on runBingDaily
// above): `/ingest-bing` receives already-fetched per-URL results from
// scripts/bing-pull.mjs running as a scheduled GitHub Action, and this
// function only does the merge-and-write half — no fetch, no Bing IP to be
// throttled on. `results` is `[{ host, summaryOk, summaryParts, keywordsOk,
// keywordParts, errors }]`, one entry per SITES host, in the exact shape
// applyBingHostWrite already expects (each part is whatever
// queryRankAndTraffic/queryKeywords returned for one Bing URL, or omitted if
// that URL's fetch threw) — the Action reuses those same two functions from
// src/bing.js so this Worker-side code never re-implements Bing's wire shape.
// Only hosts SITES actually configures with a `bing` property are written;
// anything else in the payload is reported and ignored rather than trusted,
// since this endpoint is reachable by anyone with REFRESH_KEY, not just the
// one Action that is supposed to call it.
async function ingestBingDaily(env, date, results) {
  await ensureSchema(env);
  const notes = [];
  const stmts = [];
  const bingHosts = new Set(SITES.filter((s) => bingUrlsOf(s).length).map((s) => s.host));
  const seen = new Set();
  for (const entry of Array.isArray(results) ? results : []) {
    const host = entry?.host;
    if (!host || !bingHosts.has(host)) {
      notes.push(`ingest-bing: ignored result for unconfigured host "${host}"`.slice(0, 140));
      continue;
    }
    seen.add(host);
    for (const err of entry.errors ?? []) notes.push(String(err).slice(0, 140));
    applyBingHostWrite(env, date, host, {
      summaryParts: entry.summaryParts, summaryOk: !!entry.summaryOk,
      keywordParts: entry.keywordParts, keywordsOk: !!entry.keywordsOk,
    }, stmts);
  }
  // A host configured with a `bing` property but missing from this payload
  // (the Action itself failed before reaching it, or was run with a stale
  // SITES list) keeps its existing rows rather than being silently cleared —
  // same "no fetch, no delete" rule runBingDaily uses for a thrown error.
  for (const host of bingHosts) {
    if (!seen.has(host)) notes.push(`ingest-bing: no result for ${host} — its rows for ${date} are unchanged`);
  }
  clearBingForOptedOutSites(env, date, stmts);
  const batches = await batchInChunks(env.DB, stmts);
  return { date, sites: [...seen], batches, ok: notes.length === 0, notes };
}

// Today's counted sessions per RUM host and the automated sessions set aside,
// re-read from what was just written so the push and the page agree.
async function summarizeToday(env, date) {
  const [traffic, filtered] = await Promise.all([
    env.DB.prepare(`SELECT host,visits FROM daily_traffic WHERE date=?`).bind(date).all(),
    env.DB.prepare(`SELECT host,automated_visits FROM daily_rum_filter WHERE date=?`).bind(date).all(),
  ]);
  const rumHosts = new Set(SITES.filter((site) => site.trafficSource !== "zone").map((site) => site.host));
  const marked = new Set((filtered.results ?? []).map((row) => row.host));
  let humanVisits = 0;
  const perHost = new Map();
  for (const row of traffic.results ?? []) {
    if (!rumHosts.has(row.host) || !marked.has(row.host)) continue;
    const visits = Number(row.visits || 0);
    humanVisits += visits;
    if (visits) perHost.set(row.host, visits);
  }
  const automated = (filtered.results ?? []).map((row) => [row.host, Number(row.automated_visits || 0)])
    .filter(([, visits]) => visits > 0).sort((x, y) => y[1] - x[1]);
  const botVisits = automated.reduce((sum, [, visits]) => sum + visits, 0);
  return { humanVisits, botVisits, perHost, automatedHosts: automated.map(([host]) => host) };
}

async function sendNtfy(env, traffic, totalVisits, gscOk, notes, summary, gscFailedHosts = new Set(), topSignal = null, rumSkipped = false, rumSampled = false, rumKept = false) {
  if (!env.NTFY_TOPIC) return;
  const ranked = summary
    ? [...summary.perHost.entries()].sort((a, b) => b[1] - a[1])
    : [...traffic.entries()].sort((a, b) => b[1].visits - a[1].visits).map(([h, r]) => [h, r.visits]);
  const top = ranked.slice(0, 4).map(([h, v]) => `${h.replace(/^www\./, "")}: ${v}`).join("\n");
  const headline = summary ? `${summary.humanVisits} visitors (24h)` : `${totalVisits} visitors (24h)`;
  const crawlers = summary?.botVisits
    ? `\n🤖 ${summary.botVisits} automated sessions excluded (${summary.automatedHosts.slice(0, 3).join(", ")})` : "";
  // Name the sites that lost search data. The raw note is a truncated Google
  // error body, which reads as noise; the host list is what says "go fix that
  // property in Search Console".
  const gscWarn = gscOk ? ""
    : gscFailedHosts.size
      ? `\n⚠ no search data: ${[...gscFailedHosts].join(", ")}`.slice(0, 300)
      : `\n⚠ keywords: ${notes[0] || "skipped"}`;
  // Only severity 1 ("act today") is added. Nothing else changes about the push,
  // so a quiet day still reads exactly as it did before the signal engine existed.
  const finding = topSignal ? `\n\n❗ ${topSignal.headline}\n→ ${topSignal.action}` : "";
  // A skipped RUM pull writes nothing, so the headline above is last night's
  // history, not this window; a sampled one is written but coarse. Say so either
  // way rather than let it read as a quiet day.
  const rumWarn = rumSkipped ? "\n⚠ RUM pull unusable; traffic not updated (retry: npm run refresh)"
    : rumKept ? "\n⚠ Cloudflare sampled this pull; the finer figures already stored for today are kept"
    : rumSampled ? "\n⚠ Cloudflare sampled the RUM data; counts are coarse until the hourly repair gets an exact answer (or npm run backfill:rum)" : "";
  const body = `${headline}\n${top}${crawlers}${gscWarn}${rumWarn}${finding}`;
  try {
    await fetch(`https://ntfy.sh/${env.NTFY_TOPIC}`, {
      method: "POST",
      headers: { Title: "Traffic + Search — daily", Tags: "bar_chart", Priority: "default" },
      body,
    });
  } catch (_) { /* non-fatal */ }
}

// The cron entry point. runDaily throws on a failed Cloudflare pull, and on
// 2026-09-29 that escaped waitUntil with no runs row and no push, so the page went
// a day stale with nothing saying so. A failure now leaves an ok=0 row (which the
// severity-1 stale-pipeline signal and /health both read) and pushes an alert.
// The row is keyed on the current time, so it never overwrites a successful run.
async function runDailyGuarded(env) {
  try {
    return await runDaily(env);
  } catch (err) {
    const message = String(err?.message ?? err).slice(0, 500);
    const now = new Date();
    try {
      await env.DB.prepare(`INSERT OR REPLACE INTO runs (run_at,date,ok,note) VALUES (?,?,?,?)`)
        .bind(now.toISOString(), now.toISOString().slice(0, 10), 0, `runDaily threw: ${message}`).run();
    } catch (_) { /* D1 down too; the push below is still worth sending */ }
    if (env.NTFY_TOPIC) {
      try {
        await fetch(`https://ntfy.sh/${env.NTFY_TOPIC}`, {
          method: "POST",
          headers: { Title: "Stats dashboard: nightly pull FAILED", Tags: "warning", Priority: "high" },
          body: `${message}\n\nRetry: npm run refresh`,
        });
      } catch (_) { /* non-fatal */ }
    }
    throw err;
  }
}

// The second cron (`RETRY_CRON`, four hours after the nightly one). Cloudflare's
// sampled-RUM answers are transient, but the in-run retries only span about 50
// seconds, so a sampled 13:00 run used to leave the page without traffic until
// someone ran `npm run refresh`. This re-runs the pull only when the latest `runs`
// row carries a recent `rum sampled` note; any other state (a healthy run, a thrown
// run, a manual /run that already healed it) is a quiet no-op, because repeating a
// pull that did not fail for this reason would only spend subrequests and re-push.
// A sampled night is written (ok=1, with a `rum sampled` note), so the note, not
// ok, is what marks it. The runs row is keyed on time, so a retry that is still
// sampled just adds another noted row and the next day's 13:00 run starts clean.
export const RETRY_CRON = "0 17 * * *";
const RETRY_MAX_AGE_MS = 12 * 3600 * 1000;

async function runRetryIfSampled(env, now = new Date()) {
  const row = await env.DB.prepare(`SELECT run_at,ok,note FROM runs ORDER BY run_at DESC LIMIT 1`).first();
  const age = row ? now.getTime() - new Date(row.run_at).getTime() : Infinity;
  const sampled = row && /rum sampled/.test(row.note ?? "") && age <= RETRY_MAX_AGE_MS;
  if (!sampled) return { retried: false };
  // The hourly repair may already have replaced today's rows with an exact read.
  const repaired = await env.DB.prepare(`SELECT date FROM rum_repairs WHERE date=?`)
    .bind(row.run_at.slice(0, 10)).first().catch(() => null);
  if (repaired) return { retried: false };
  return { retried: true, result: await runDailyGuarded(env) };
}

// Automatic repair of sampled nights. Cloudflare's RUM answer is sampled when it is
// read at pull time but is usually exact when the same window is re-read hours or
// days later (until it coarsens past roughly a week), so a night flagged `rum sampled`
// is re-read by `backfillRum`, which refuses any answer that is still sampled. A night
// leaves the queue only when a repair wrote it (`rum_repairs`), so one that is still
// sampled is retried at the next run until it ages out of the lookback. Runs hourly
// (REPAIR_CRON) and includes today: 13:00 pulls came back sampled on most December
// nights, and waiting for the next day's 17:00 run left the page wrong for over a day.
// Off the top of the hour, clear of the 13:00 and 17:00 pulls. At most
// REPAIR_MAX_NIGHTS per run keeps the subrequests bounded (2 to 5 per night).
export const REPAIR_CRON = "37 * * * *";
const REPAIR_LOOKBACK_DAYS = 6;
const REPAIR_MAX_NIGHTS = 3;

async function repairSampledNights(env, now = new Date()) {
  // A cheap single statement, not ensureSchema: on a night with nothing to repair
  // (the usual one) this cron must not run the whole schema batch.
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS rum_repairs (date TEXT PRIMARY KEY, repaired_at TEXT NOT NULL)`).run();
  const today = utcDate(now);
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT date FROM runs
       WHERE note LIKE '%rum sampled%' AND date >= ? AND date <= ?
         AND date NOT IN (SELECT date FROM rum_repairs)
       ORDER BY date DESC LIMIT ?`
  ).bind(addDays(today, -REPAIR_LOOKBACK_DAYS), today, REPAIR_MAX_NIGHTS).all();
  const out = [];
  for (const { date } of results ?? []) {
    try {
      const r = await backfillRum(env, date);
      if (r.written) {
        await env.DB.prepare(`INSERT OR REPLACE INTO rum_repairs (date, repaired_at) VALUES (?,?)`)
          .bind(date, now.toISOString()).run();
      }
      out.push({ date, written: r.written, counted: r.counted, degraded: r.degraded });
    } catch (e) {
      out.push({ date, written: false, error: String(e?.message ?? e).slice(0, 200) });
    }
  }
  return out;
}

// The 17:00 cron: the same-day retry, then the repair of earlier sampled nights. A
// failed retry has already left its own ok=0 row and push (runDailyGuarded), so it
// must not stop the repair from running.
async function runRetryCron(env) {
  let retry;
  try { retry = await runRetryIfSampled(env); } catch (e) { retry = { retried: true, error: String(e?.message ?? e) }; }
  const repaired = await repairSampledNights(env);
  if (repaired.length) console.log("rum repair", JSON.stringify(repaired));
  return { retry, repaired };
}

// ---- Read from D1 and render ---------------------------------------------
// Cards are laid out domain-first: every host of a registrable domain sits in
// one run, the runs are ordered by the domain's own popularity, and hosts are
// ordered by theirs inside it. The same sort key drives both levels, so "biggest
// first" means the same thing at each — a domain's rank is the aggregate of
// exactly the metric its own cards are ranked by, never a different one.
//
// Called once per measurement class and never across them, for the same reason
// bySort is: a domain owning both a RUM host and a zone host (freecapitalists.org
// does — library. is zone-sourced) gets a group in each section, ranked against
// its own class. Summing 19,506 HTTP requests into a session ranking is the exact
// mistake the RUM/zone split exists to prevent, and without this it would come
// back as a domain outranking every other on a metric it does not share.
function groupByDomain(list, bySort, sort) {
  const groups = new Map();
  for (const site of list) {
    if (!groups.has(site.domain)) groups.set(site.domain, []);
    groups.get(site.domain).push(site);
  }
  // A group's rank is its members' aggregate of the active metric: total visits
  // for traffic; the best single gain for "biggest gain" (a domain is as
  // interesting as its most-moved host — summing ratios across hosts of wildly
  // different size would mean nothing); the name itself for "domain name".
  const rankOf = (members) => sort === "change"
    ? Math.max(...members.map((s) => s.delta ?? -Infinity))
    : members.reduce((sum, s) => sum + (s.visits || 0), 0);
  const byGroup = sort === "name"
    ? (a, b) => a[0].localeCompare(b[0])
    : (a, b) => rankOf(b[1]) - rankOf(a[1]);
  return [...groups.entries()].sort(byGroup).flatMap(([, members]) => members.sort(bySort));
}

async function loadDashboard(env, options = {}) {
  const requestedDays = Number(options.periodDays);
  const periodDays = [1, 7, 30].includes(requestedDays) ? requestedDays : 1;
  const domain = SITES.some((site) => site.host === options.domain) ? options.domain : null;
  const sort = ["traffic", "change", "name"].includes(options.sort) ? options.sort : "traffic";
  const selectedSites = domain ? SITES.filter((site) => site.host === domain) : SITES;
  const selectedHosts = new Set(selectedSites.map((site) => site.host));
  const latest = await env.DB.prepare(`SELECT MAX(date) AS d FROM daily_traffic`).first();
  const date = latest?.d;
  if (!date) {
    return { date: null, coverageStart: null, generatedAt: new Date().toISOString(), dataUpdatedAt: null, run: null,
      periodDays, domain, sort, allDomains: SITES.map((site) => site.host), signals: [],
      forums: FORUMS.map(({ name, host }) => ({ host, name, usersCount: 0, activeToday: 0, active7d: 0,
        active30d: 0, newToday: 0, new7d: 0, new30d: 0, postsToday: 0, postsCount: 0, topicsCount: 0,
        meanActiveToday: 0, spark: [], hasData: false })),
      totals: { sampledNights: [], visits: 0, views: 0, pagesPerSession: 0, search: 0,
        domains: selectedSites.length, active: 0,
        rumDomains: selectedSites.filter((s) => measurementOf(s) === "rum").length,
        zoneDomains: selectedSites.filter((s) => measurementOf(s) === "zone").length,
        previousVisits: 0, delta: null, daysAvailable: 0, previousDaysAvailable: 0,
        automatedVisits: 0, automatedViews: 0, previousAutomatedVisits: 0, automatedShare: 0,
        browsers: [], countedSince: null,
        sourceMix: { direct: 0, search: 0, social: 0, referral: 0, internal: 0, unattributed: 0 },
        internalMeasured: false,
        zone: { visits: 0, requests: 0, bytes: 0, sites: 0, hosts: [] },
        gscClicks: 0, gscImpressions: 0, gscCtr: 0, gscPosition: 0, searchDataDomains: 0,
        gscMedianPosition: 0, gscPositionQueries: 0, gscTop10Queries: 0, gscExpectedCtr: 0,
        gscSampleCtr: 0, gscSampleClicks: 0, gscSampleImpressions: 0, gscSampleQueries: 0,
        gscSampleShare: 0,
        bingClicks: 0, bingImpressions: 0, bingMedianPosition: 0, bingPositionQueries: 0, bingTop10Queries: 0,
        ai: { visits: 0, previousVisits: 0, delta: null, engines: [], hosts: [] },
        trend: { window: COMPARATOR_DAYS, days: 0, visitsPerDay: 0, viewsPerDay: 0, searchPerDay: 0, aiPerDay: 0,
          gscSnapshots: 0, gscClicksPerSnapshot: 0, gscImpressionsPerSnapshot: 0, gscCtr: 0,
          gscWindowFirst: null, gscWindowLast: null, gscSeries: [] },
        opportunities: 0, snippetOpportunities: 0, rankOpportunities: 0 },
      sites: selectedSites.map((s) => ({ host: s.host, domain: registrableDomain(s.host),
        visits: 0, views: 0, previousVisits: 0,
        automatedVisits: 0, automatedViews: 0, previousAutomatedVisits: 0,
        measuredDays: 0, previousMeasuredDays: 0,
        delta: null, referrers: [], keywords: [], pages: [], cfPages: [], searchSummary: null,
        bingSummary: null, bingKeywords: [], bingWindow: null,
        bytes: 0, zoneCountries: [], zoneStatuses: [], zoneSourced: measurementOf(s) === "zone",
        measurement: measurementOf(s),
        zoneBots: measurementOf(s) === "zone" ? summarizeVerifiedBots([]) : null,
        zoneNonContent: measurementOf(s) === "zone" ? summarizeNonContent([], []) : null,
        zoneCache: null, zoneMethods: [], r2: null,
        opportunities: { snippet: [], rank: [] }, opportunityCount: 0,
        pageOpportunities: { snippet: [], rank: [] }, cannibalized: [],
        queryDenyPatterns: s.queryDenyPatterns ?? [],
        sources: { direct: 0, search: 0, social: 0, referral: 0, internal: 0, unattributed: 0 },
        spark: [] })) };
  }
  const start = addDays(date, -(periodDays - 1));
  const previousEnd = addDays(start, -1);
  const previousStart = addDays(previousEnd, -(periodDays - 1));
  // Trailing history for the sparklines and 14-day comparators; it reaches back
  // over the comparison period too.
  const historyStart = [previousStart, addDays(date, -29)].sort()[0];
  // THE THREE SEARCH CONSOLE READS ARE DELIBERATELY NOT THE SAME WIDTH.
  //
  // `daily_search_summary` spans the history window, because the search tiles'
  // comparator is built from its trailing rows and there is no other source for
  // it. `daily_keywords` and `daily_pages` are read for the LATEST DAY ONLY:
  // spec item 8 widened all three, but every consumer of those two filters
  // straight back down to `date`, so the trailing rows were read and thrown away.
  // That was a few thousand wasted rows a page load at 25 keywords per site; at
  // KEYWORD_ROW_LIMIT (500) it would be up to 30 days x 12 sites x 500 = 180,000
  // rows on every dashboard load, for nothing.
  //
  // If spec item 11 (recurrence) ever needs per-query or per-page history, widen
  // them back — and price it first: recurrence over 14 days is ~84,000 keyword
  // rows a load, and it should read a narrower projection (host, date, query) or a
  // pre-aggregated table rather than the whole row.
  //
  // Whatever the width, these rows are a ROLLING WINDOW, NOT A DAILY SERIES: they
  // are keyed by the date the snapshot was taken, not by the period they measure.
  // runDaily asks GSC for `date-4 .. date-2`, so consecutive rows overlap by two
  // days out of three and a day-over-day difference between them is not a
  // like-for-like change. Only trailing averages are computed from them, and any
  // date a human reads comes from `gsc_window`, never from `date`.
  const pagesQuery = env.DB.prepare(
    `SELECT date,host,page,clicks,impressions,ctr,position,gsc_window FROM daily_pages WHERE date=? ORDER BY clicks DESC, impressions DESC`
  ).bind(date).all().catch(() => ({ results: [] }));
  // (query, page) pairs, latest day only — same width and same reason as the two
  // reads above (spec item 17). Same schema-tolerance .catch: the table arrives
  // with ensureSchema on the next run, and until then every query simply
  // carries no page rather than the page 500ing.
  const queryPagesQuery = env.DB.prepare(
    `SELECT date,host,query,page,clicks,impressions,position FROM daily_query_pages WHERE date=? ORDER BY impressions DESC, clicks DESC`
  ).bind(date).all().catch(() => ({ results: [] }));
  const searchSummaryQuery = env.DB.prepare(
    `SELECT date,host,clicks,impressions,ctr,position,gsc_window FROM daily_search_summary WHERE date BETWEEN ? AND ?`
  ).bind(historyStart, date).all().catch(() => ({ results: [] }));
  // Bing Search (Bing Webmaster Tools) — latest snapshot only, same "current
  // card, not a trend" treatment as the GSC keyword/page reads above, and the
  // same schema-tolerance .catch (the tables arrive with ensureSchema on the
  // next run for any site that hasn't had a Bing pull yet).
  const bingSummaryQuery = env.DB.prepare(
    `SELECT host,clicks,impressions,ctr,bing_window FROM daily_bing_summary WHERE date=?`
  ).bind(date).all().catch(() => ({ results: [] }));
  const bingKeywordsQuery = env.DB.prepare(
    `SELECT host,query,clicks,impressions,avg_click_position,avg_impression_position,bing_window
     FROM daily_bing_keywords WHERE date=? ORDER BY clicks DESC, impressions DESC`
  ).bind(date).all().catch(() => ({ results: [] }));
  // Referrers and landing pages keep their date so legacy (pre-rule) RUM days
  // can be dropped below, the same as the traffic rows they belong to.
  const cfPagesQuery = env.DB.prepare(
    `SELECT date,host,page,visits,views FROM daily_cf_pages WHERE date BETWEEN ? AND ?`
  ).bind(start, date).all().catch(() => ({ results: [] }));
  // Zone-sourced hosts only: country breakdown, latest day only (same "latest
  // snapshot, not trended" treatment as keywords/pages above).
  const zoneCountriesQuery = env.DB.prepare(
    `SELECT host,country,visits FROM daily_zone_countries WHERE date=? ORDER BY visits DESC`
  ).bind(date).all().catch(() => ({ results: [] }));
  // Status codes are read over the whole history window, not just the latest day:
  // daily_zone_status has always stored a row per day, and the `error-spike`
  // signal needs a 14-day baseline to say whether today's 4xx share is a spike or
  // just what this host looks like. Widening an existing read beats adding a
  // query. The card still renders the latest day only.
  const zoneStatusQuery = env.DB.prepare(
    `SELECT date,host,status,requests FROM daily_zone_status WHERE date BETWEEN ? AND ? ORDER BY date ASC, requests DESC`
  ).bind(historyStart, date).all().catch(() => ({ results: [] }));
  // Verified crawlers per category. Same schema tolerance as the queries above:
  // the table arrives with ensureSchema on the next run, and until then the
  // dashboard renders without it rather than 500ing.
  const zoneBotsQuery = env.DB.prepare(
    `SELECT host,category,requests,visits FROM daily_zone_bots WHERE date=? ORDER BY requests DESC`
  ).bind(date).all().catch(() => ({ results: [] }));
  // Forum activity read over the same history window as the traffic sparkline
  // (14 days back from `historyStart`'s wider span, trimmed to COMPARATOR_DAYS
  // below) so its own trend line and mean use identically-shaped history.
  const forumActivityQuery = env.DB.prepare(
    `SELECT date,host,users_count,active_today,active_7d,active_30d,new_today,new_7d,new_30d,posts_today,posts_count,topics_count
     FROM daily_forum_activity WHERE date BETWEEN ? AND ? ORDER BY date ASC`
  ).bind(historyStart, date).all().catch(() => ({ results: [] }));
  // Real recurrence (spec item 15), read from what item 14 persists. A fixed
  // RECURRENCE_DAYS, NOT the history window: that one follows the period toggle, so
  // the same signal read "29 days running" at 24h and "59 days running" at 30d. The
  // window is the trailing history BEFORE today — up to and including
  // `addDays(date, -1)`, never `date` itself, since today's own row for the
  // signal currently being computed does not exist yet at read time. Same
  // schema-tolerance .catch as every other table here: an estate that hasn't
  // run a single night since item 14 shipped has no daily_signals rows yet,
  // and every signal should read recurrence 0 rather than the page 500ing.
  const dailySignalsQuery = env.DB.prepare(
    `SELECT date,host,kind FROM daily_signals WHERE date BETWEEN ? AND ?`
  ).bind(addDays(date, -RECURRENCE_DAYS), addDays(date, -1)).all().catch(() => ({ results: [] }));
  // AI answer-engine referrals for the estate "AI referrals" tile, over the
  // history window so one read gives the current period, the previous period and
  // the 14-day comparator. Selected by REFERER HOST (the same substrings
  // aiEngineOf matches), not by the stored `kind`: kind is frozen at write time,
  // so filtering on it would drop every row written before a host joined
  // AI_ANSWER_ENGINES, while the host is right there in the row. The LIKEs only
  // narrow the read; aiEngineOf re-checks every row in JS.
  const aiRefsQuery = env.DB.prepare(
    `SELECT date,host,referrer,SUM(visits) AS visits FROM daily_referrers
     WHERE date BETWEEN ? AND ? AND (${AI_ANSWER_ENGINES.map(() => "LOWER(referrer) LIKE ?").join(" OR ")})
     GROUP BY date,host,referrer`
  ).bind(historyStart, date, ...AI_ANSWER_ENGINES.map(([match]) => `%${match}%`)).all().catch(() => ({ results: [] }));
  // Zone cache/method breakdown and R2 bucket analytics (src/r2.js). All
  // latest-day except the R2 summary, which spans the history window so the
  // panel can show storage growth and a daily-operations trend without a second
  // read. Same schema-tolerance .catch as every table above: they arrive with
  // ensureSchema on the next run.
  const zoneDimsPromise = env.DB.prepare(
    `SELECT host,dim,value,requests,bytes FROM daily_zone_dims WHERE date=? ORDER BY requests DESC`
  ).bind(date).all().catch(() => ({ results: [] }));
  const r2SummaryPromise = env.DB.prepare(
    `SELECT * FROM daily_r2_summary WHERE date BETWEEN ? AND ? ORDER BY date ASC`
  ).bind(historyStart, date).all().catch(() => ({ results: [] }));
  const r2OpsPromise = env.DB.prepare(
    `SELECT host,action_type,action_status,requests,response_bytes,object_bytes FROM daily_r2_ops WHERE date=? ORDER BY requests DESC`
  ).bind(date).all().catch(() => ({ results: [] }));
  const r2ObjectsPromise = env.DB.prepare(
    `SELECT host,kind,object,requests,response_bytes FROM daily_r2_objects WHERE date=? ORDER BY requests DESC, response_bytes DESC`
  ).bind(date).all().catch(() => ({ results: [] }));
  const r2DimsPromise = env.DB.prepare(
    `SELECT host,dim,value,requests,response_bytes FROM daily_r2_dims WHERE date=? ORDER BY requests DESC`
  ).bind(date).all().catch(() => ({ results: [] }));
  const [tr, previousTr, refs, kws, pages, queryPagesRows, searchSummaries, bingSummaries, bingKeywords, cfPages, zoneCountries, zoneStatuses, zoneBots, forumActivity, dailySignals, hist, histRefs, run, aiRefs] = await Promise.all([
    env.DB.prepare(`SELECT date,host,visits,views,bytes FROM daily_traffic WHERE date BETWEEN ? AND ? ORDER BY date ASC`).bind(start, date).all(),
    env.DB.prepare(`SELECT date,host,visits,views FROM daily_traffic WHERE date BETWEEN ? AND ? ORDER BY date ASC`).bind(previousStart, previousEnd).all(),
    env.DB.prepare(
      `SELECT date,host,referrer,kind,SUM(visits) AS visits FROM daily_referrers
       WHERE date BETWEEN ? AND ? GROUP BY date,host,referrer,kind`
    ).bind(start, date).all(),
    // Latest snapshot only — see the read-width note above. At 500 rows per site
    // the history window would be up to 180,000 rows every page load, and every
    // consumer of this read filters back down to `date` anyway.
    env.DB.prepare(`SELECT date,host,query,clicks,impressions,position,gsc_window FROM daily_keywords WHERE date=? ORDER BY clicks DESC, impressions DESC`).bind(date).all(),
    pagesQuery,
    queryPagesQuery,
    searchSummaryQuery,
    bingSummaryQuery,
    bingKeywordsQuery,
    cfPagesQuery,
    zoneCountriesQuery,
    zoneStatusQuery,
    zoneBotsQuery,
    forumActivityQuery,
    dailySignalsQuery,
    env.DB.prepare(`SELECT date,host,visits,views FROM daily_traffic WHERE date BETWEEN ? AND ? ORDER BY date ASC`).bind(historyStart, date).all(),
    env.DB.prepare(
      `SELECT date,host,kind,SUM(visits) AS visits FROM daily_referrers
       WHERE date BETWEEN ? AND ? GROUP BY date,host,kind`
    ).bind(historyStart, date).all(),
    env.DB.prepare(`SELECT run_at,ok,note FROM runs ORDER BY run_at DESC LIMIT 1`).first(),
    aiRefsQuery,
  ]);
  // The current-browser rule's per-night markers (see daily_rum_filter in
  // ensureSchema) and the browser versions the latest night counted from.
  const rumFilterPromise = env.DB.prepare(
    `SELECT date,host,automated_visits,automated_views FROM daily_rum_filter WHERE date BETWEEN ? AND ?`
  ).bind(historyStart, date).all().catch(() => ({ results: [] }));
  const browsersPromise = env.DB.prepare(
    `SELECT browser,newest,evidence FROM daily_browser_current
     WHERE date=(SELECT MAX(date) FROM daily_browser_current WHERE date<=?) ORDER BY evidence DESC`
  ).bind(date).all().catch(() => ({ results: [] }));
  const countedSincePromise = env.DB.prepare(`SELECT MIN(date) AS d FROM daily_rum_filter`)
    .first().catch(() => null);
  // Nights Cloudflare answered with a sample, and miscounted nights since re-read.
  const samplingPromise = env.DB.prepare(
    `SELECT date,sample_interval FROM daily_rum_sampling WHERE date BETWEEN ? AND ?`
  ).bind(historyStart, date).all().catch(() => ({ results: [] }));
  const repairsPromise = env.DB.prepare(`SELECT date FROM rum_repairs WHERE date BETWEEN ? AND ?`)
    .bind(historyStart, date).all().catch(() => ({ results: [] }));
  const [zoneDims, r2Summaries, r2Ops, r2Objects, r2Dims, rumFilter, browserRows, countedSinceRow, sampling, repairs] = await Promise.all(
    [zoneDimsPromise, r2SummaryPromise, r2OpsPromise, r2ObjectsPromise, r2DimsPromise,
      rumFilterPromise, browsersPromise, countedSincePromise, samplingPromise, repairsPromise]);
  // RUM rows count only from nights the current-browser rule wrote (a
  // daily_rum_filter marker exists for that date and host). Rows before the
  // rule shipped hold raw totals, crawlers included (165,832 "sessions" on
  // wiki.freecapitalists.org on 2026-10-29), and are dropped here from every
  // RUM read rather than shown or reasoned about. Zone hosts are untouched: the
  // rule does not apply to them (see crawlerAccounting).
  const rumHostSet = new Set(SITES.filter((site) => measurementOf(site) === "rum").map((site) => site.host));
  const automatedByKey = new Map((rumFilter.results ?? []).map((row) => [`${row.date}|${row.host}`, row]));
  // MISCOUNTED_NIGHTS (bots.js) have a marker but hold wrong counts; they are
  // dropped the same way until a repair rewrites them.
  const repaired = new Set((repairs.results ?? []).map((row) => row.date));
  const miscounted = (day) => MISCOUNTED_NIGHTS.has(day) && !repaired.has(day);
  const counted = (row) => !rumHostSet.has(row.host)
    || (automatedByKey.has(`${row.date}|${row.host}`) && !miscounted(row.date));
  for (const rows of [tr, previousTr, refs, hist, histRefs, cfPages, aiRefs]) {
    if (rows?.results) rows.results = rows.results.filter(counted);
  }
  const countedSince = countedSinceRow?.d ?? null;

  // Nights in either period whose counts are estimates. A 1-in-10 sample of a small
  // site is mostly noise (a forum went "up 676%" on 38 observed sessions), so no
  // change is computed across one.
  const sampledNights = [...(sampling.results ?? []),
    ...SAMPLED_BEFORE_TRACKING.filter((day) => day >= historyStart && day <= date && !repaired.has(day))
      .map((day) => ({ date: day, sample_interval: 10 }))]
    .filter((row) => Number(row.sample_interval) > RUM_MAX_SAMPLE_INTERVAL && !miscounted(row.date))
    .map((row) => ({ date: row.date, interval: Number(row.sample_interval) }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const sampledInPeriod = sampledNights.filter((night) => night.date >= start);
  const comparable = !sampledNights.some((night) => night.date >= previousStart);

  const byHost = (rows, h) => (rows.results ?? []).filter((r) => r.host === h);
  // Nights with counted RUM traffic. A zone host's row must not stand in for one:
  // on 2026-12-13 only the zone pull was stored, the week was reported as complete,
  // and six nights were compared with seven. Zone nights count only when no RUM
  // site is on screen.
  const rumOnScreen = selectedSites.some((site) => measurementOf(site) === "rum");
  const nightsIn = (rows) => [...new Set((rows.results ?? [])
    .filter((row) => selectedHosts.has(row.host) && (!rumOnScreen || rumHostSet.has(row.host)))
    .map((row) => row.date))].sort();
  const availableDates = nightsIn(tr);
  const previousAvailableDates = nightsIn(previousTr);
  const sumTraffic = (rows) => rows.reduce((acc, row) => {
    const filtered = automatedByKey.get(`${row.date}|${row.host}`);
    acc.visits += Number(row.visits || 0);
    acc.views += Number(row.views || 0);
    acc.automatedVisits += Number(filtered?.automated_visits || 0);
    acc.automatedViews += Number(filtered?.automated_views || 0);
    acc.days += 1;
    return acc;
  }, { visits: 0, views: 0, automatedVisits: 0, automatedViews: 0, days: 0 });
  // `unattributed` is a residual, never a channel: it is the gap between sessions
  // the traffic table counted and referrer rows the referrer table stored. It was
  // called "other" and rendered as a fifth segment in the mix bar, which invited
  // exactly the reading it cannot support — the largest "channel" on the page was
  // an accounting hole. It is now named for what it is and rendered outside the
  // bar. `internal` is a real channel: sessions arriving from one of the site's
  // own hostnames (see classifyReferrer). Those used to fall into this residual.
  const emptyMix = () => ({ direct: 0, search: 0, social: 0, referral: 0, internal: 0, unattributed: 0 });
  const summarizeSources = (rows, visits) => {
    const result = emptyMix();
    for (const row of rows) {
      // "ai" (an AI chat/answer-engine referrer, see classifyReferrer) is folded
      // into "referral" here rather than given its own mix key: it's a badge on
      // individual referrer rows, not a headline channel — see the comment above
      // AI_ANSWER_ENGINES in config.js for why.
      const key = row.kind === "ref" || row.kind === "ai" ? "referral" : row.kind;
      if (key in result && key !== "unattributed") result[key] += Number(row.visits || 0);
    }
    const attributed = result.direct + result.search + result.social + result.referral + result.internal;
    result.unattributed = Math.max(0, visits - attributed);
    return result;
  };
  // Re-aggregate date-keyed rows over the period.
  const mergeBy = (rows, keyOf, build) => {
    const merged = new Map();
    for (const row of rows) {
      const key = keyOf(row);
      const rec = merged.get(key) ?? build(row);
      rec.visits += Number(row.visits || 0);
      if ("views" in rec) rec.views += Number(row.views || 0);
      merged.set(key, rec);
    }
    return [...merged.values()].sort((a, b) => b.visits - a.visits);
  };
  // Query rows as searches rather than page appearances, once, before anything reads
  // them. Only page-filtered hosts and snapshots before SEARCH_TOTALS_SINCE hold
  // page-counted rows. Feeds the cards, both opportunity classes and the CTR and position tiles.
  const queryPagesByHost = new Map(selectedSites.map((s) =>
    [s.host, groupQueryPages(byHost(queryPagesRows, s.host).filter((r) => r.date === date))]));
  const keywordRows = selectedSites.flatMap((s) =>
    s.gscPageFilter || date < SEARCH_TOTALS_SINCE
      ? countSearches(byHost(kws, s.host).filter((r) => r.date === date), queryPagesByHost.get(s.host))
      : byHost(kws, s.host).filter((r) => r.date === date));
  let sites = selectedSites.map((s) => {
    const t = sumTraffic(byHost(tr, s.host));
    const previous = sumTraffic(byHost(previousTr, s.host));
    // Latest-snapshot views. The keyword and page reads are already narrowed to
    // `date` in SQL (see the read-width note); the filter stays as a cheap
    // belt-and-braces so a future widening of either read cannot silently turn
    // these panels into a sum over the window.
    const kwRows = keywordRows.filter((r) => r.host === s.host);
    const pageRows = byHost(pages, s.host).filter((r) => r.date === date);
    // Both opportunity classes, each ranked by its own metric, over every stored
    // keyword row rather than the twelve the card shows. The renderer re-derives
    // each visible row's class from the same classifier, so a badge and this
    // count can differ in coverage but never in verdict.
    // The query-to-page join (spec item 17). The classifier's verdict is made
    // from the query row alone; the page is attached beside it afterwards, so
    // the badge and the "Pages to fix" list cannot disagree about a query.
    const queryPages = queryPagesByHost.get(s.host);
    const opportunities = attachPages(rankOpportunities(kwRows, s), queryPages);
    const pageOpportunities = rankPageOpportunities(opportunities);
    const cannibalized = findCannibalized(queryPages, s);
    const cfPageRows = mergeBy(byHost(cfPages, s.host),
      (r) => r.page, (r) => ({ page: r.page, visits: 0, views: 0 }));
    const refRows = mergeBy(byHost(refs, s.host),
      (r) => `${r.referrer}\u0000${r.kind}`, (r) => ({ referrer: r.referrer, kind: r.kind, visits: 0 }));
    const summaryRow = byHost(searchSummaries, s.host).find((r) => r.date === date) ?? null;
    // Bing Search — both reads are already filtered to `date=?` in SQL (see the
    // query comments above), so unlike summaryRow there is no further date
    // filter needed here. Absent entirely for any host with no `bing` property
    // configured or no pull yet, same as searchSummary/keywords for GSC.
    const bingSummaryRow = byHost(bingSummaries, s.host)[0] ?? null;
    const bingKeywordRows = byHost(bingKeywords, s.host);
    // Zone-sourced hosts only: bandwidth sums plainly over the period; country/status rows
    // are the latest-day snapshot, same treatment as keywords/pages above.
    const bytes = byHost(tr, s.host).reduce((sum, row) => sum + Number(row.bytes || 0), 0);
    const zoneCountryRows = byHost(zoneCountries, s.host).slice(0, 10)
      .map((c) => ({ country: c.country, visits: Number(c.visits || 0) }));
    // The card is a latest-day snapshot; the trailing days in this read exist for
    // the error-spike baseline in src/signals.js and are filtered out here.
    const latestZoneStatusRows = byHost(zoneStatuses, s.host).filter((st) => st.date === date);
    const zoneStatusRows = latestZoneStatusRows.slice(0, 8)
      .map((st) => ({ status: st.status, requests: Number(st.requests || 0) }));
    // Zone hosts get a crawler decomposition instead of the browser rule, which
    // needs a user agent the zone log does not carry; without this their crawler
    // volume would be counted as an audience by implication. Two independent lenses, both
    // latest-day so they describe the same window, and deliberately never
    // combined into one figure — see bots.js.
    const zoneRoute = crawlerAccounting({ measurement: measurementOf(s) }) === "zone";
    const zoneBotRows = zoneRoute ? byHost(zoneBots, s.host) : [];
    const latestCfPageRows = zoneRoute ? byHost(cfPages, s.host).filter((r) => r.date === date) : [];
    const currentRate = t.visits ? t.views / t.visits : 0;
    const previousRate = previous.visits ? previous.views / previous.visits : 0;
    return {
      host: s.host,
      // The registrable domain this host rolls up into — the grouping key the
      // cards are laid out by (see the grouping step below). Carried on the row
      // so render.js and /api/json read the same key rather than re-deriving it.
      domain: registrableDomain(s.host),
      visits: t.visits, views: t.views,
      // Sessions the current-browser rule set aside (see bots.js). Reported
      // beside the count, never inside it. Zero for zone hosts.
      automatedVisits: t.automatedVisits, automatedViews: t.automatedViews,
      previousAutomatedVisits: previous.automatedVisits,
      // Nights in the period with counted data. Fewer than the period means it
      // reaches back before the rule shipped, or a night was refused as sampled.
      measuredDays: t.days, previousMeasuredDays: previous.days,
      previousVisits: previous.visits,
      // Like for like only: a period missing a night against a full one is not
      // a change in traffic.
      delta: previous.visits && previous.days === t.days && (comparable || measurementOf(s) === "zone")
        ? (t.visits - previous.visits) / previous.visits : null,
      pagesPerSession: currentRate,
      previousPagesPerSession: previousRate,
      pagesPerSessionDelta: previous.visits ? currentRate - previousRate : null,
      referrers: refRows.slice(0, 8).map((r) => ({ referrer: r.referrer, kind: r.kind, visits: r.visits })),
      sources: summarizeSources(refRows, t.visits),
      keywords: kwRows.slice(0, 12).map((k) => ({ query: k.query, clicks: k.clicks,
        impressions: k.impressions, ctr: k.impressions ? k.clicks / k.impressions : 0, position: k.position,
        ...pageForQuery(k.query, queryPages) })),
      pages: pageRows.slice(0, 8).map((p) => ({ page: p.page, clicks: p.clicks,
        impressions: p.impressions, ctr: p.ctr ?? (p.impressions ? p.clicks / p.impressions : 0), position: p.position })),
      cfPages: cfPageRows.slice(0, 8).map((p) => ({ page: p.page, visits: Number(p.visits || 0), views: Number(p.views || 0) })),
      searchSummary: summaryRow ? { clicks: Number(summaryRow.clicks || 0), impressions: Number(summaryRow.impressions || 0),
        ctr: Number(summaryRow.ctr || 0), position: Number(summaryRow.position || 0) } : null,
      // Bing Search (Bing Webmaster Tools) — a separate engine's numbers, never
      // folded into searchSummary/gscClicks above. No `position` on the summary:
      // GetRankAndTrafficStats doesn't report one (see src/bing.js); only the
      // per-query rows carry Bing's two position fields, shown as reported
      // rather than averaged into a single number for this small a sample.
      bingSummary: bingSummaryRow ? { clicks: Number(bingSummaryRow.clicks || 0),
        impressions: Number(bingSummaryRow.impressions || 0), ctr: Number(bingSummaryRow.ctr || 0) } : null,
      bingKeywords: bingKeywordRows.slice(0, 12).map((k) => ({ query: k.query,
        clicks: Number(k.clicks || 0), impressions: Number(k.impressions || 0),
        avgClickPosition: Number(k.avg_click_position || 0), avgImpressionPosition: Number(k.avg_impression_position || 0) })),
      bingWindow: bingSummaryRow?.bing_window || bingKeywordRows[0]?.bing_window || null,
      bytes, zoneCountries: zoneCountryRows, zoneStatuses: zoneStatusRows,
      zoneSourced: measurementOf(s) === "zone",
      measurement: measurementOf(s),
      zoneBots: zoneRoute ? summarizeVerifiedBots(zoneBotRows) : null,
      zoneNonContent: zoneRoute
        ? summarizeNonContent(latestCfPageRows, latestZoneStatusRows) : null,
      // Edge cache outcome and HTTP method, zone hosts only, latest day.
      zoneCache: zoneRoute ? summarizeCache(byHost(zoneDims, s.host).filter((d) => d.dim === "cache")
        .map((d) => ({ value: d.value, requests: Number(d.requests || 0), bytes: Number(d.bytes || 0) }))) : null,
      zoneMethods: zoneRoute ? byHost(zoneDims, s.host).filter((d) => d.dim === "method")
        .map((d) => ({ value: d.value, requests: Number(d.requests || 0), bytes: Number(d.bytes || 0) })) : [],
      r2: s.r2Bucket ? shapeR2(s, date, byHost(r2Summaries, s.host), byHost(r2Ops, s.host),
        byHost(r2Objects, s.host), byHost(r2Dims, s.host)) : null,
      opportunities,
      opportunityCount: opportunities.snippet.length + opportunities.rank.length,
      // Per-page view of the same two classes, and queries split across pages.
      // Both are sums over stored (query, page) pairs, which omit anonymized
      // queries — a different population from `pages` above, and render.js
      // labels them so. Never print one against the other.
      pageOpportunities,
      cannibalized,
      // Carried onto the shaped row so render.js can re-run the same classifier
      // over the visible keywords with the same deny list. Strings, not RegExp
      // objects, so /api/json does not serialize them to `{}`.
      queryDenyPatterns: s.queryDenyPatterns ?? [],
      gscWindow: summaryRow?.gsc_window || kwRows[0]?.gsc_window || pageRows[0]?.gsc_window || null,
      spark: byHost(hist, s.host).slice(-14).map((r) => ({ date: r.date, visits: Number(r.visits || 0) })),
    };
  });

  // Sorting applies inside a measurement class, never across one: ranking 19,506
  // HTTP requests against 291 RUM sessions puts the two quantities in the same
  // order as though they were the same thing.
  const bySort = sort === "name" ? (a, b) => a.host.localeCompare(b.host)
    : sort === "change" ? (a, b) => (b.delta ?? -Infinity) - (a.delta ?? -Infinity)
      : (a, b) => b.visits - a.visits;
  const rumSites = groupByDomain(sites.filter((s) => s.measurement === "rum"), bySort, sort);
  const zoneSites = groupByDomain(sites.filter((s) => s.measurement === "zone"), bySort, sort);
  sites = [...rumSites, ...zoneSites];

  // Every session-shaped aggregate below reduces over RUM sites only. Zone hosts
  // report HTTP requests, and Cloudflare's zone-log "visits" heuristic counts
  // crawler fetches of /robots.txt as arrivals; summing them into the headline
  // made "pages / session" the ratio of two unrelated quantities (10.4 rather
  // than the true 1.46 on 2026-08-13). Zone volume is reported in totals.zone,
  // never merged.
  const sourceMix = rumSites.reduce((acc, site) => {
    for (const key of Object.keys(acc)) acc[key] += site.sources[key];
    return acc;
  }, emptyMix());
  const rumHosts = new Set(rumSites.map((site) => site.host));
  // `internal` is frozen into daily_referrers at write time by classifyReferrer,
  // so no row stored before 2026-08-13 can ever carry it. A zero here therefore
  // means one of two completely different things — "measured, and nobody arrived
  // from an alias host" or "this channel did not exist when these rows were
  // written" — and rendering a confident 0% for the second would be a claim the
  // data cannot support. The flag says which, and the panel omits the channel
  // entirely when it was never recorded. It matters most in the 7- and 30-day
  // views, where the window still reaches back over rows written before the
  // change.
  // Scoped to the sites on screen: the referrer read carries every host (the host
  // filter is applied in JS, not in SQL), and a domain-filtered view must not
  // borrow another site's evidence that the channel exists.
  const internalMeasured = (refs.results ?? [])
    .some((row) => row.kind === "internal" && rumHosts.has(row.host));
  const searchSites = sites.filter((site) => site.searchSummary);

  // ---- 14-day comparators (spec item 8) -----------------------------------
  // Every one of these comes out of history loadDashboard has already read. No
  // metric on this page should be a bare number the reader cannot judge.
  const dailyRum = new Map();
  for (const row of hist.results ?? []) {
    if (!rumHosts.has(row.host)) continue;
    const rec = dailyRum.get(row.date) ?? { date: row.date, visits: 0, views: 0, search: 0 };
    rec.visits += Number(row.visits || 0);
    rec.views += Number(row.views || 0);
    dailyRum.set(row.date, rec);
  }
  for (const row of histRefs.results ?? []) {
    if (row.kind !== "search" || !rumHosts.has(row.host)) continue;
    const rec = dailyRum.get(row.date);
    if (rec) rec.search += Number(row.visits || 0);
  }
  const trafficTrend = [...dailyRum.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-COMPARATOR_DAYS);
  // Median, not mean, for the per-day traffic comparators: "normal" has to survive
  // one freak night. One crawler night (4,244 sessions) pulled the 14-day mean to 753
  // when a typical night was about 490.
  const medianBy = (rows, pick) => {
    const sorted = rows.map(pick).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return !sorted.length ? 0 : sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  const meanOf = (rows, pick) => (rows.length
    ? rows.reduce((sum, row) => sum + pick(row), 0) / rows.length : 0);

  // AI answer-engine referrals (the "AI referrals" tile). RUM hosts only, like
  // every other session figure. A FLOOR, not a
  // channel measurement: most AI surfaces send no Referer and AI Overviews /
  // Copilot-in-Bing arrive as google./bing. search (see AI_ANSWER_ENGINES), which
  // is why this stays a tile beside the mix bar and is never added to sourceMix.
  const aiByDate = new Map();
  const aiEngines = new Map();
  const aiHosts = new Map();
  let aiVisits = 0;
  let aiPreviousVisits = 0;
  for (const row of aiRefs?.results ?? []) {
    const engine = aiEngineOf(row.referrer);
    if (!engine || !rumHosts.has(row.host)) continue;
    const visits = Number(row.visits || 0);
    aiByDate.set(row.date, (aiByDate.get(row.date) ?? 0) + visits);
    if (row.date >= start && row.date <= date) {
      aiVisits += visits;
      aiEngines.set(engine, (aiEngines.get(engine) ?? 0) + visits);
      aiHosts.set(row.host, (aiHosts.get(row.host) ?? 0) + visits);
    } else if (row.date >= previousStart && row.date <= previousEnd) {
      aiPreviousVisits += visits;
    }
  }
  const byVisits = (map, key) => [...map].map(([name, visits]) => ({ [key]: name, visits }))
    .sort((a, b) => b.visits - a.visits || String(a[key]).localeCompare(String(b[key])));

  // Bing's side of the combined search tile: median AvgImpressionPosition over
  // the latest stored Bing query rows, same impression floor as Google's median.
  // Its own population (Bing's top queries per property, updated weekly), so it
  // is reported beside Google's median, never merged into one. Positions <= 0
  // are Bing's "not reported" sentinel and are skipped, never averaged in.
  const bingPositions = (bingKeywords.results ?? [])
    .filter((row) => selectedHosts.has(row.host)
      && Number(row.impressions || 0) >= POSITION_MIN_IMPRESSIONS
      && Number(row.avg_impression_position || 0) > 0)
    .map((row) => Number(row.avg_impression_position)).sort((a, b) => a - b);
  const medianOf = (sorted) => (sorted.length
    ? (sorted.length % 2
      ? sorted[(sorted.length - 1) / 2]
      : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2)
    : 0);
  const bingSelected = (bingSummaries.results ?? []).filter((row) => selectedHosts.has(row.host));

  // GSC rows are a ROLLING WINDOW keyed by snapshot date (see the read above), so
  // only trailing averages are taken from them and never a day-over-day delta.
  const gscByDate = new Map();
  for (const row of searchSummaries.results ?? []) {
    if (!selectedHosts.has(row.host)) continue;
    const rec = gscByDate.get(row.date)
      ?? { date: row.date, clicks: 0, impressions: 0, gscWindow: null };
    rec.clicks += Number(row.clicks || 0);
    rec.impressions += Number(row.impressions || 0);
    rec.gscWindow = rec.gscWindow || row.gsc_window || null;
    gscByDate.set(row.date, rec);
  }
  // Snapshots either side of SEARCH_TOTALS_SINCE count different things, so the
  // mean is taken only over those counted the same way as the latest one.
  const gscTrend = [...gscByDate.values()]
    .filter((row) => (row.date >= SEARCH_TOTALS_SINCE) === (date >= SEARCH_TOTALS_SINCE))
    .sort((a, b) => a.date.localeCompare(b.date)).slice(-COMPARATOR_DAYS);
  const gscTrendClicks = gscTrend.reduce((sum, row) => sum + row.clicks, 0);
  const gscTrendImpressions = gscTrend.reduce((sum, row) => sum + row.impressions, 0);

  // Median position, not mean. A mean across a branded position-1 query and a
  // position-90 stray is not a number any decision rests on; it moves when the
  // junk moves and stays put when the work lands.
  const latestKeywordRows = keywordRows
    .filter((row) => Number(row.position || 0) > 0);
  const positionRows = latestKeywordRows
    .filter((row) => Number(row.impressions || 0) >= POSITION_MIN_IMPRESSIONS);
  const positions = positionRows.map((row) => Number(row.position)).sort((a, b) => a - b);
  const median = positions.length
    ? (positions.length % 2
      ? positions[(positions.length - 1) / 2]
      : (positions[positions.length / 2 - 1] + positions[positions.length / 2]) / 2)
    : 0;
  // What the stored query mix would earn at its own positions, impression
  // weighted. An approximation over an approximation (see expectedCtr's source
  // note) and over the top rows GSC returns rather than every query, so it is
  // rendered with a "~" and one decimal and never as a target.
  //
  // TRAP — BOTH SIDES OF A COMPARATOR MUST COME FROM THE SAME ROWS. `expectedCtr`
  // needs a per-query position, and the only per-query rows stored are the top
  // KEYWORD_ROW_LIMIT queries GSC returns per site: a better positioned sample
  // than the corpus, and one Search Console truncates by anonymization on top of
  // our own cap. `totals.gscCtr` is the
  // whole corpus out of `daily_search_summary`, deep tail included. The tile
  // originally printed the corpus actual (0.4% over 58,832 impressions) beside
  // this top-query expectation (~5.9%) and read as a 15x shortfall; the corpus
  // mean position of 10.1 expects roughly 2.5%, so the real gap was nearer 6x.
  // So the comparator is computed on BOTH sides over `latestKeywordRows` —
  // `gscSampleCtr` and `gscExpectedCtr` share the `mixImpressions` denominator —
  // and the renderer states which population each figure describes. This is the
  // second population mismatch on this page (item 4's error baseline counted
  // unmeasured days as zero-error days); see AGENTS.md.
  const mixImpressions = latestKeywordRows.reduce((sum, row) => sum + Number(row.impressions || 0), 0);
  const mixClicks = latestKeywordRows.reduce((sum, row) => sum + Number(row.clicks || 0), 0);
  const expectedMixCtr = mixImpressions
    ? latestKeywordRows.reduce((sum, row) =>
      sum + Number(row.impressions || 0) * expectedCtr(Number(row.position)), 0) / mixImpressions
    : 0;
  const sampleCtr = mixImpressions ? mixClicks / mixImpressions : 0;
  // Like for like only, the same rule as each card, and checked per card: with one
  // site's nights missing from one side, the sum compares different estates.
  const likeForLike = comparable && rumSites.every((s) => s.measuredDays === s.previousMeasuredDays);
  const totals = {
    sampledNights: sampledInPeriod,
    visits: rumSites.reduce((a, s) => a + s.visits, 0),
    views: rumSites.reduce((a, s) => a + s.views, 0),
    search: sourceMix.search,
    sourceMix,
    // Reported separately, in its own units, so it can be read but never averaged
    // against a session count.
    zone: {
      visits: zoneSites.reduce((a, s) => a + s.visits, 0),
      requests: zoneSites.reduce((a, s) => a + s.views, 0),
      bytes: zoneSites.reduce((a, s) => a + s.bytes, 0),
      sites: zoneSites.length,
      hosts: zoneSites.map((s) => s.host),
    },
    domains: sites.length,
    rumDomains: rumSites.length,
    // Named separately so the "Domains shown" tile can state the split. It read
    // "12 / 12 with traffic" beside a sessions tile saying "11 RUM sites", which
    // is two tiles contradicting each other about how many sites there are.
    zoneDomains: zoneSites.length,
    active: sites.filter((s) => s.visits > 0).length,
    previousVisits: rumSites.reduce((a, s) => a + s.previousVisits, 0),
    // Automated traffic is reported, never hidden — it just does not get to sit
    // in the same number as the counted audience.
    automatedVisits: rumSites.reduce((a, s) => a + s.automatedVisits, 0),
    automatedViews: rumSites.reduce((a, s) => a + s.automatedViews, 0),
    previousAutomatedVisits: rumSites.reduce((a, s) => a + s.previousAutomatedVisits, 0),
    // The browser versions the latest night counted from, and the first night
    // the rule wrote; RUM history before it is not shown.
    browsers: (browserRows.results ?? []).map((row) => ({ browser: row.browser,
      newest: Number(row.newest), evidence: Number(row.evidence || 0) })),
    countedSince,
    daysAvailable: availableDates.length,
    previousDaysAvailable: previousAvailableDates.length,
    gscClicks: searchSites.reduce((sum, site) => sum + site.searchSummary.clicks, 0),
    gscImpressions: searchSites.reduce((sum, site) => sum + site.searchSummary.impressions, 0),
    searchDataDomains: searchSites.length,
    opportunities: sites.reduce((sum, site) => sum + site.opportunityCount, 0),
    snippetOpportunities: sites.reduce((sum, site) => sum + site.opportunities.snippet.length, 0),
    rankOpportunities: sites.reduce((sum, site) => sum + site.opportunities.rank.length, 0),
    internalMeasured,
    // Median across queries with enough impressions to have a position worth
    // reading, plus how many of them are on page one. Both replace the
    // impression-weighted mean the tile used to print.
    gscMedianPosition: median,
    gscPositionQueries: positionRows.length,
    gscTop10Queries: positionRows.filter((row) => Number(row.position) <= 10).length,
    // The CTR comparator's two sides, and the coverage that lets the reader weigh
    // them. All four are the stored top-query rows and nothing else — never mix
    // one of these with gscClicks/gscImpressions, which are the whole corpus.
    gscExpectedCtr: expectedMixCtr,
    gscSampleCtr: sampleCtr,
    gscSampleClicks: mixClicks,
    gscSampleImpressions: mixImpressions,
    gscSampleQueries: latestKeywordRows.length,
    // Bing Webmaster Tools, estate level. Clicks/impressions are Bing's whole
    // site-level summary (the same corpus shape as daily_search_summary), so
    // they add to Google's for the combined CTR headline; position is a separate
    // median over Bing's own stored query rows.
    bingClicks: bingSelected.reduce((sum, row) => sum + Number(row.clicks || 0), 0),
    bingImpressions: bingSelected.reduce((sum, row) => sum + Number(row.impressions || 0), 0),
    bingMedianPosition: medianOf(bingPositions),
    bingPositionQueries: bingPositions.length,
    bingTop10Queries: bingPositions.filter((position) => position <= 10).length,
    ai: {
      visits: aiVisits,
      previousVisits: aiPreviousVisits,
      delta: aiPreviousVisits && likeForLike ? (aiVisits - aiPreviousVisits) / aiPreviousVisits : null,
      engines: byVisits(aiEngines, "engine"),
      hosts: byVisits(aiHosts, "host"),
    },
    trend: {
      window: COMPARATOR_DAYS,
      days: trafficTrend.length,
      visitsPerDay: medianBy(trafficTrend, (row) => row.visits),
      viewsPerDay: medianBy(trafficTrend, (row) => row.views),
      searchPerDay: medianBy(trafficTrend, (row) => row.search),
      // Same days as visitsPerDay; a day with no AI row is a real zero.
      aiPerDay: medianBy(trafficTrend, (row) => aiByDate.get(row.date) ?? 0),
      // Snapshots, not days: consecutive GSC rows overlap by two days out of
      // three, so this is "the average of the last N overlapping windows" and the
      // renderer is required to label it as one.
      gscSnapshots: gscTrend.length,
      gscClicksPerSnapshot: meanOf(gscTrend, (row) => row.clicks),
      gscImpressionsPerSnapshot: meanOf(gscTrend, (row) => row.impressions),
      gscCtr: gscTrendImpressions ? gscTrendClicks / gscTrendImpressions : 0,
      // Human-readable ends of the trend, taken from gsc_window (what GSC
      // measured) rather than from the row's date (when we asked).
      gscWindowFirst: gscTrend[0]?.gscWindow ?? null,
      gscWindowLast: gscTrend[gscTrend.length - 1]?.gscWindow ?? null,
      gscSeries: gscTrend.map((row) => ({ date: row.date, gscWindow: row.gscWindow,
        clicks: row.clicks, impressions: row.impressions })),
    },
  };
  totals.delta = totals.previousVisits && likeForLike
    ? (totals.visits - totals.previousVisits) / totals.previousVisits : null;
  // RUM pageviews over RUM sessions. Meaningful only because both sides now come
  // from the same instrument.
  totals.pagesPerSession = totals.visits ? totals.views / totals.visits : 0;
  totals.searchShare = totals.visits ? totals.search / totals.visits : 0;
  totals.automatedShare = totals.visits + totals.automatedVisits
    ? totals.automatedVisits / (totals.visits + totals.automatedVisits) : 0;
  totals.gscCtr = totals.gscImpressions ? totals.gscClicks / totals.gscImpressions : 0;
  // How much of the corpus the CTR comparator's sample actually covers. Reported
  // on the tile so a comparator drawn from 5% of impressions can be discounted
  // rather than read as a verdict on the headline.
  totals.gscSampleShare = totals.gscImpressions
    ? totals.gscSampleImpressions / totals.gscImpressions : 0;
  // Kept for /api/json continuity. The tile prints gscMedianPosition instead:
  // this mean is dragged around by whichever position-90 stray happens to be in
  // the stored rows, which is why it was never a number to act on.
  totals.gscPosition = totals.gscImpressions ? searchSites.reduce((sum, site) =>
    sum + site.searchSummary.position * site.searchSummary.impressions, 0) / totals.gscImpressions : 0;

  // Ranked signals replace the old NOTABLE list, which reported bare deltas with
  // no diagnosis, no priority, and no idea what it was measuring — its top chip
  // on 2026-08-13 was a pages/session change for a zone-sourced host, a quantity
  // that does not exist. The engine is a pure function of rows already read here
  // (the classifier window reaches back 30 days), so runDaily can reuse it for the
  // ntfy push without a second copy of the rules.
  // Pipeline-health inputs for the estate-wide stale-pipeline signals (item
  // 12) — all rows already read above, no new query. `bingSummaries` is
  // already filtered to `date=?` in SQL (see the query comment), so any row
  // in it is a row for today; `forumActivity` spans the history window, so it
  // needs its own date filter here.
  const bingConfigured = SITES.some((s) => bingUrlsOf(s).length > 0);
  const bingHasRowsToday = (bingSummaries.results ?? []).length > 0;
  const forumsConfigured = FORUMS.length > 0;
  const forumHasRowsToday = (forumActivity.results ?? []).some((r) => r.date === date);

  // ai-referral-rise inputs (spec item 16): per-host AI-answer-engine referral
  // sums for the current period and its trailing baseline, both from rows
  // already read for other purposes — no new query. `refs` is already scoped
  // to the current display period (start..date); `histRefs` is the history
  // window grouped by kind, filtered here to "ai". Both
  // sides are RUM daily_referrers rows with the same kind filter, so the
  // "both sides of a comparator from the same population" rule holds by
  // construction.
  const aiCurrentByHost = new Map();
  for (const row of refs.results ?? []) {
    if (row.kind !== "ai") continue;
    aiCurrentByHost.set(row.host, (aiCurrentByHost.get(row.host) ?? 0) + Number(row.visits || 0));
  }
  const aiBaselineDaily = new Map(); // host -> Map<date, sum>
  for (const row of histRefs.results ?? []) {
    if (row.kind !== "ai" || row.date >= start) continue;
    const perDate = aiBaselineDaily.get(row.host) ?? new Map();
    perDate.set(row.date, (perDate.get(row.date) ?? 0) + Number(row.visits || 0));
    aiBaselineDaily.set(row.host, perDate);
  }
  // The mean divides by every day in the baseline window, not just the days
  // that happen to have an "ai" row — a day with none is a real zero, and
  // excluding it would inflate the baseline and make a real rise harder to see.
  // Counted nights only: a night before the browser rule has no rows at all,
  // and treating it as a zero would deflate the baseline instead.
  const aiBaselineDates = [];
  const aiBaselineFrom = [historyStart, countedSince ?? date].sort()[1];
  for (let d = aiBaselineFrom; d < start; d = addDays(d, 1)) aiBaselineDates.push(d);
  const aiBaselineByHost = new Map();
  for (const [host, perDate] of aiBaselineDaily) {
    const sum = aiBaselineDates.reduce((total, d) => total + (perDate.get(d) ?? 0), 0);
    aiBaselineByHost.set(host, aiBaselineDates.length ? sum / aiBaselineDates.length : 0);
  }

  const signals = computeSignals({
    sites, date, periodDays,
    zoneStatusRows: zoneStatuses.results ?? [],
    trafficRows: hist.results ?? [],
    run, bingConfigured, bingHasRowsToday, forumsConfigured, forumHasRowsToday,
    aiCurrentByHost, aiBaselineByHost,
  });

  // Real recurrence (spec item 15), decorated onto computeSignals' output
  // rather than computed inside it — computeSignals stays a pure function of
  // today's rows, and this is a read over yesterday-and-before from what item
  // 14 persists. Every rule starts at recurrence 0 the day it's introduced or its
  // `kind` string changes — there is nothing to backfill from, and inventing
  // a count would be exactly the kind of guess this signal engine rejects
  // everywhere else.
  {
    const recurrenceDates = new Map(); // "kind|host" -> Set<date>
    for (const row of dailySignals.results ?? []) {
      const key = `${row.kind}|${row.host ?? ""}`;
      const set = recurrenceDates.get(key) ?? new Set();
      set.add(row.date);
      recurrenceDates.set(key, set);
    }
    const consecutiveBefore = (dateSet) => {
      let count = 0;
      let cursor = addDays(date, -1);
      while (dateSet.has(cursor)) {
        count += 1;
        cursor = addDays(cursor, -1);
      }
      return count;
    };
    for (const signal of signals) {
      const key = `${signal.kind}|${signal.host ?? ""}`;
      const dateSet = recurrenceDates.get(key);
      signal.recurrence = dateSet ? consecutiveBefore(dateSet) : 0;
      signal.recurrenceCapped = signal.recurrence >= RECURRENCE_DAYS;
      // A repeating, unactioned fault is more urgent, not less — never past
      // severity 1, and per item 11's already-agreed rule. Standing search backlog
      // is exempt: see BACKLOG_KINDS.
      if (signal.recurrence >= 3 && !BACKLOG_KINDS.has(signal.kind) && signal.severity > 1) signal.severity -= 1;
    }
    // Escalation can change the ranking computeSignals already sorted by
    // severity; Array#sort is stable, so re-sorting on severity alone
    // preserves computeSignals' own weight-then-host ordering within a band.
    signals.sort(signalOrder);
  }

  // Forum activity: independent of the RUM/zone measurement split above, so it
  // gets its own small shaping step rather than joining `sites`. Each row is a
  // rolling-window snapshot (see discourse.js), not a daily delta, so — same
  // rule as the GSC trend — only a trailing mean is computed from history, never
  // a day-over-day change.
  const forums = FORUMS.map(({ name, host }) => {
    const rows = (forumActivity.results ?? []).filter((r) => r.host === host);
    const latestRow = rows.find((r) => r.date === date) ?? null;
    const trailing = rows.slice(-COMPARATOR_DAYS);
    const meanActiveToday = trailing.length
      ? trailing.reduce((sum, r) => sum + Number(r.active_today || 0), 0) / trailing.length : 0;
    return {
      host, name,
      usersCount: Number(latestRow?.users_count || 0),
      activeToday: Number(latestRow?.active_today || 0),
      active7d: Number(latestRow?.active_7d || 0),
      active30d: Number(latestRow?.active_30d || 0),
      newToday: Number(latestRow?.new_today || 0),
      new7d: Number(latestRow?.new_7d || 0),
      new30d: Number(latestRow?.new_30d || 0),
      postsToday: Number(latestRow?.posts_today || 0),
      postsCount: Number(latestRow?.posts_count || 0),
      topicsCount: Number(latestRow?.topics_count || 0),
      meanActiveToday,
      spark: rows.slice(-14).map((r) => ({ date: r.date, visits: Number(r.active_today || 0) })),
      hasData: rows.length > 0,
    };
  });

  return { date, start, coverageStart: availableDates[0] || date, previousStart, previousEnd, generatedAt: new Date().toISOString(),
    dataUpdatedAt: run?.run_at || `${date}T00:00:00Z`, run, periodDays, domain, sort,
    allDomains: SITES.map((site) => site.host), signals, totals, sites, forums };
}

// Internal, WAF-gated dashboard: tell compliant crawlers and AI agents to stay
// out. The WAF already blocks bot user-agents; this is the explicit signal.
const ROBOTS = `# stats.davidveksler.com - internal, WAF-gated analytics dashboard.
# Not a public content surface: no indexing, no AI input, no model training.
User-agent: *
Content-Signal: search=no, ai-input=no, ai-train=no
Disallow: /
`;

export default {
  // A single cron now (see wrangler.jsonc) — the second one that used to fire
  // runBingDaily was removed 2026-09-11: Bing throttles every call routed
  // through Cloudflare Workers' shared egress IPs (see the note on
  // runBingDaily), so scheduling it here could only ever produce a nightly
  // failure. scripts/bing-pull.mjs, on its own GitHub Actions schedule, is the
  // replacement — it fetches from outside Cloudflare and POSTs the results to
  // /ingest-bing.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(event.cron === RETRY_CRON ? runRetryCron(env)
      : event.cron === REPAIR_CRON ? repairSampledNights(env) : runDailyGuarded(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    // Answers "did last night's pull succeed", not just "is the Worker
    // running" (spec item 13) — the question anyone pointing an uptime check
    // at this URL actually wants answered, and the place item 12's
    // stale-pipeline signal points its href at. A single indexed row read,
    // not loadDashboard, which does far more work than a health check needs.
    if (url.pathname === "/health") {
      const row = await env.DB.prepare(`SELECT run_at, ok FROM runs ORDER BY run_at DESC LIMIT 1`).first();
      const lastRunAt = row?.run_at ?? null;
      const ageHours = lastRunAt ? (Date.now() - new Date(lastRunAt).getTime()) / 3600000 : null;
      const stale = !row || !row.ok || ageHours === null || ageHours > STALE_PIPELINE_DAYS * 24;
      if (stale) {
        const note = !row ? "no runs recorded"
          : !row.ok ? "last run reported a failure"
          : `last run is more than ${STALE_PIPELINE_DAYS} days old`;
        return Response.json({ ok: false, lastRunAt, ageHours, note }, { status: 503 });
      }
      return Response.json({ ok: true, lastRunAt, ageHours });
    }

    if (url.pathname === "/robots.txt") {
      return new Response(ROBOTS, {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=86400" },
      });
    }

    // Manual re-pull: /run?key=<REFRESH_KEY>  (requires the REFRESH_KEY secret)
    if (url.pathname === "/run") {
      if (!env.REFRESH_KEY || url.searchParams.get("key") !== env.REFRESH_KEY) {
        return new Response("forbidden", { status: 403 });
      }
      const result = await runDaily(env);
      return Response.json(result);
    }

    // Rebuild one past night's RUM rows: /backfill-rum?key=<REFRESH_KEY>&date=YYYY-MM-DD.
    // One night per call (two subrequests each); scripts/backfill-rum.mjs walks a range.
    if (url.pathname === "/backfill-rum") {
      if (!env.REFRESH_KEY || url.searchParams.get("key") !== env.REFRESH_KEY) {
        return new Response("forbidden", { status: 403 });
      }
      const date = url.searchParams.get("date") ?? "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return new Response("date=YYYY-MM-DD required", { status: 400 });
      return Response.json(await backfillRum(env, date));
    }

    // Manual Bing re-pull: /run-bing?key=<REFRESH_KEY> — a separate endpoint,
    // not a flag on /run, so testing it is a separate Worker invocation with
    // its own subrequest budget, the same isolation the BING_CRON split gives
    // the scheduled path. Calling it from inside the /run handler above would
    // undo that isolation even though the code looks decoupled.
    if (url.pathname === "/run-bing") {
      if (!env.REFRESH_KEY || url.searchParams.get("key") !== env.REFRESH_KEY) {
        return new Response("forbidden", { status: 403 });
      }
      const result = await runBingDaily(env);
      return Response.json(result);
    }

    // Primary Bing write path (see the 2026-09-11 note on runBingDaily above):
    // POST /ingest-bing?key=<REFRESH_KEY> with { date, results } from
    // scripts/bing-pull.mjs, run on a schedule outside Cloudflare (GitHub
    // Actions) because Bing throttles every call routed through Cloudflare
    // Workers' shared egress IPs regardless of key or pacing. This endpoint
    // does no fetching of its own — see ingestBingDaily.
    if (url.pathname === "/ingest-bing") {
      if (!env.REFRESH_KEY || url.searchParams.get("key") !== env.REFRESH_KEY) {
        return new Response("forbidden", { status: 403 });
      }
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
      let body;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "invalid JSON body" }, { status: 400 });
      }
      const date = /^\d{4}-\d{2}-\d{2}$/.test(body?.date) ? body.date : utcDate(new Date());
      const result = await ingestBingDaily(env, date, body?.results);
      return Response.json(result);
    }

    // Which SITES rows Bing still verifies, reconciled against their `bing`
    // fields. Read-only and writes nothing — AGENTS.md asks for this re-sync
    // periodically (the account's verified list grew from 9 sites to 24 in a
    // single day), and this makes it one request instead of a script with a
    // live key pasted into it. Guarded by the same REFRESH_KEY as /run: the
    // response names every site in the Bing account, which is not public.
    // Wrapped in try/catch (added 2026-09-11): getBingSites throwing used to
    // surface as an uncaught exception -> a bare Cloudflare error 1101 instead
    // of a readable error, which is exactly what a ThrottleIP failure did.
    if (url.pathname === "/bing-sites") {
      if (!env.REFRESH_KEY || url.searchParams.get("key") !== env.REFRESH_KEY) {
        return new Response("forbidden", { status: 403 });
      }
      if (!env.BING_API_KEY) return Response.json({ error: "BING_API_KEY not set" }, { status: 503 });
      try {
        const verified = await getBingSites(env.BING_API_KEY);
        return Response.json({ count: verified.length, verified, diff: diffBingSites(SITES, verified) });
      } catch (e) {
        return Response.json({ error: e.message }, { status: 502 });
      }
    }

    const dashboardOptions = {
      periodDays: url.searchParams.get("period"),
      domain: url.searchParams.get("domain"),
      sort: url.searchParams.get("sort"),
    };

    if (url.pathname === "/api/json") {
      return Response.json(await loadDashboard(env, dashboardOptions));
    }

    // The dashboard lives only at "/". Anything else is a real 404 — no
    // soft-404 fallback that renders the dashboard for every path, which
    // previously made /robots.txt, /llms.txt, and /.well-known/* falsely
    // return 200 and misled agent-readiness scanners.
    if (url.pathname !== "/") {
      return new Response("Not found", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    const data = await loadDashboard(env, dashboardOptions);
    return new Response(renderDashboard(data), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" },
    });
  },
};
