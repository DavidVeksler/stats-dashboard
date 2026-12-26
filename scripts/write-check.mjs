// Exercises runDaily's WRITE path — the half of the Worker the other check
// scripts never touch, because they drive loadDashboard against stored rows.
//
// It exists because raising KEYWORD_ROW_LIMIT to 500 turned a night's writes from
// roughly 300 bound statements into roughly 7,000, which no longer fits one
// `env.DB.batch()` call. The batch is now cut into chunks, and chunking a stream
// whose idempotency is "DELETE the day, then INSERT it again" is exactly the kind
// of change that destroys a day of data silently if the ordering is got wrong. So
// the ordering is asserted, not reasoned about:
//
//   - no chunk exceeds D1_MAX_BATCH_STATEMENTS;
//   - the chunks are a partition of one ordered stream (the flattened statement
//     order is the order they were prepared in);
//   - every DELETE precedes every INSERT for the same (table, host), INCLUDING
//     the cases where a site's 500 keyword rows straddle a chunk boundary;
//   - a run with no GSC key issues no keyword DELETE at all, so it refreshes
//     traffic without wiping keyword history.
//
// Part 3 exercises runBingDaily/`/run-bing` the same way, plus the one thing
// specific to it: that it is genuinely a separate invocation from runDaily's
// (see the subrequest-budget gotcha in AGENTS.md) rather than sharing its
// statement stream, which would have quietly reintroduced the exact ceiling
// the 2026-08-26 GSC fix pulled the Worker back from.
//
// Cloudflare, Google, Bing and D1 are all stubbed. The service-account key is
// generated here rather than fixtured, because gsc.js signs a real JWT with it.
import worker, { D1_MAX_BATCH_STATEMENTS } from "../src/index.js";
import { KEYWORD_ROW_LIMIT, QUERY_PAGE_ROW_LIMIT } from "../src/gsc.js";
import { SITES, FORUMS, CF_ACCOUNTS } from "../src/config.js";
import { RUM_SAMPLING_RETRIES } from "../src/cloudflare.js";
import { bingUrlsOf } from "../src/bing.js";

const BING_SITES = SITES.filter((s) => bingUrlsOf(s).length);
// A site can carry more than one Bing URL (Bing verifies objectivismonline.com
// and its forum separately, one card here), so the subrequest count is per URL
// while the stored rows stay one per host.
const BING_URLS = BING_SITES.flatMap((s) => bingUrlsOf(s));

let failures = 0;
function check(name, actual, expected) {
  if (actual === expected) return;
  failures += 1;
  console.error(`FAIL ${name}: expected ${expected}, got ${actual}`);
}

const GSC_SITES = SITES.filter((s) => s.gsc);

// ---- A real (throwaway) service-account key ------------------------------
// getAccessToken imports this with crypto.subtle and signs with it, so a
// placeholder string would fail before any write happened.
const pair = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true, ["sign", "verify"],
);
const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
const pem = `-----BEGIN PRIVATE KEY-----\n${
  (Buffer.from(pkcs8).toString("base64").match(/.{1,64}/g) ?? []).join("\n")
}\n-----END PRIVATE KEY-----\n`;
const GSC_SA_KEY = JSON.stringify({ client_email: "check@example.invalid", private_key: pem });

// ---- Stubs ---------------------------------------------------------------
const json = (body) => new Response(JSON.stringify(body), {
  status: 200, headers: { "content-type": "application/json" },
});

// What Google was asked for, per dimension, so the request side of the cap can be
// asserted as well as the stored side. Raising one without the other does nothing.
// Since spec item 17 the nightly path asks for query+page PAIRS (`pairRowLimits`)
// and the plain ["query"] request (`keywordRowLimits`) is the truncation
// fallback, so in a normal run the second list stays empty.
let keywordRowLimits = [];
let pairRowLimits = [];

// The query+page pair fixture (spec item 17): PAIR_QUERIES queries, the first of
// which ranks two pages, so the derived per-query row for it is a sum — and so
// the pair count (PAIR_QUERIES + 1) is below QUERY_PAGE_ROW_LIMIT, which is what
// keeps the run on the derived path. Set `truncatePairs` to make the stub hand
// back exactly QUERY_PAGE_ROW_LIMIT rows instead, which is the fallback case.
const PAIR_QUERIES = 40;
let truncatePairs = false;
const pairRows = (siteUrl, n) => {
  if (truncatePairs) {
    return Array.from({ length: n }, (_, i) => ({
      keys: [`query ${i}`, `${siteUrl}p/${i}`], clicks: 0, impressions: 10, ctr: 0, position: 8,
    }));
  }
  const rows = [
    // "query 0" on two pages: 3 clicks/40 imp at position 4 and 1 click/10 imp at
    // position 9 -> derived row 4 clicks / 50 imp, position (4*40+9*10)/50 = 5.0.
    { keys: ["query 0", `${siteUrl}a`], clicks: 3, impressions: 40, ctr: .075, position: 4 },
    { keys: ["query 0", `${siteUrl}b`], clicks: 1, impressions: 10, ctr: .1, position: 9 },
  ];
  for (let i = 1; i < PAIR_QUERIES; i += 1) {
    rows.push({ keys: [`query ${i}`, `${siteUrl}p/${i}`], clicks: i < 3 ? 1 : 0,
      impressions: 100 - i, ctr: 0, position: 5 + i });
  }
  return rows;
};

// Every fetch the Worker makes during one `run()`, by host — the subrequest
// budget is per invocation and Cloudflare's ceiling is 50, so the count is
// asserted, not estimated (see the budget note at the top of spec item 17).
let fetchLog = [];

// Mirrors `limits.subrequests` in wrangler.jsonc (Workers Paid; the free-plan
// ceiling was 50). Change both together.
const SUBREQUEST_LIMIT = 200;

// Simulates one host's query-dimension request failing transiently (a timeout,
// a 5xx) — set to { siteUrl, dimension } around a `run()` call, see part 1b
// below. Anything else about the pull is untouched, which is the point: a
// single fetch failing must not take the rest of that host's tables down too.
let failGsc = null;

// Same idea for Bing — set to { siteUrl, method: "summary" | "keywords" }
// around a `runBing()` call, see part 3b below.
let failBing = null;

// Set true around a `run()` to fail every R2 GraphQL request — see part 1d.
let failR2 = false;

// Sample interval the RUM stub reports (1 = Cloudflare's exact answer). Set high
// around a `run()` to simulate the sampled answers behind the 2026-10-17 round
// numbers — see part 1a'. `rumRequests` counts the RUM requests a run makes.
let rumInterval = 1;
let rumCensusVisits = 20; // counted sessions per host as the census reports them
let rumCountedInterval = null; // the counted request's own interval; null = same as rumInterval
let rumNoDirect = false; // the 2026-12-10 shape: census exact, direct rows missing
let rumEmptyCensus = false; // the 2026-11-08 shape: evidence present, census rows empty
let rumRequests = 0;
// The filter the last counted RUM request carried, for the second-rule checks.
let lastCountedFilter = null;

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input?.url ?? input);
  fetchLog.push(new URL(url).host);
  if (url.includes("oauth2.googleapis.com/token")) return json({ access_token: "stub-token" });
  if (url.includes("ntfy.sh")) return new Response("ok");

  if (url.includes("searchconsole.googleapis.com")) {
    const body = JSON.parse(init.body ?? "{}");
    const dimension = (body.dimensions ?? []).join("+") || null;
    if (failGsc && dimension === failGsc.dimension && url.includes(encodeURIComponent(failGsc.siteUrl))) {
      return new Response("stub transient failure", { status: 503 });
    }
    if (!dimension) return json({ rows: [{ clicks: 9, impressions: 2250, ctr: .004, position: 10.1 }] });
    const n = body.rowLimit ?? 0;
    if (dimension === "query+page") {
      pairRowLimits.push(n);
      const siteUrl = decodeURIComponent(url.match(/sites\/([^/]+)\//)[1]);
      const base = siteUrl.startsWith("sc-domain:") ? `https://${siteUrl.slice(10)}/` : siteUrl;
      return json({ rows: pairRows(base, n) });
    }
    // Return exactly as many rows as were asked for. A property with a deep tail
    // returns the full rowLimit, which is the case that matters here.
    if (dimension === "query") keywordRowLimits.push(n);
    return json({
      rows: Array.from({ length: n }, (_, i) => ({
        keys: [`${dimension} ${i}`], clicks: i < 3 ? 1 : 0, impressions: 100 - (i % 90),
        ctr: 0, position: 5 + (i % 60),
      })),
    });
  }

  if (FORUMS.some((f) => url === `https://${f.host}/about.json`)) {
    return json({ about: { stats: {
      users_count: 59180, active_users_last_day: 3, active_users_7_days: 3, active_users_30_days: 3,
      users_last_day: 0, users_7_days: 0, users_30_days: 0,
      posts_last_day: 0, posts_count: 398996, topics_count: 26291,
    } } });
  }

  if (url.includes("ssl.bing.com/webmaster/api.svc/json/GetRankAndTrafficStats")) {
    if (failBing && new URL(url).searchParams.get("siteUrl") === failBing.siteUrl && failBing.method === "summary") {
      return new Response("stub transient failure", { status: 503 });
    }
    return json({ d: [{ Clicks: 5, Impressions: 50, Date: "/Date(1316156400000-0700)/" }] });
  }
  if (url.includes("ssl.bing.com/webmaster/api.svc/json/GetQueryStats")) {
    if (failBing && new URL(url).searchParams.get("siteUrl") === failBing.siteUrl && failBing.method === "keywords") {
      return new Response("stub transient failure", { status: 503 });
    }
    return json({ d: [{ Query: "test query", Clicks: 1, Impressions: 10,
      AvgClickPosition: 5, AvgImpressionPosition: 6, Date: "/Date(1316156400000-0700)/" }] });
  }

  if (url.includes("api.cloudflare.com")) {
    const body = JSON.parse(init.body ?? "{}");
    if (body.query.includes("rumPageloadEventsAdaptiveGroups")) {
      // pullTraffic's two requests, each one alias per account (a0..aN); only
      // the first account carries traffic. The census holds a current-browser
      // row per host (counted) and a stale Chrome 120 crawler row (automated).
      const rum = SITES.filter((s) => s.trafficSource !== "zone");
      rumRequests += 1;
      const empty = Object.fromEntries(CF_ACCOUNTS.slice(1).map((_, i) => [`a${i + 1}`, [{}]]));
      if (body.query.includes("census:")) {
        // Plus one direct-only desktop segment on the first RUM host: a crawler
        // on a current browser, which the second rule must set aside.
        const crawlerSegment = { requestHost: rum[0].host, userAgentBrowser: "Chrome", browserVersion: "156", userAgentOS: "Linux" };
        return json({ data: { viewer: { ...empty, a0: [{
          censusDirect: rumNoDirect ? [] : [{ sum: { visits: 300 }, dimensions: crawlerSegment }],
          census: rumEmptyCensus ? [] : [{ count: 300, sum: { visits: 300 }, avg: { sampleInterval: rumInterval }, dimensions: crawlerSegment },
            ...rum.flatMap((s) => [
            { count: rumCensusVisits * 2, sum: { visits: rumCensusVisits }, avg: { sampleInterval: rumInterval },
              dimensions: { requestHost: s.host, userAgentBrowser: "Chrome", browserVersion: "156" } },
            { count: 500, sum: { visits: 500 }, avg: { sampleInterval: rumInterval },
              dimensions: { requestHost: s.host, userAgentBrowser: "Chrome", browserVersion: "120" } },
          ])],
          evidence: [{ sum: { visits: 300 }, dimensions: { userAgentBrowser: "Chrome", browserVersion: "156" } }],
        }] } } });
      }
      lastCountedFilter = body.variables?.filter ?? null;
      return json({ data: { viewer: { ...empty, a0: [{
        refs: rum.map((s) => ({ count: 40, sum: { visits: 20 }, avg: { sampleInterval: rumCountedInterval ?? rumInterval },
          dimensions: { requestHost: s.host, refererHost: "www.google.com" } })),
        pages: rum.map((s) => ({ count: 40, sum: { visits: 20 }, dimensions: { requestHost: s.host, requestPath: "/" } })),
      }] } } });
    }
    if (body.query.includes("r2OperationsAdaptiveGroups")) {
      if (failR2) return new Response("stub transient failure", { status: 503 });
      const opRow = (actionType, requests) => ({ sum: { requests, responseBytes: 10, responseObjectSize: 10 },
        dimensions: { actionType, actionStatus: "success" } });
      return json({ data: { viewer: { accounts: [{
        ops: [opRow("GetObject", 400), opRow("PutObject", 20)],
        statuses: [{ sum: { requests: 420, responseBytes: 10 }, dimensions: { responseStatusCode: 200 } }],
        regions: [{ sum: { requests: 420, responseBytes: 10 }, dimensions: { eyeballRegion: "ENAM" } }],
        objects: [{ sum: { requests: 5, responseBytes: 10 }, dimensions: { objectName: "books/a.pdf" } }],
        missing: [{ sum: { requests: 3 }, dimensions: { objectName: ".env" } }],
        mtd: [{ sum: { requests: 900 }, dimensions: { actionType: "GetObject" } }],
        storage: [{ max: { objectCount: 26139, payloadSize: 162880512114, metadataSize: 1839241, uploadCount: 0 },
          dimensions: { datetime: "2026-09-27T06:50:00Z", storageClass: "Standard" } }],
      }] } } });
    }
    // Zone queries: one aliased request per host, one row per grouping is
    // enough — this check is about the write, not the pull.
    const row = { count: 19506, sum: { visits: 1059, edgeResponseBytes: 76_658_000_000 } };
    return json({ data: { viewer: { zones: [{
      total: [row],
      path: [{ ...row, dimensions: { clientRequestPath: "/robots.txt" } }],
      country: [{ ...row, dimensions: { clientCountryName: "United States" } }],
      status: [{ ...row, dimensions: { edgeResponseStatus: 404 } }],
      bots: [{ ...row, dimensions: { verifiedBotCategory: "AI Crawler" } }],
      cache: [{ ...row, dimensions: { cacheStatus: "miss" } }],
      method: [{ ...row, dimensions: { clientRequestHTTPMethodName: "GET" } }],
    }] } } });
  }

  throw new Error(`unstubbed fetch: ${url}`);
};

let seq = 0;
let batches = [];
// Statements executed with .run() rather than .batch() — the runs row.
let ran = [];
const db = {
  prepare(sql) {
    const stmt = { sql, binds: [], seq: seq += 1 };
    stmt.bind = (...args) => { stmt.binds = args; return stmt; };
    // Reads: loadDashboard runs at the end of runDaily to pick the ntfy finding,
    // and an empty database is a valid answer for it.
    stmt.all = async () => (allReads.push(stmt), { results: sql.includes("rum_repairs") ? repairRows : [] });
    // `latestRun` stands in for the newest runs row; null (no row) everywhere else.
    stmt.first = async () => (sql.includes("FROM runs") ? latestRun
      : sql.includes("FROM daily_rum_sampling") ? storedSampling
      : sql.includes("FROM rum_repairs") ? repairRows[0] ?? null : null);
    stmt.run = async () => { ran.push(stmt); return { success: true }; };
    return stmt;
  },
  async batch(list) {
    batches.push(list);
    return list.map(() => ({ success: true }));
  },
};
let allReads = [];
let latestRun = null;
// The sample interval already stored for the date (null = no RUM rows yet).
let storedSampling = null;
// Dates the repair query returns (sampled nights not yet in rum_repairs).
let repairRows = [];

const run = async (env) => {
  seq = 0;
  batches = [];
  ran = [];
  keywordRowLimits = [];
  pairRowLimits = [];
  fetchLog = [];
  const res = await worker.fetch(
    new Request("https://stats.test/run?key=k"), { DB: db, REFRESH_KEY: "k", CF_API_TOKEN: "cf", ...env });
  const result = await res.json();
  // ensureSchema has its own batch; the night's data writes are the rest.
  const writes = batches.filter((list) => !/CREATE TABLE|CREATE INDEX/i.test(list[0].sql));
  return { result, writes, flat: writes.flat() };
};

// runBingDaily's own entry point (/run-bing) — a SEPARATE Worker invocation
// from runDaily/`run` above, exactly the isolation the BING_CRON split exists
// for (see AGENTS.md's subrequest-budget gotcha). Hitting it through its own
// Request, rather than adding a flag to `run` above, is what proves the two
// pulls don't share one invocation's statement stream.
const runBing = async (env) => {
  seq = 0;
  batches = [];
  const res = await worker.fetch(
    new Request("https://stats.test/run-bing?key=k"), { DB: db, REFRESH_KEY: "k", ...env });
  const result = await res.json();
  const writes = batches.filter((list) => !/CREATE TABLE|CREATE INDEX/i.test(list[0].sql));
  return { result, writes, flat: writes.flat() };
};

// ---- 1. The full run, with a GSC key -------------------------------------
{
  // NTFY_TOPIC set so the push is a real (stubbed) fetch and counts against the
  // budget below, the way it does in production.
  const { result, writes, flat } = await run({ GSC_SA_KEY, NTFY_TOPIC: "check" });
  check("the run completed", Array.isArray(result.notes) && result.notes.length === 0, true);

  // The cap, on both sides. Neither alone does anything. Since item 17 the
  // nightly request is for query+page pairs; the plain query request is the
  // truncation fallback and must not fire when the pairs come back complete.
  check("Google is asked for query+page pairs at the pair row limit",
    [...new Set(pairRowLimits)].join(","), String(QUERY_PAGE_ROW_LIMIT));
  check("...for every property with a Search Console site", pairRowLimits.length, GSC_SITES.length);
  const filtered = GSC_SITES.filter((s) => s.gscPageFilter), whole = GSC_SITES.filter((s) => !s.gscPageFilter);
  check("...and per-query rows are asked for separately, except on page-filtered hosts",
    keywordRowLimits.length, whole.length);
  check("...with Google's own totals requested for every property",
    fetchLog.filter((h) => h === "searchconsole.googleapis.com").length, GSC_SITES.length * 3 + whole.length);
  check("...and stored as Google gave them, not summed from query rows",
    flat.filter((s) => s.sql.startsWith("INSERT INTO daily_search_summary")).every((s) => s.binds.includes(2250)), true);
  check("...and no host is reported truncated", result.truncatedPairHosts.length, 0);
  const qpInserts = flat.filter((s) => s.sql.startsWith("INSERT INTO daily_query_pages"));
  check("every pair Google returns is stored", qpInserts.length, (PAIR_QUERIES + 1) * GSC_SITES.length);
  const kwInserts = flat.filter((s) => s.sql.startsWith("INSERT INTO daily_keywords"));
  check("...with one query row per distinct query on filtered hosts, Google's own rows elsewhere",
    kwInserts.length, PAIR_QUERIES * filtered.length + KEYWORD_ROW_LIMIT * whole.length);
  // The derivation is exact: the two-page query sums its clicks and impressions
  // and takes the impression-weighted position, not the mean of the two.
  const derived = kwInserts.find((s) => s.binds[1] === filtered[0].host && s.binds[2] === "query 0");
  check("a query ranking two pages stores the summed clicks", derived?.binds[3], 4);
  check("...summed impressions", derived?.binds[4], 50);
  check("...and the impression-weighted position", derived?.binds[5], 5);
  // Every clicks total across the derived rows equals the pairs'; impressions too,
  // still counted per page (countSearches corrects them on read).
  const sumOf = (list, idx) => list.reduce((sum, s) => sum + s.binds[idx], 0);
  const isFiltered = (s) => filtered.some((site) => site.host === s.binds[1]);
  check("derived clicks total the pairs' clicks",
    sumOf(kwInserts.filter(isFiltered), 3), sumOf(qpInserts.filter(isFiltered), 4));
  check("...and impressions likewise",
    sumOf(kwInserts.filter(isFiltered), 4), sumOf(qpInserts.filter(isFiltered), 5));

  // THE BUDGET. wrangler.jsonc sets the per-invocation subrequest limit (it was the free
  // plan's 50, when runDaily sat in the high 40s with 17 Search Console properties) — see the note
  // above spec item 17. Any new per-site fetch in runDaily lands here first.
  check(`runDaily stays inside one invocation's subrequest budget (<= ${SUBREQUEST_LIMIT} fetches)`,
    fetchLog.length <= SUBREQUEST_LIMIT, true);
  if (process.argv.includes("--verbose")) {
    const byHost = new Map();
    for (const h of fetchLog) byHost.set(h, (byHost.get(h) ?? 0) + 1);
    console.log(`runDaily fetches ${fetchLog.length}/${SUBREQUEST_LIMIT}: ${[...byHost].map(([h, n]) => `${h} ${n}`).join(" · ")}`);
  }

  // Cloudflare's share of it: one RUM request per account, ONE aliased zone
  // request per zone host (it was five before the R2 pull needed the room), and
  // one R2 request per bucket.
  const zoneSites = SITES.filter((s) => s.trafficSource === "zone");
  const r2Sites = SITES.filter((s) => s.r2Bucket);
  check("Cloudflare costs one request per account, zone host and bucket",
    fetchLog.filter((h) => h === "api.cloudflare.com").length, 2 + zoneSites.length + r2Sites.length);

  // The R2 bucket's night: one summary row, and its breakdown tables.
  for (const site of r2Sites) {
    const summary = flat.filter((s) => s.sql.includes("INTO daily_r2_summary") && s.binds[1] === site.host);
    check(`${site.host}: one R2 summary row`, summary.length, 1);
    check("...naming the bucket", summary[0]?.binds[2], site.r2Bucket);
    check("...with the stored object count", summary[0]?.binds[3], 26139);
    for (const table of ["daily_r2_ops", "daily_r2_objects", "daily_r2_dims"]) {
      check(`...and ${table} rows`, flat.some((s) => s.sql.startsWith(`INSERT INTO ${table} `) && s.binds[1] === site.host), true);
    }
  }
  check("/run reports the buckets it pulled", result.r2Buckets.length, r2Sites.length);
  for (const site of zoneSites) {
    check(`${site.host}: cache and method rows are stored`,
      flat.filter((s) => s.sql.startsWith("INSERT INTO daily_zone_dims ") && s.binds[1] === site.host)
        .map((s) => s.binds[2]).sort().join(","), "cache,method");
  }

  // Chunking.
  check("the write is cut into more than one batch", writes.length > 1, true);
  check("...none of them larger than the limit",
    writes.every((list) => list.length <= D1_MAX_BATCH_STATEMENTS), true);
  check("...and the last one is a remainder, not a coincidence",
    writes.at(-1).length <= D1_MAX_BATCH_STATEMENTS, true);
  check("the chunks partition the stream without dropping a statement",
    flat.length, writes.reduce((sum, list) => sum + list.length, 0));
  check("...in the order the statements were prepared",
    flat.every((stmt, i) => i === 0 || flat[i - 1].seq < stmt.seq), true);

  // Ordering, which is the whole reason this file exists. Chunking is only safe
  // because the chunks are awaited in sequence: a DELETE that landed after its
  // INSERTs would empty a day of data, and nothing else in the repo would notice.
  const tables = ["daily_query_pages", "daily_keywords", "daily_pages", "daily_search_summary",
    "daily_referrers", "daily_cf_pages", "daily_zone_countries", "daily_zone_status", "daily_zone_bots",
    "daily_zone_dims", "daily_r2_ops", "daily_r2_objects", "daily_r2_dims"];
  let straddles = 0;
  for (const table of tables) {
    const hosts = new Set(flat.filter((s) => s.sql.includes(`DELETE FROM ${table} `))
      .map((s) => s.binds[1]));
    check(`${table} is deleted for at least one host`, hosts.size > 0, true);
    for (const host of hosts) {
      const deleteAt = flat.findIndex((s) =>
        s.sql.includes(`DELETE FROM ${table} `) && s.binds[1] === host);
      const inserts = flat
        .map((s, i) => ({ s, i }))
        .filter(({ s }) => s.sql.startsWith(`INSERT INTO ${table} `) && s.binds[1] === host)
        .map(({ i }) => i);
      if (!inserts.length) continue;
      check(`${table}/${host}: the delete precedes every insert`,
        deleteAt >= 0 && deleteAt < Math.min(...inserts), true);
      // The case chunking introduced: the delete and its inserts are executed by
      // different batch() calls, so only sequential execution keeps them ordered.
      const batchOf = (index) => {
        let seen = 0;
        for (let b = 0; b < writes.length; b += 1) {
          seen += writes[b].length;
          if (index < seen) return b;
        }
        return -1;
      };
      if (batchOf(deleteAt) !== batchOf(Math.max(...inserts))) straddles += 1;
    }
  }
  check("at least one delete/insert pair really does straddle a chunk boundary",
    straddles > 0, true);

  // `node scripts/write-check.mjs --verbose` prints the shape of a night's write,
  // which is the fastest way to see what raising KEYWORD_ROW_LIMIT or lowering
  // D1_MAX_BATCH_STATEMENTS does to the number of round trips.
  if (process.argv.includes("--verbose")) {
    console.log(`statements ${flat.length} · batches ${writes.length} ` +
      `· max ${Math.max(...writes.map((l) => l.length))}/batch · straddling pairs ${straddles}`);
    const byTable = new Map();
    for (const stmt of flat) {
      const key = `${stmt.sql.slice(0, 6).trim()} ${(stmt.sql.match(/(?:INTO|FROM)\s+(\w+)/) ?? [])[1]}`;
      byTable.set(key, (byTable.get(key) ?? 0) + 1);
    }
    for (const [key, n] of [...byTable].sort((a, b) => b[1] - a[1])) console.log(`  ${n}\t${key}`);
  }

  // The daily traffic row is an upsert, not a delete/insert, and must stay one:
  // it is the row every other read keys off, and a gap in it is a missing day.
  check("daily_traffic is written as an upsert, one row per site",
    flat.filter((s) => s.sql.startsWith("INSERT INTO daily_traffic")).length, SITES.length);
  check("...and is never deleted",
    flat.some((s) => s.sql.includes("DELETE FROM daily_traffic")), false);

  // Forum activity (Discourse) is an independent pull from the CF/GSC ones
  // above: one upsert row per configured forum, no delete/insert pattern (there
  // are no per-forum child rows to keep in step with a delete).
  check("daily_forum_activity is written as an upsert, one row per forum",
    flat.filter((s) => s.sql.startsWith("INSERT INTO daily_forum_activity")).length, FORUMS.length);
  check("...and is never deleted",
    flat.some((s) => s.sql.includes("DELETE FROM daily_forum_activity")), false);
}

// ---- 1c. daily_signals persistence (spec item 14) --------------------------
// runDaily's final loadDashboard() call already computes every signal for the
// ntfy push (part 1 above exercises that with the shared `db`, whose reads are
// unconditionally empty — a dashboard with no date at all, so `dashboard.signals`
// is always `[]` and this write is just a DELETE with nothing to insert). To
// prove the write actually persists a real signal, this section drives runDaily
// against its OWN small D1 stub that answers just enough to produce one: a
// fresh `runs` row (so the item-12 main-pipeline signal stays quiet) and three
// malformed daily_cf_pages rows for one real RUM host, which is enough to fire
// `malformed-urls` (src/signals.js) with no traffic or referrer rows needed at
// all. The real SITES/FORUMS this stub can't populate (daily_bing_summary,
// daily_forum_activity) are genuinely empty, so the two pipeline-stale signals
// from item 12 fire alongside it — expected, not a leak, and useful evidence
// that item 12's estate-wide signals persist through this same path too.
{
  const SIGNAL_HOST = SITES.find((s) => s.trafficSource !== "zone").host;
  // runDaily writes under its own `date` (today, from `now` — real wall-clock
  // time by default), independent of whatever loadDashboard's MAX(date) read
  // returns for computing signals. Using the real today for both keeps every
  // date this fixture touches consistent with what runDaily actually writes.
  const SIGNAL_DATE = new Date().toISOString().slice(0, 10);
  const MALFORMED_PAGES = [
    "/category/a/%3E%C3%97%3C/span%3E1%3C/span%3E",
    "/category/b/%3E%C3%97%3C/span%3E2%3C/span%3E",
    "/category/c/%3E%C3%97%3C/span%3E3%3C/span%3E",
  ];
  let seqS = 0;
  let batchesS = [];
  const dbS = {
    prepare(sql) {
      const stmt = { sql, binds: [], seq: seqS += 1 };
      stmt.bind = (...args) => { stmt.binds = args; return stmt; };
      stmt.all = async () => {
        // A counted-night marker, without which loadDashboard drops the host's
        // RUM rows as pre-browser-rule history.
        if (sql.includes("FROM daily_rum_filter")) {
          return { results: [{ date: SIGNAL_DATE, host: SIGNAL_HOST, automated_visits: 0, automated_views: 0 }] };
        }
        if (sql.includes("FROM daily_cf_pages")) {
          return { results: MALFORMED_PAGES.map((page) => ({
            date: SIGNAL_DATE, host: SIGNAL_HOST, page, visits: 1, views: 1 })) };
        }
        return { results: [] };
      };
      stmt.first = async () => {
        if (sql.includes("MAX(date)")) return { d: SIGNAL_DATE };
        if (sql.includes("FROM runs")) return { run_at: `${SIGNAL_DATE}T13:00:00Z`, ok: 1, note: "ok" };
        return null;
      };
      stmt.run = async () => ({ success: true });
      return stmt;
    },
    async batch(list) { batchesS.push(list); return list.map(() => ({ success: true })); },
  };
  const runSignals = async () => {
    seqS = 0;
    batchesS = [];
    const res = await worker.fetch(
      new Request("https://stats.test/run?key=k"), { DB: dbS, REFRESH_KEY: "k", CF_API_TOKEN: "cf" });
    await res.json();
    return batchesS.filter((list) => !/CREATE TABLE|CREATE INDEX/i.test(list[0].sql)).flat();
  };

  const flatS = await runSignals();
  const deleteIdx = flatS.findIndex((s) => s.sql === "DELETE FROM daily_signals WHERE date=?");
  const inserts = flatS.filter((s) => s.sql.startsWith("INSERT INTO daily_signals"));
  check("a run that computes signals writes a daily_signals DELETE", deleteIdx >= 0, true);
  check("...for today's date", flatS[deleteIdx]?.binds[0], SIGNAL_DATE);
  check("...followed by one INSERT per computed signal, in the same batch",
    inserts.length > 0 && inserts.every((s) => flatS.indexOf(s) > deleteIdx), true);
  // The fixture is built to produce exactly three: the per-site malformed-urls
  // signal, plus item 12's bing- and forum-pipeline-stale (this stub's
  // daily_bing_summary/daily_forum_activity are genuinely empty, and the real
  // SITES/FORUMS this stub reads are non-empty, so both are expected to fire).
  check("exactly the three signals this fixture is built to produce are persisted",
    inserts.length, 3);
  const malformed = inserts.find((s) => s.binds[2] === "malformed-urls");
  check("the malformed-urls signal for the fixture host is among them", Boolean(malformed), true);
  check("...at the fixture host, not an estate-wide row", malformed?.binds[1], SIGNAL_HOST);
  check("...at severity 2", malformed?.binds[3], 2);
  let evidenceParses = true;
  try { JSON.parse(malformed?.binds[5]); } catch { evidenceParses = false; }
  check("...with its evidence JSON-encoded", evidenceParses, true);
  const pipelineRows = inserts.filter((s) => s.binds[1] === "");
  check("item 12's estate-wide signals persist with host '' (never NULL)", pipelineRows.length, 2);
  check("...covering bing and forum, not main (the runs row is fresh)",
    pipelineRows.map((s) => s.binds[2]).sort().join(","), "bing-pipeline-stale,forum-pipeline-stale");

  // Re-running for the same date must not duplicate or collide on the primary
  // key (date, host, kind) — the DELETE-then-INSERT convention every other
  // table follows. This stub doesn't enforce uniqueness itself (it just
  // records statements), so what's asserted is that runDaily's own output is
  // stable across repeats: the same DELETE and the same three INSERTs, not six.
  const flatS2 = await runSignals();
  const inserts2 = flatS2.filter((s) => s.sql.startsWith("INSERT INTO daily_signals"));
  check("re-running for the same date produces the same row count, not double",
    inserts2.length, inserts.length);
  check("...the same set of kinds", inserts2.map((s) => s.binds[2]).sort().join(","),
    inserts.map((s) => s.binds[2]).sort().join(","));
}

// ---- 1a. A failed R2 pull keeps the last good snapshot ---------------------
// Same rule as the GSC tables below: the R2 DELETEs sit behind a successful
// pull, so a GraphQL 5xx leaves yesterday's-still-good rows in place, and the
// failure shows up as a note rather than a blank panel.
{
  failR2 = true;
  const { result, flat } = await run({ GSC_SA_KEY });
  failR2 = false;
  check("a failed R2 pull is reported in notes", result.notes.some((n) => n.startsWith("r2 ")), true);
  check("...and deletes no R2 rows",
    flat.some((s) => /DELETE FROM daily_r2_|INTO daily_r2_summary/.test(s.sql)), false);
  check("...while the zone tables are still written",
    flat.some((s) => s.sql.startsWith("INSERT INTO daily_zone_dims ")), true);
}

// ---- 1a. The current-browser rule: counted vs automated --------------------
// The census stub gives every RUM host 20 sessions on Chrome 156 (the newest
// referred version) and 500 on Chrome 120. Only the first may reach daily_traffic;
// the second is written to daily_rum_filter beside it, never inside it.
{
  const { flat } = await run({ GSC_SA_KEY });
  const rumHost = SITES.find((s) => s.trafficSource !== "zone").host;
  const trafficRow = flat.find((s) => s.sql.startsWith("INSERT INTO daily_traffic") && s.binds[1] === rumHost);
  const filterRow = flat.find((s) => s.sql.includes("INTO daily_rum_filter") && s.binds[1] === rumHost);
  check("a RUM host's daily_traffic row holds current-browser sessions only", trafficRow?.binds[2], 20);
  check("...and its stale-browser and direct-only sessions go to daily_rum_filter", filterRow?.binds[2], 500 + 300);
  const otherHost = SITES.filter((s) => s.trafficSource !== "zone")[1].host;
  check("...a host with no direct-only segment sets aside only its stale browsers",
    flat.find((s) => s.sql.includes("INTO daily_rum_filter") && s.binds[1] === otherHost)?.binds[2], 500);
  check("the counted query excludes the direct-only segment server-side",
    JSON.stringify(lastCountedFilter?.AND ?? []).includes('{"userAgentOS_neq":"Linux"}'), true);
  check("...and is limited to the current browser versions",
    JSON.stringify(lastCountedFilter?.AND ?? []).includes('"browserVersion_in":["156"]'), true);
  check("every RUM host gets a daily_rum_filter marker",
    flat.filter((s) => s.sql.includes("INTO daily_rum_filter")).length,
    SITES.filter((s) => s.trafficSource !== "zone").length);
  check("no zone host gets one",
    flat.some((s) => s.sql.includes("INTO daily_rum_filter")
      && SITES.find((site) => site.host === s.binds[1])?.trafficSource === "zone"), false);
  check("the newest browser version is recorded for the night",
    flat.some((s) => s.sql.includes("INTO daily_browser_current") && s.binds[1] === "Chrome" && s.binds[2] === 156), true);
  check("...after that night's delete",
    flat.findIndex((s) => s.sql.startsWith("DELETE FROM daily_browser_current"))
      < flat.findIndex((s) => s.sql.includes("INTO daily_browser_current")), true);
}

// ---- 1a'. A sampled RUM answer is retried, then written and flagged --------
// 2026-10-17 stored forum.objectivismonline.com at exactly 18,000 visits and eleven
// of seventeen sites at zero: Cloudflare's adaptive RUM dataset had answered with a
// coarse sample. The guard reads `avg { sampleInterval }` and retries from a small
// shared budget; if the answer is still sampled the run is NOT blocked: the rows are
// written as returned, the night is flagged in the runs note (ok stays 1), and the
// 17:00 retry cron / backfill:rum replace it later.
{
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => realTimeout(fn, 0);
  try {
    rumInterval = 1;
    rumRequests = 0;
    const clean = await run({ GSC_SA_KEY });
    check("a healthy RUM answer is not retried: census + counted, all accounts aliased", rumRequests, 2);
    check("...and the run is not marked skipped", clean.result.rumSkipped, false);

    rumInterval = 1000;
    rumRequests = 0;
    const { result, flat } = await run({ GSC_SA_KEY, NTFY_TOPIC: "check" });
    rumInterval = 1;
    check("a sampled RUM answer is retried from ONE bounded budget shared by census and counted",
      rumRequests, 2 + RUM_SAMPLING_RETRIES);
    check("...and not reported skipped", result.rumSkipped, false);
    check("...but reported sampled", result.rumSampled.length > 0, true);
    check("...as no failing note, so the run stays ok", result.notes.length, 0);
    check("...still writing the RUM traffic rows",
      flat.filter((s) => s.sql.startsWith("INSERT INTO daily_traffic")
        && SITES.find((site) => site.host === s.binds[1])?.trafficSource !== "zone").length > 0, true);
    check("...and zone hosts are written too",
      flat.some((s) => s.sql.startsWith("INSERT INTO daily_traffic")
        && SITES.find((site) => site.host === s.binds[1])?.trafficSource === "zone"), true);
    check("...and Search Console data is still written",
      flat.some((s) => s.sql.startsWith("INSERT INTO daily_query_pages")), true);
    check("...and the stored note says the rows were written",
      ran.some((s) => s.sql.includes("INTO runs") && s.binds[2] === 1 && /rum sampled/.test(s.binds[3])), true);
    check("...with its sample interval recorded",
      flat.some((s) => s.sql.includes("INTO daily_rum_sampling") && s.binds[1] === 1000), true);

    // 2026-12-24: the census came back 1-in-10 (small hosts at zero) while the
    // counted request was exact, so concordia showed 0 sessions beside 19 referred.
    const headline = (flat) => {
      const row = flat.find((s) => s.sql.startsWith("INSERT INTO daily_traffic")
        && SITES.find((site) => site.host === s.binds[1])?.trafficSource !== "zone");
      return `${row?.binds[2]}/${row?.binds[3]}`;
    };
    rumInterval = 10;
    rumCensusVisits = 0;
    rumCountedInterval = 1;
    const mixed = await run({ GSC_SA_KEY });
    check("a sampled census with an exact counted answer takes the headline from the latter", headline(mixed.flat), "20/40");
    check("...and is still flagged sampled, so the night is repaired", mixed.result.rumSampled.length > 0, true);
    rumCountedInterval = 100;
    rumCensusVisits = 30;
    const coarser = await run({ GSC_SA_KEY });
    check("...but a coarser counted answer leaves the census headline alone", headline(coarser.flat), "30/60");
    rumCensusVisits = 20;
    rumCountedInterval = null;

    // 2026-12-10: exact counts without direct rows let a 3,072-session crawler through.
    rumInterval = 1;
    rumNoDirect = true;
    const blind = await run({ GSC_SA_KEY });
    rumNoDirect = false;
    check("missing direct sessions flag the night, so the repair cron re-reads it", blind.result.rumSampled.length > 0, true);
    // 2026-12-25: stored like this, freecapitalists.org read 13 sessions on a Reddit-spike day.
    check("...and its misclassified rows are not written", blind.result.rumEmpty
      && !blind.flat.some((s) => s.sql.startsWith("INSERT INTO daily_traffic") || s.sql.includes("INTO daily_rum_filter")), true);

    // 2026-11-25: a coarser retry must not overwrite the finer rows already stored.
    storedSampling = { sample_interval: 1 };
    rumInterval = 1000;
    const kept = await run({ GSC_SA_KEY });
    check("a sampled pull coarser than the stored one is kept out", kept.result.rumKept, true);
    check("...writing no RUM rows",
      kept.flat.some((s) => s.sql.includes("INTO daily_rum_filter") || s.sql.includes("INTO daily_rum_sampling")), false);
    check("...while zone traffic and Search Console data are still written",
      kept.flat.some((s) => s.sql.startsWith("INSERT INTO daily_traffic"))
        && kept.flat.some((s) => s.sql.startsWith("INSERT INTO daily_query_pages")), true);
    check("...and the note keeps `rum sampled` so the repair cron revisits the night",
      ran.some((s) => s.sql.includes("INTO runs") && /rum sampled.*NOT written \(coarser/.test(s.binds[3])), true);

    storedSampling = { sample_interval: 10000 };
    const finer = await run({ GSC_SA_KEY });
    check("a sampled pull finer than the stored one replaces it",
      !finer.result.rumKept && finer.flat.some((s) => s.sql.includes("INTO daily_rum_filter")), true);
  } finally {
    storedSampling = null;
    rumInterval = 1;
    rumCensusVisits = 20;
    rumCountedInterval = null;
    globalThis.setTimeout = realTimeout;
  }
}

// ---- 1a'-empty. An EMPTY RUM answer is not written -------------------------
// 2026-11-08: the primary account returned no census rows after the retry budget, the
// run wrote every RUM host as zero and the page showed 6 sessions against ~594. An empty
// answer must write no RUM rows and no daily_traffic row for the date (so the page's
// MAX(daily_traffic.date) keeps pointing at the last good night), stay ok=1, and keep
// the `rum sampled` note so the 17:00 retry cron fires.
{
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => realTimeout(fn, 0);
  try {
    rumEmptyCensus = true;
    const { result, flat } = await run({ GSC_SA_KEY });
    rumEmptyCensus = false;
    check("an empty RUM answer is reported empty", result.rumEmpty, true);
    check("...writes no daily_traffic row for any host, RUM or zone",
      flat.some((s) => s.sql.startsWith("INSERT INTO daily_traffic")), false);
    check("...writes no daily_rum_filter marker", flat.some((s) => s.sql.includes("INTO daily_rum_filter")), false);
    check("...leaves the run ok", result.notes.length, 0);
    check("...and the stored note says rum sampled / NOT written so the 17:00 retry fires",
      ran.some((s) => s.sql.includes("INTO runs") && s.binds[2] === 1
        && /rum sampled/.test(s.binds[3]) && /NOT written/.test(s.binds[3])), true);
    check("...Search Console data is still written",
      flat.some((s) => s.sql.startsWith("INSERT INTO daily_query_pages")), true);
  } finally {
    rumEmptyCensus = false;
    globalThis.setTimeout = realTimeout;
  }
}

// ---- 1a''. The retry cron re-runs only after a RUM-sampling failure --------
// The in-run retries span ~50 s, so a sampled 13:00 run used to stay broken until a
// manual refresh. The 17:00 cron pulls again, but only when the newest runs row is a
// recent "rum sampled" one; every other state must be a no-op.
{
  const { readFileSync } = await import("node:fs");
  const { RETRY_CRON, REPAIR_CRON } = await import("../src/index.js");
  const wrangler = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  check("wrangler.jsonc schedules the retry cron", wrangler.includes(`"${RETRY_CRON}"`), true);
  check("...and the hourly repair cron", wrangler.includes(`"${REPAIR_CRON}"`), true);
  check("...beside the nightly one", wrangler.includes('"0 13 * * *"'), true);

  const hoursAgo = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();
  const sampled = (h) => ({ run_at: hoursAgo(h), ok: 1,
    note: "rum sampled by Cloudflare, rows written as returned: 556c237b: sample interval 100.0" });
  const fire = async (cron, row) => {
    seq = 0; batches = []; ran = []; fetchLog = []; allReads = [];
    latestRun = row;
    let pending;
    await worker.scheduled({ cron }, { DB: db, REFRESH_KEY: "k", CF_API_TOKEN: "cf" },
      { waitUntil: (p) => { pending = p; } });
    await pending;
    latestRun = null;
    return fetchLog.length > 0 || batches.length > 0;
  };

  check("a recent sampled failure is retried", await fire(RETRY_CRON, sampled(4)), true);
  check("a healthy last run is left alone",
    await fire(RETRY_CRON, { run_at: hoursAgo(4), ok: 1, note: "" }), false);
  check("a failure for another reason is left alone (it already pushed its own alert)",
    await fire(RETRY_CRON, { run_at: hoursAgo(4), ok: 0, note: "runDaily threw: boom" }), false);
  check("a stale sampled failure from a previous day is left alone", await fire(RETRY_CRON, sampled(20)), false);
  check("no runs row at all is a no-op", await fire(RETRY_CRON, null), false);
  check("the nightly cron still runs unconditionally",
    await fire("0 13 * * *", { run_at: hoursAgo(4), ok: 1, note: "" }), true);

  // The same cron then repairs earlier sampled nights from an exact re-read.
  const healthy = { run_at: hoursAgo(4), ok: 1, note: "" };
  repairRows = [{ date: "2026-11-18" }];
  check("a sampled earlier night is re-read and rewritten by the 17:00 cron",
    await fire(RETRY_CRON, healthy), true);
  check("...and marked repaired", ran.some((s) => s.sql.includes("INTO rum_repairs") && s.binds[0] === "2026-11-18"), true);
  check("...but the 13:00 cron does not repair", await fire("0 13 * * *", healthy) && !ran.some((s) => s.sql.includes("INTO rum_repairs")), true);
  // Hourly, today included, so a bad 13:00 pull does not stand until the next day.
  const today = new Date().toISOString().slice(0, 10);
  repairRows = [];
  check("the hourly cron does nothing when no night is flagged", await fire(REPAIR_CRON, sampled(1)), false);
  repairRows = [{ date: today }];
  check("the hourly cron rewrites a flagged night", await fire(REPAIR_CRON, sampled(1)), true);
  check("...asking for today as well as earlier nights",
    ran.concat(allReads).some((s) => /FROM runs/.test(s.sql) && /date <= \?/.test(s.sql) && s.binds[1] === today), true);
  check("...and fills the zone host's missing traffic row",
    batches.flat().some((s) => s.sql.startsWith("INSERT OR IGNORE INTO daily_traffic")
      && SITES.find((site) => site.host === s.binds[1])?.trafficSource === "zone"), true);
  check("...without running the whole nightly pull", ran.some((s) => s.sql.includes("INTO runs")), false);
  await fire(RETRY_CRON, sampled(4));
  check("the 17:00 cron does not re-pull a day already repaired", ran.some((s) => s.sql.includes("INTO runs")), false);
  repairRows = [{ date: "2026-11-18" }];
  rumInterval = 100;
  const realTimeoutR = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => realTimeoutR(fn, 0);
  try {
    await fire(RETRY_CRON, healthy);
    check("a night still sampled on re-read is not written and not marked repaired",
      !batches.some((b) => b.some((st) => st.sql.includes("daily_traffic"))) && !ran.some((s) => s.sql.includes("INTO rum_repairs")), true);
  } finally {
    rumInterval = 1;
    globalThis.setTimeout = realTimeoutR;
    repairRows = [];
  }
}

// ---- 1b. A transient per-host GSC failure must not erase existing data ----
// Before this fix, daily_keywords/daily_pages/daily_search_summary each got an
// unconditional DELETE at the top of the per-host loop, before the fetch that
// feeds that table ran — so a timeout or 5xx deleted that day's rows with
// nothing to replace them, and a retry (npm run refresh / /run) had no prior
// data left to recover. The DELETE now sits immediately before its own
// table's INSERTs and only runs once that table's fetch actually succeeded.
{
  const failing = GSC_SITES[0];
  // Fail the pair pull — the request daily_keywords is now derived from — and
  // also the fallback query request it triggers, so nothing feeds either table.
  failGsc = { siteUrl: failing.gsc, dimension: "query+page" };
  const realFetchStub = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input);
    if (url.includes("searchconsole.googleapis.com") && url.includes(encodeURIComponent(failing.gsc))
      && (JSON.parse(init.body ?? "{}").dimensions ?? []).join("+") === "query") {
      fetchLog.push("searchconsole.googleapis.com");
      return new Response("stub transient failure", { status: 503 });
    }
    return realFetchStub(input, init);
  };
  const { result, flat } = await run({ GSC_SA_KEY });
  failGsc = null;
  globalThis.fetch = realFetchStub;

  check("the run reports the GSC pull as not fully ok", result.gscOk, false);
  check("...and names the failing host", result.gscFailedHosts.includes(failing.host), true);
  check("daily_query_pages is NOT deleted for the failed host (existing rows survive)",
    flat.some((s) => s.sql.includes("DELETE FROM daily_query_pages ") && s.binds[1] === failing.host), false);
  check("...or written for it",
    flat.some((s) => s.sql.startsWith("INSERT INTO daily_query_pages") && s.binds[1] === failing.host), false);
  check("daily_keywords is NOT deleted for the failed host either (derived from the failed pull)",
    flat.some((s) => s.sql.includes("DELETE FROM daily_keywords ") && s.binds[1] === failing.host), false);
  check("...or written for it",
    flat.some((s) => s.sql.startsWith("INSERT INTO daily_keywords") && s.binds[1] === failing.host), false);
  // Pages and the summary are independent fetches — a keyword-only failure must
  // not take them down too, and the derived-summary shortcut must fall back to
  // the real summary request once queryKeywords itself failed.
  check("...but daily_pages is still written for it (its own fetch succeeded)",
    flat.some((s) => s.sql.startsWith("INSERT INTO daily_pages") && s.binds[1] === failing.host), true);
  check("...and daily_search_summary is still written for it too",
    flat.some((s) => s.sql.startsWith("INSERT INTO daily_search_summary") && s.binds[1] === failing.host), true);
  const otherHost = GSC_SITES[1]?.host;
  check("a different host's keywords are unaffected",
    otherHost != null && flat.some((s) => s.sql.startsWith("INSERT INTO daily_keywords") && s.binds[1] === otherHost),
    true);
}

// ---- 1d. A truncated pair pull falls back to the plain query request --------
// When a property returns exactly QUERY_PAGE_ROW_LIMIT pairs, the derived
// per-query rows would be incomplete for whichever queries lost pairs to the
// cut, so runDaily makes the old ["query"] request for that host — one extra
// subrequest, for that host only — stores the pairs it did get, and reports the
// host in the run's note without marking the run failed.
{
  truncatePairs = true;
  const { result, flat, writes } = await run({ GSC_SA_KEY });
  truncatePairs = false;

  check("a truncated pair pull still completes the run", result.notes.length, 0);
  check("...and names every truncated host", result.truncatedPairHosts.length, GSC_SITES.length);
  check("...falling back to the plain query request for each", keywordRowLimits.length, GSC_SITES.length);
  check("...at KEYWORD_ROW_LIMIT", [...new Set(keywordRowLimits)].join(","), String(KEYWORD_ROW_LIMIT));
  check("...and to the separate summary request too (the query pull is itself at its cap)",
    fetchLog.filter((h) => h === "searchconsole.googleapis.com").length, GSC_SITES.length * 4);
  check("the pairs that did come back are still stored",
    flat.filter((s) => s.sql.startsWith("INSERT INTO daily_query_pages")).length, QUERY_PAGE_ROW_LIMIT * GSC_SITES.length);
  check("...and the query rows come from the fallback, not the pairs",
    flat.filter((s) => s.sql.startsWith("INSERT INTO daily_keywords")).length, KEYWORD_ROW_LIMIT * GSC_SITES.length);
  const runsRow = ran.find((s) => s.sql.includes("INTO runs"));
  check("the runs row carries the truncation in its note", /gsc pairs truncated/.test(runsRow?.binds[3] ?? ""), true);
  check("...as ok, not as a failure", runsRow?.binds[2], 1);
  check("...none of the chunks larger than the limit even at this volume",
    writes.every((list) => list.length <= D1_MAX_BATCH_STATEMENTS), true);
}

// ---- 2. No GSC key: traffic refreshes, keywords survive -------------------
// The guard this protects has been in AGENTS.md since before the chunking, and
// chunking is exactly the kind of edit that could have moved a DELETE outside it.
{
  const { flat, result } = await run({});
  check("a run with no GSC key still writes traffic",
    flat.filter((s) => s.sql.startsWith("INSERT INTO daily_traffic")).length, SITES.length);
  check("...and reports the keyword pull as skipped", result.gscOk, false);
  for (const table of ["daily_query_pages", "daily_keywords", "daily_pages", "daily_search_summary"]) {
    check(`...without deleting ${table}`,
      flat.some((s) => s.sql.includes(`DELETE FROM ${table} `)), false);
    check(`...or writing to ${table}`,
      flat.some((s) => s.sql.startsWith(`INSERT INTO ${table} `)), false);
  }
}

// ---- 3. Bing pull, as its OWN invocation -----------------------------------
// The whole point of runBingDaily/BING_CRON/`/run-bing` is that this pull never
// shares a statement stream (or a subrequest budget) with runDaily's. Assert
// that isolation directly: /run-bing's writes touch only the Bing tables, and
// /run's writes (part 1 above) never touch them either.
{
  const { result, flat } = await runBing({ BING_API_KEY: "stub-key" });
  check("the Bing run completed", Array.isArray(result.notes) && result.notes.length === 0, true);
  check("it pulled every SITES entry with a `bing` property", result.sites.length, BING_SITES.length);
  // The budget figure is per URL, because that is what spends subrequests: at 2
  // calls each, this invocation costs 2 x properties against its own limit.
  check("...and reports the property count, not the site count", result.properties, BING_URLS.length);
  check("...which is larger, because one site carries two Bing properties",
    BING_URLS.length > BING_SITES.length, true);
  check("the Bing pull stays inside one invocation's subrequest budget",
    BING_URLS.length * 2 <= SUBREQUEST_LIMIT, true);

  check("...and wrote a summary row per Bing site",
    flat.filter((s) => s.sql.startsWith("INSERT INTO daily_bing_summary")).length, BING_SITES.length);
  // Per SITE, not per URL: the two-property site's rows merge into the one row
  // per (date, host, query) the schema's primary key allows. A regression that
  // inserted per URL would collide on that key instead of summing.
  check("...and a keyword row for the one query the stub returned, per site",
    flat.filter((s) => s.sql.startsWith("INSERT INTO daily_bing_keywords")).length, BING_SITES.length);
  const multi = BING_SITES.find((s) => bingUrlsOf(s).length > 1);
  const mergedSummary = flat.find((s) => s.sql.startsWith("INSERT INTO daily_bing_summary") && s.binds[1] === multi.host);
  // The stub answers 5 clicks / 50 impressions per property, so the merged row
  // for a two-property site is 10 / 100 — added, with the rate recomputed.
  check("a two-property site's summary is the sum of its properties", mergedSummary.binds[2], 10);
  check("...impressions likewise", mergedSummary.binds[3], 100);
  check("...and CTR is recomputed from the totals", mergedSummary.binds[4], 10 / 100);

  // Same ordering discipline as the GSC tables in part 1, on a much smaller
  // stream — still worth asserting, because nothing else in the repo checks it.
  for (const table of ["daily_bing_summary", "daily_bing_keywords"]) {
    const hosts = new Set(flat.filter((s) => s.sql.includes(`DELETE FROM ${table} `)).map((s) => s.binds[1]));
    // Every Bing site (about to be rewritten) plus every opted-out site (rows
    // cleared, see below) — the delete set is deliberately wider than the write set.
    check(`${table} is deleted for every Bing site`, hosts.size, SITES.length);
    for (const host of hosts) {
      const deleteAt = flat.findIndex((s) => s.sql.includes(`DELETE FROM ${table} `) && s.binds[1] === host);
      const insertAt = flat.findIndex((s) => s.sql.startsWith(`INSERT INTO ${table} `) && s.binds[1] === host);
      if (insertAt === -1) continue;
      check(`${table}/${host}: the delete precedes the insert`, deleteAt >= 0 && deleteAt < insertAt, true);
    }
  }

  // A site that has opted out of Bing (no `bing` field) still gets today's rows
  // cleared, so a property removed from config.js stops showing on the card that
  // night rather than freezing its last pull in place.
  const optedOut = SITES.filter((s) => !bingUrlsOf(s).length);
  for (const table of ["daily_bing_summary", "daily_bing_keywords"]) {
    const deletedHosts = new Set(flat.filter((s) => s.sql.includes(`DELETE FROM ${table} `)).map((s) => s.binds[1]));
    check(`${table}: opted-out sites are cleared for today too`,
      optedOut.every((s) => deletedHosts.has(s.host)), true);
    check(`${table}: ...and never written for them`,
      flat.some((s) => s.sql.startsWith(`INSERT INTO ${table} `) && optedOut.some((o) => o.host === s.binds[1])), false);
  }

  // The isolation claim itself: this invocation never touches anything runDaily
  // owns, and vice versa (checked against part 1's `flat` would require closing
  // over it, so this instead asserts the Bing run's own statement list is
  // Bing-table-only).
  check("the Bing run touches no non-Bing table",
    flat.every((s) => /daily_bing_(summary|keywords)/.test(s.sql)), true);
}

// ---- 3b. A transient per-host Bing failure must not erase existing data ---
// Same fix as part 1b, for runBingDaily: each of daily_bing_summary/
// daily_bing_keywords used to get an unconditional DELETE before the fetch
// that feeds it ran, so a timeout or 5xx wiped that day's rows with nothing
// to replace them. The DELETE now runs only once at least one of that host's
// URL fetches for that table actually succeeded.
{
  // A single-URL site: with a multi-URL site (forum.objectivismonline.com has
  // two), failing just one URL still leaves the other succeeding, so summaryOk
  // stays true and the host writes normally — correct per "one URL failing
  // costs that URL's share of the site, not the site" above. This test wants
  // every URL for the host to fail, which for a single-URL site is the same
  // thing.
  const failing = BING_SITES.find((s) => bingUrlsOf(s).length === 1);
  const failingUrl = bingUrlsOf(failing)[0];
  failBing = { siteUrl: failingUrl, method: "summary" };
  const { result, flat } = await runBing({ BING_API_KEY: "stub-key" });
  failBing = null;

  check("the Bing run reports the failure", result.ok, false);
  check("daily_bing_summary is NOT deleted for the failed host (existing rows survive)",
    flat.some((s) => s.sql.includes("DELETE FROM daily_bing_summary ") && s.binds[1] === failing.host), false);
  check("...or written for it",
    flat.some((s) => s.sql.startsWith("INSERT INTO daily_bing_summary") && s.binds[1] === failing.host), false);
  // Keywords are an independent fetch — a summary-only failure must not take
  // them down too.
  check("...but daily_bing_keywords is still written for it (its own fetch succeeded)",
    flat.some((s) => s.sql.startsWith("INSERT INTO daily_bing_keywords") && s.binds[1] === failing.host), true);
  const otherHost = BING_SITES.find((s) => s.host !== failing.host)?.host;
  check("a different Bing site's summary is unaffected",
    otherHost != null && flat.some((s) => s.sql.startsWith("INSERT INTO daily_bing_summary") && s.binds[1] === otherHost),
    true);
}

// No key: the pull is skipped cleanly, same shape as the no-GSC-key case above.
{
  const { result, flat } = await runBing({});
  check("no BING_API_KEY: the run still completes", Array.isArray(result.notes), true);
  check("...reports itself not ok", result.ok, false);
  check("...and writes nothing", flat.length, 0);
}

globalThis.fetch = realFetch;

if (failures) {
  console.error(`\n${failures} write-path check(s) failed`);
  process.exit(1);
}
console.log("Write-path checks passed");
