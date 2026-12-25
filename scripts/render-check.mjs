import { mkdir, writeFile } from "node:fs/promises";
import { renderDashboard } from "../src/render.js";
import { registrableDomain } from "../src/config.js";
// Imported, never retyped: the footer prose that explains these rules is
// asserted against the constants themselves, so the two cannot drift.
import { BROWSER_LAG, BROWSER_LEAD, NEWEST_MIN_SHARE, EVIDENCE_DAYS, SEGMENT_MIN_VISITS, SEGMENT_DIRECT_SHARE } from "../src/bots.js";
import {
  SNIPPET_MAX_POSITION, RANK_MAX_POSITION, TARGET_POSITION, SNIPPET_CTR_RATIO,
  OPPORTUNITY_MIN_IMPRESSIONS, MIN_ACTIONABLE_CLICKS, POSITION_MIN_IMPRESSIONS,
  CANNIBAL_MIN_IMPRESSIONS, CANNIBAL_MIN_SHARE,
} from "../src/opportunities.js";

const today = new Date().toISOString();
const fixture = {
  date: "2026-07-16",
  start: "2026-07-10",
  coverageStart: "2026-07-10",
  previousStart: "2026-07-03",
  previousEnd: "2026-07-09",
  generatedAt: today,
  dataUpdatedAt: today,
  run: { run_at: today, ok: 1, note: "ok" },
  periodDays: 7,
  domain: null,
  sort: "traffic",
  allDomains: ["example.com", "davidveksler.freecapitalists.org", "davidveksler.com", "library.example"],
  // Ranked signals replace the old NOTABLE chips. Severity 1 and 2 are what the
  // "Today's actions" block renders, at most three of them; severity 3 is context
  // and must stay out of it.
  signals: [
    {
      severity: 1, kind: "likely-bot-spike", host: "wiki.example",
      headline: "wiki.example is up 180%, and it looks like a crawler rather than growth",
      evidence: "151 sessions (was 54), 90% direct, 1.0 pages/session, 89% of entrances on /wiki/Main_Page.",
      action: "Treat as crawler traffic, not growth: it is sending a current browser version, so the browser rule counts it.",
      href: "#site-wiki-example", recurrence: null,
    },
    {
      severity: 1, kind: "error-spike", host: "library.example",
      headline: "library.example error responses are 12.9% of requests",
      evidence: "2,514 responses ≥ 400 out of 19,506 requests, against a 4-day mean of 1.1%.",
      action: "Check the top failing paths below and fix or redirect them.",
      href: "#site-library-example", recurrence: null,
    },
    {
      severity: 2, kind: "malformed-urls", host: "davidveksler.freecapitalists.org",
      headline: "davidveksler.freecapitalists.org is serving 8 malformed URLs",
      evidence: "8 landing pages contain encoded markup or tag fragments, e.g. /category/austrian-economics/%3E%C3%97%3C/span%3E8%3C/span%3E.",
      action: "Fix the broken links generating these, then redirect or noindex the junk URLs.",
      href: "#site-davidveksler-freecapitalists-org", recurrence: null,
    },
    {
      severity: 2, kind: "snippet-gap", host: "example.com",
      headline: "example.com has 1 query ranking well but not clicked",
      evidence: "About 5.2 clicks a window are going elsewhere, led by \"high impression opportunity\" at position 8.4 on /guides/analytics with 0.0% CTR against roughly 3.7% expected there.",
      action: "Rewrite the title and meta description on /guides/analytics; the ranking is already there.",
      href: "#site-example-com", recurrence: null,
    },
    {
      severity: 3, kind: "traffic-rise", host: "partial.example",
      headline: "partial.example sessions rose 40%",
      evidence: "30 sessions, up 9 from 21.",
      action: "Check which referrer drove it before counting it as growth.",
      href: "#site-partial-example", recurrence: 2,
    },
  ],
  // Headline totals are RUM-only: the zone site's 1,059 zone visits and 19,506
  // requests are in totals.zone and nowhere else. Summed the old way these tiles
  // would read 2,359 sessions over 21,276 "pageviews" — 9.0 pages/session, an
  // artifact of dividing HTTP requests by RUM sessions.
  totals: { visits: 1300, views: 1770, pagesPerSession: 1770 / 1300, search: 260,
    domains: 6, rumDomains: 4, zoneDomains: 2, active: 4, previousVisits: 1000, delta: .3, searchShare: .2, daysAvailable: 7, previousDaysAvailable: 7,
    automatedVisits: 43659, automatedViews: 44178, previousAutomatedVisits: 3428, automatedShare: 43659 / (43659 + 1300),
    browsers: [{ browser: "Chrome", newest: 156, evidence: 1350 }, { browser: "ChromeMobile", newest: 156, evidence: 540 },
      { browser: "ChromeMobile", newest: 444, evidence: 40 }],
    countedSince: "2026-07-10",
    // The residual is `unattributed` and is rendered outside the bar; `internal`
    // is a real channel that used to fall into it.
    sourceMix: { direct: 700, search: 260, social: 80, referral: 60, internal: 120, unattributed: 80 },
    internalMeasured: true,
    zone: { visits: 1059, requests: 19506, bytes: 76658000000, sites: 1, hosts: ["library.example"] },
    gscClicks: 46, gscImpressions: 2200, gscCtr: .0209, gscPosition: 12.4, searchDataDomains: 2,
    // Median across queries clearing the impression floor, plus the position-mix
    // expectation the CTR tile is judged against (spec item 8).
    gscMedianPosition: 9.4, gscPositionQueries: 18, gscTop10Queries: 11,
    // The CTR comparator is stated over ONE population on both sides: the stored
    // top-query rows. The headline gscCtr above (2.09%) is the whole corpus and is
    // deliberately a different number, so a tile that mixed the two would show it.
    gscExpectedCtr: .059, gscSampleCtr: 41 / 900, gscSampleClicks: 41, gscSampleImpressions: 900,
    gscSampleQueries: 18, gscSampleShare: 900 / 2200,
    opportunities: 2, snippetOpportunities: 1, rankOpportunities: 1,
    // Bing's own median over its own stored query rows, printed beside Google's.
    bingMedianPosition: 4.0, bingPositionQueries: 5, bingTop10Queries: 4,
    // AI answer-engine referrals, grouped by engine (config.js AI_ANSWER_ENGINES).
    ai: { visits: 6, previousVisits: 3, delta: 1,
      engines: [{ engine: "ChatGPT", visits: 3 }, { engine: "Gemini", visits: 2 }, { engine: "Gemini Notebook", visits: 1 }],
      hosts: [{ host: "example.com", visits: 5 }, { host: "wiki.example", visits: 1 }] },
    // 14-day comparators. GSC ones are counted in SNAPSHOTS, not days: each
    // snapshot covers a rolling three-day window lagging two days, so consecutive
    // ones overlap and the ends of the range are named from gsc_window.
    trend: { window: 14, days: 14, visitsPerDay: 96.4, viewsPerDay: 131.2, searchPerDay: 19.6, aiPerDay: 0.5,
      gscSnapshots: 14, gscClicksPerSnapshot: 41.5, gscImpressionsPerSnapshot: 2050, gscCtr: .0202,
      gscWindowFirst: "2026-06-29–2026-07-01", gscWindowLast: "2026-07-12–2026-07-14", gscSeries: [] } },
  sites: [
    {
      host: "example.com", visits: 1100, views: 1500, previousVisits: 800, delta: .375,
      automatedVisits: 42000, automatedViews: 42350, previousAutomatedVisits: 0, measuredDays: 7, previousMeasuredDays: 7,
      pagesPerSession: 1.36, previousPagesPerSession: 1.2, pagesPerSessionDelta: .16,
      searchSummary: { clicks: 40, impressions: 1900, ctr: .0211, position: 7.5 },
      gscWindow: "2026-07-12–2026-07-14",
      // Bing's AvgClickPosition came back -1 on every row of a real 2026-08-27
      // pull, including rows with real clicks — Bing's own "not reported"
      // sentinel, not a rank. Fixtured here so a regression that renders it as
      // a literal -1.0 (instead of "—") fails this check. AvgImpressionPosition
      // was populated normally in that same pull, so it's a real number here.
      bingSummary: { clicks: 26, impressions: 839, ctr: .031 },
      bingKeywords: [
        { query: "starlink satellite schematic", clicks: 4, impressions: 1, avgClickPosition: -1, avgImpressionPosition: 1 },
      ],
      bingWindow: "2026-08-24",
      referrers: [
        { referrer: "(direct)", kind: "direct", visits: 700 },
        { referrer: "www.google.com", kind: "search", visits: 250 },
        { referrer: "www.reddit.com", kind: "social", visits: 80 },
        // An AI-answer-engine referrer: a per-row badge, not its own mix-bar
        // channel — see the AI_ANSWER_ENGINES note in config.js.
        { referrer: "chatgpt.com", kind: "ai", visits: 55 },
      ],
      // Matches the referrers above (ai folds into referral, same as
      // summarizeSources in index.js): 700+250+80+55 = 1085 attributed of 1100.
      sources: { direct: 700, search: 250, social: 80, referral: 55, internal: 0, unattributed: 15 },
      // One of each class plus one query that is already performing at its
      // position. Every badge must say which of the two problems it is: "rewrite
      // the title" and "the page ranks too deep to be seen" are not the same
      // instruction, and a bare "opportunity" badge told the reader neither.
      keywords: [
        // Badged rows carry the page they rank (item 17); "deep ranking query"
        // deliberately has none, the pre-pairs / truncated case.
        { query: "high impression opportunity", clicks: 0, impressions: 140, ctr: 0, position: 8.4,
          page: "https://example.com/guides/analytics", pageShare: 1, pageCount: 1 },
        { query: "deep ranking query", clicks: 0, impressions: 60, ctr: 0, position: 24, page: null, pageShare: null, pageCount: 0 },
        { query: "strong query", clicks: 12, impressions: 70, ctr: .171, position: 2.1,
          page: "https://example.com/", pageShare: 1, pageCount: 1 },
        // Below OPPORTUNITY_MIN_IMPRESSIONS: CTR is not a measurement here.
        { query: "one impression stray", clicks: 0, impressions: 3, ctr: 0, position: 11 },
      ],
      opportunities: {
        snippet: [{ query: "high impression opportunity", kind: "snippet", position: 8.4,
          impressions: 140, clicks: 0, ctr: 0, expectedCtr: .0371, lostClicks: 5.2,
          potentialClicks: null, score: 5.2, page: "https://example.com/guides/analytics", pageShare: 1, pageCount: 1 }],
        rank: [{ query: "deep ranking query", kind: "rank", position: 24, impressions: 60,
          clicks: 0, ctr: 0, expectedCtr: .0083, lostClicks: null, potentialClicks: 4.32, score: 4.32,
          page: "https://example.com/deep", pageShare: 1, pageCount: 1 }],
      },
      opportunityCount: 2, queryDenyPatterns: [],
      // Item 17: the same two classes regrouped by page, each in its own unit,
      // and one query split across two of the site's own pages.
      pageOpportunities: {
        snippet: [{ page: "https://example.com/guides/analytics", queries: 1, lostClicks: 5.2, topQuery: "high impression opportunity" }],
        rank: [{ page: "https://example.com/deep", queries: 1, potentialClicks: 4.32, topQuery: "deep ranking query" }],
      },
      cannibalized: [{ query: "split query", impressions: 120, pages: [
        { page: "https://example.com/guides/analytics", clicks: 2, impressions: 70, position: 6.1, share: 70 / 120 },
        { page: "https://example.com/guides/analytics-old", clicks: 0, impressions: 50, position: 9.3, share: 50 / 120 },
      ] }],
      pages: [
        { page: "https://example.com/guides/analytics", clicks: 14, impressions: 180, ctr: .078, position: 5.4 },
      ],
      cfPages: [
        { page: "/guides/analytics", visits: 260, views: 340 },
        { page: "/", visits: 190, views: 210 },
      ],
      spark: Array.from({ length: 14 }, (_, index) => ({
        date: `2026-07-${String(index + 3).padStart(2, "0")}`,
        visits: 90 + index * 4,
      })),
    },
    {
      host: "davidveksler.freecapitalists.org", visits: 200, views: 270, previousVisits: 200, delta: 0,
      automatedVisits: 0, automatedViews: 0, previousAutomatedVisits: 0, measuredDays: 7, previousMeasuredDays: 7,
      pagesPerSession: 1.35, previousPagesPerSession: 1.3, pagesPerSessionDelta: .05,
      searchSummary: { clicks: 6, impressions: 300, ctr: .02, position: 9.7 },
      gscWindow: null, referrers: [], keywords: [], pages: [], cfPages: [],
      sources: { direct: 0, search: 0, social: 0, referral: 0, internal: 0, unattributed: 200 },
      spark: [{ date: "2026-07-15", visits: 25 }, { date: "2026-07-16", visits: 30 }],
    },
    // A crawler on a current browser: 151 sessions from 54, flat, almost all
    // direct, almost all on one URL. The browser rule counts it; the card looks
    // like growth and the signal says otherwise.
    {
      host: "wiki.example", visits: 151, views: 151, previousVisits: 54, delta: 97 / 54,
      automatedVisits: 0, automatedViews: 0, previousAutomatedVisits: 0, measuredDays: 7, previousMeasuredDays: 7,
      pagesPerSession: 1, previousPagesPerSession: 1.4, pagesPerSessionDelta: -.4,
      searchSummary: null, gscWindow: null,
      referrers: [{ referrer: "(direct)", kind: "direct", visits: 136 }],
      sources: { direct: 136, search: 0, social: 0, referral: 0, internal: 0, unattributed: 15 },
      keywords: [], pages: [],
      cfPages: [{ page: "/wiki/Main_Page", visits: 134, views: 134 },
        { page: "/sitemap.xml.gz", visits: 10, views: 10 }],
      spark: [{ date: "2026-07-15", visits: 54 }, { date: "2026-07-16", visits: 151 }],
    },
    // A real but tiny move: 40 sessions from 27 is +48%, and 13 sessions. The
    // percentage is arithmetically true and editorially worthless, so the badge
    // shows the raw change instead. This is the whopaysforai.org "↑600%" case
    // (6 sessions to 7) that taught the eye to ignore the badge entirely.
    {
      host: "davidveksler.com", visits: 40, views: 82, previousVisits: 27, delta: 13 / 27,
      automatedVisits: 0, automatedViews: 0, previousAutomatedVisits: 0, measuredDays: 7, previousMeasuredDays: 7,
      pagesPerSession: 2.05, previousPagesPerSession: 2, pagesPerSessionDelta: .05,
      searchSummary: null, gscWindow: null,
      referrers: [], keywords: [], pages: [], cfPages: [],
      sources: { direct: 0, search: 0, social: 0, referral: 0, internal: 0, unattributed: 40 },
      spark: [{ date: "2026-07-15", visits: 27 }, { date: "2026-07-16", visits: 40 }],
    },
    // A site whose counting started inside the period: one counted night of
    // seven. The card must say so rather than compare a night with a week.
    {
      host: "partial.example", visits: 30, views: 42, previousVisits: 21, delta: null,
      automatedVisits: 1659, automatedViews: 1828, previousAutomatedVisits: 3428, measuredDays: 1, previousMeasuredDays: 0,
      pagesPerSession: 1.4, previousPagesPerSession: 0, pagesPerSessionDelta: null,
      searchSummary: { clicks: 3, impressions: 100, ctr: .03, position: 39.8 },
      gscWindow: "2026-07-12–2026-07-14",
      referrers: [{ referrer: "www.google.com", kind: "search", visits: 17 }, { referrer: "(direct)", kind: "direct", visits: 13 }],
      sources: { direct: 13, search: 17, social: 0, referral: 0, internal: 0, unattributed: 0 },
      keywords: [], pages: [], cfPages: [],
      spark: [{ date: "2026-07-15", visits: 24 }, { date: "2026-07-16", visits: 30 }],
    },
    // A zone-log host: a file index with no HTML page to fire the RUM beacon, so
    // its numbers are HTTP request counts. It must render below its own heading,
    // in its own units, and never claim a session count.
    {
      host: "library.example", measurement: "zone", zoneSourced: true,
      visits: 1059, views: 19506, bytes: 76658000000,
      previousVisits: 940, delta: .127,
      automatedVisits: 0, automatedViews: 0, previousAutomatedVisits: 0, measuredDays: 7, previousMeasuredDays: 7,
      pagesPerSession: 0, previousPagesPerSession: 0, pagesPerSessionDelta: null,
      searchSummary: null, gscWindow: null,
      referrers: [], keywords: [], pages: [],
      cfPages: [{ page: "/robots.txt", visits: 684, views: 612 }, { page: "/books/mises.pdf", visits: 141, views: 120 }],
      zoneCountries: [{ country: "US", visits: 620 }, { country: "DE", visits: 190 }],
      zoneStatuses: [{ status: 200, requests: 15200 }, { status: 404, requests: 1745 }],
      // Crawler accounting in place of the browser rule, which cannot run here.
      // Two lenses that overlap, so the card renders both and adds neither.
      zoneBots: {
        categories: [
          { category: "Archiver", requests: 936, visits: 60 },
          { category: "Search Engine Crawler", requests: 867, visits: 55 },
          { category: "AI Crawler", requests: 696, visits: 40 },
        ],
        verifiedRequests: 2499, verifiedVisits: 155,
        unverifiedRequests: 17007, unverifiedVisits: 904,
        totalRequests: 19506, totalVisits: 1059,
        verifiedShare: 2499 / 19506, measured: true,
      },
      zoneNonContent: {
        paths: [{ page: "/robots.txt", requests: 684 }],
        pathRequests: 684,
        errorStatuses: [{ status: 404, requests: 1745 }],
        errorRequests: 1745,
      },
      // Served from an R2 bucket (the real 2026-09-27 migration day's figures).
      zoneCache: { rows: [{ value: "dynamic", requests: 8357, bytes: 489894999 }, { value: "miss", requests: 877, bytes: 2805320624 },
        { value: "hit", requests: 91, bytes: 211002495 }], requests: 9325, bytes: 3506218118,
        hitRequests: 91, hitBytes: 211002495, hitShare: 91 / 9325, hitByteShare: 211002495 / 3506218118 },
      zoneMethods: [{ value: "HEAD", requests: 8274, bytes: 6868390 }, { value: "GET", requests: 1186, bytes: 3499594374 }],
      r2: {
        bucket: "example-library", measured: true,
        summary: { date: "2026-07-16", objectCount: 26139, payloadBytes: 162880512114, metadataBytes: 1839241,
          uploadCount: 0, iaObjectCount: 0, iaPayloadBytes: 0, storageAt: "2026-07-16T06:50:00Z",
          requests: 35189, responseBytes: 3758375321, classA: 26197, classB: 8990, classFree: 0, classUnlisted: 2,
          errors: 283, mtdClassA: 26191, mtdClassB: 9006, mtdStart: "2026-07-01" },
        previous: { date: "2026-07-15", objectCount: 26100 },
        history: [
          { date: "2026-07-15", objectCount: 26100, payloadBytes: 162000000000, requests: 500, classA: 1, classB: 499, responseBytes: 1e9, errors: 0 },
          { date: "2026-07-16", objectCount: 26139, payloadBytes: 162880512114, requests: 35189, classA: 26197, classB: 8990, responseBytes: 3758375321, errors: 283 },
        ],
        ops: [{ actionType: "PutObject", actionStatus: "success", opClass: "A", requests: 26135, responseBytes: 0, objectBytes: 163231697558 },
          { actionType: "GetObject", actionStatus: "userError", opClass: "B", requests: 280, responseBytes: 0, objectBytes: 0 },
          { actionType: "GetBucketSippyConfiguration", actionStatus: "success", opClass: "unlisted", requests: 1, responseBytes: 0, objectBytes: 0 }],
        objects: [{ object: "books/Ludwig von Mises/Human Action.pdf", requests: 5, responseBytes: 167161155 }],
        missing: [{ object: ".env", requests: 5 }, { object: "", requests: 21 }],
        statuses: [{ value: "200", requests: 34906, responseBytes: 3758375321 }, { value: "404", requests: 283, responseBytes: 0 }],
        regions: [{ value: "ENAM", requests: 679, responseBytes: 3758375321 }],
        cost: { gb: 162.88, billableGb: 152.88, storageUsd: 2.2932, classAUsd: 0, classBUsd: 0,
          classAFreeShare: .026191, classBFreeShare: .0009006, monthUsd: 2.2932 },
        pricing: { source: "https://developers.cloudflare.com/r2/pricing/", checked: "2026-09-27",
          storagePerGbMonth: 0.015, freeStorageGb: 10, freeClassA: 1000000, freeClassB: 10000000 },
      },
      sources: { direct: 0, search: 0, social: 0, referral: 0, other: 0 },
      spark: [{ date: "2026-07-15", visits: 940 }, { date: "2026-07-16", visits: 1059 }],
    },
    // A second zone host on a pre-migration deployment: daily_zone_bots does not
    // exist yet, so the verified lens has nothing in it. The card must still
    // render, must not print a confident zero, and must still show the other lens.
    {
      host: "files.example", measurement: "zone", zoneSourced: true,
      visits: 88, views: 940, bytes: 2_400_000_000,
      previousVisits: 0, delta: null,
      automatedVisits: 0, automatedViews: 0, previousAutomatedVisits: 0, measuredDays: 7, previousMeasuredDays: 7,
      pagesPerSession: 0, previousPagesPerSession: 0, pagesPerSessionDelta: null,
      searchSummary: null, gscWindow: null,
      referrers: [], keywords: [], pages: [],
      cfPages: [{ page: "/dl/handbook.epub", visits: 120, views: 20 }],
      zoneCountries: [], zoneStatuses: [],
      zoneBots: { categories: [], verifiedRequests: 0, verifiedVisits: 0,
        unverifiedRequests: 0, unverifiedVisits: 0, totalRequests: 0, totalVisits: 0,
        verifiedShare: 0, measured: false },
      zoneNonContent: { paths: [], pathRequests: 0, errorStatuses: [], errorRequests: 0 },
      // An R2 bucket configured but not pulled yet.
      r2: { bucket: "files-bucket", measured: false },
      sources: { direct: 0, search: 0, social: 0, referral: 0, other: 0 },
      spark: [{ date: "2026-07-15", visits: 80 }, { date: "2026-07-16", visits: 88 }],
    },
  ],
  forums: [
    {
      host: "forum.example", name: "Example Forum",
      usersCount: 59639, activeToday: 3, active7d: 3, active30d: 3,
      newToday: 0, new7d: 0, new30d: 0, postsToday: 0, postsCount: 398996, topicsCount: 26291,
      meanActiveToday: 2.4,
      spark: [{ date: "2026-07-15", visits: 2 }, { date: "2026-07-16", visits: 3 }],
      hasData: true,
    },
    // Newly added forum with no snapshot yet — the card must say so rather than
    // render a confident zero (same rule as the pre-migration zone card above).
    { host: "forum2.example", name: "Second Forum", usersCount: 0, activeToday: 0, active7d: 0,
      active30d: 0, newToday: 0, new7d: 0, new30d: 0, postsToday: 0, postsCount: 0, topicsCount: 0,
      meanActiveToday: 0, spark: [], hasData: false },
  ],
};

// Bing fields are optional per site in this fixture (added after most of the
// blocks above were written) — default them here rather than editing every
// site block, the same way loadDashboard always supplies them for real data.
fixture.sites = fixture.sites.map((s) => ({ bingSummary: null, bingKeywords: [], bingWindow: null, ...s }));
// `domain` is the grouping key loadDashboard puts on every row; defaulted here
// through the same function it uses rather than typed per site, so this fixture
// cannot drift into asserting a grouping the real page would not produce.
fixture.sites = fixture.sites.map((s) => ({ domain: registrableDomain(s.host), ...s }));

const html = renderDashboard(fixture);

// Bing's -1 "not reported" sentinel (see the fixture comment above) must never
// reach the page as a literal number — that reads as broken data, not absent
// data. bingPos() in render.js is what turns it into "—".
if (html.includes("click pos -1.0")) {
  throw new Error("Bing's -1 click-position sentinel rendered as a literal number instead of —");
}
if (!html.includes("click pos —")) {
  throw new Error("Bing keyword row with avgClickPosition: -1 did not render as —");
}
if (!html.includes("Top search queries (Bing)")) {
  throw new Error("Bing keyword panel did not render for a site with bingKeywords");
}

const required = [
  "Sessions</div>", "Search opportunities", "Top landing pages (all traffic)", "Top landing pages (Google Search)", "data-query=\"domain\"",
  "high impression opportunity", "Last successful pull",
  // "Today's actions": the top three severity-1/2 signals, each with headline,
  // evidence, an imperative action, and a link.
  "Today's actions", "Act today", "Look at it",
  "wiki.example is up 180%, and it looks like a crawler rather than growth",
  "89% of entrances on /wiki/Main_Page",
  "Treat as crawler traffic, not growth",
  "Open wiki.example &rarr;", `href="#site-wiki-example"`,
  "library.example error responses are 12.9% of requests",
  "davidveksler.freecapitalists.org is serving 8 malformed URLs",
  "Search clicks", "Search impressions",
  // Item: the estate-wide clicks/impressions tiles add Google + Bing together
  // (46 Google + 26 Bing = 72 clicks; 2200 Google + 839 Bing = 3039 impressions),
  // and say so — CTR/position stay Google-only right below since Bing has no
  // per-query position curve to fold into either.
  ">72<", ">3,039<", "(46 Google clicks + 26 Bing)", "(2,200 Google + 839 Bing)",
  // CTR and position share one tile. Headline CTR is Google + Bing whole-corpus
  // (72 / 3,039 = 2.4%); headline position is Google's median; each engine gets
  // its own line so neither median is pooled with the other.
  "Search CTR · position", "2.4%<span class=\"v-sep\">·</span>9.4",
  "<b>Google</b> 2.1% · pos 9.4 · 11/18 top-10", "<b>Bing</b> 3.1% · pos 4.0 · 4/5 top-10",
  // AI referrals tile: engine breakdown, top host, the floor caveat, a comparator.
  "AI referrals", "ChatGPT 3 · Gemini 2 · Gemini Notebook 1 · ", "top: example.com 5", ">a floor<",
  // Item 6: the panel is RUM-only, the residual is named and moved out of the bar.
  "Traffic sources (RUM sites only)",
  "<b>Unattributed: 80 sessions (6.2%)</b>",
  "only the top 50 referrers per\n        host-day are persisted",
  `<i class="internal"></i><span>Internal</span><strong>120</strong>`,
  // Item 7: two classes, each named on the badge, each with its own remedy in the
  // tooltip. Neither says the bare word "opportunity".
  `<span class="opportunity-tag snippet"`, `>snippet</span>`,
  `<span class="opportunity-tag rank"`, `>rank</span>`,
  "clicks a window lost to the snippet, not to the ranking",
  "too deep to be seen",
  // Item 8: comparators on every tile.
  "18 stored top queries, 11 of them in the top 10",
  "1 snippet · 1 rank",
  // Item 8, correction: both sides of the CTR comparator are the stored top-query
  // rows and the tile says so. The headline (2.1% here) is the whole corpus, a
  // visibly different number from the sample's 4.6%, because a top-query
  // expectation is not a verdict on the corpus.
  "top 18 queries: 4.6% vs ~5.9% expected · 41% of impr.",
  "14-day median 96/day", "186/day here",
  "14-snapshot mean 42", "Google mean 2.0%",
  "rolling windows 2026-06-29–2026-07-01 through 2026-07-12–2026-07-14",
  "consecutive snapshots overlap",
  // Item 6, correction 4: the two tiles used to read "12 / 12 with traffic" beside
  // "11 RUM sites" and contradict each other about how many sites exist.
  "4 RUM + 2 zone · 4 with traffic",
  "min-height:44px", "Use \" + target + \" color theme",
  "if (detail.classList.contains(\"detail\") && phone.matches) detail.removeAttribute(\"open\")",
  // Automated traffic must stay visible and named rather than silently dropped.
  "43,659 automated sessions not counted", "(97.1% of what\n    Cloudflare recorded)", "example.com (42,000)",
  "out-of-date browser versions", "Nothing is blocked.",
  "current browsers, 43,659 automated not counted",
  // Per card: what the rule set aside, and a period that reaches back before it.
  "+ 42,000 automated sessions not counted", "+ 1,659 automated sessions not counted · 1 of 7 days counted",
  // The footer explains the rule from its own constants and names last night's versions.
  "Sessions count current browsers only.", "(last night: Chrome 156, ChromeMobile 156, ChromeMobile 444)",
  "Counted this way from 2026-07-10",
  // Measurement classes are separated: the headline is RUM-only and the zone
  // host's request counts are reported beside it, in their own units.
  "Zone-log measurement", `class="card card--zone`, "4 RUM sites",
  "1.4 pages / session · RUM only",
  "19,506 requests · 1,059 zone visits · 71.4 GB",
  "Counted from zone HTTP request logs (no RUM tag on this site).",
  // Zone crawler accounting: two lenses, both rendered, neither summed, and no
  // human count claimed for a host where crawler share is unmeasurable.
  "Verified crawlers (a floor)",
  "&ge;&nbsp;2,499 requests", "&ge;&nbsp;155 zone visits",
  "Archiver <b>936</b> req · 60 vis",
  "not included and cannot be measured on this plan",
  "Non-content requests (a separate lens)",
  "Crawler-protocol and asset paths", "<b>684 requests</b>",
  "Error responses (status &ge; 400): <b>1,745 requests</b>",
  "The two lenses overlap and must not be added.",
  "This card reports no human count for library.example",
  // The pre-migration card renders without inventing a zero.
  "Verified-crawler figures appear after the next daily pull.",
  // Forum activity: its own section, its own card, sourced from about.json
  // rather than re-derived from the paginated admin user list.
  // Cards are grouped under a heading naming the registrable domain and the
  // group's total in its own class's unit — a subdomain heads up under its
  // domain, not its own host, and a zone group counts zone visits, not sessions.
  `id="domain-freecapitalists-org">freecapitalists.org<span class="tv-all">1 site &middot; 200 sessions`,
  `id="domain-library-example">library.example<span class="tv-all">1 site &middot; 1,059 zone visits`,
  "Cards are grouped by domain.",
  "Forum activity (Discourse)", "Example Forum",
  "https://forum.example/admin/users/list/active",
  "active users today", "14-day mean 2",
];
for (const marker of required) {
  if (!html.includes(marker)) throw new Error(`Rendered dashboard is missing: ${marker}`);
}
if (html.includes("Total visitors")) throw new Error("Legacy visitor terminology remains in the rendered dashboard");

// ---- Forum activity (Discourse) --------------------------------------------
// Its own section, below the zone-log section, never merged into either grid —
// active users and RUM/zone sessions are different quantities from different
// sources and must never share a card.
const forumSectionAt = html.indexOf("Forum activity (Discourse)");
if (forumSectionAt < 0) throw new Error("Forum activity section did not render");
if (html.indexOf("Zone-log measurement") > forumSectionAt) {
  throw new Error("Forum activity section must render below Zone-log measurement, never above it");
}
const forumBlock = html.slice(forumSectionAt);
// The forum sparkline reuses the site-card sparkline function but must relabel
// its unit — "sessions" is a Cloudflare RUM quantity this data never measured.
if (!forumBlock.includes("active users for forum.example")) {
  throw new Error("Forum sparkline must be labelled in active users, not sessions");
}
if (/\d-day sessions for forum/.test(forumBlock)) {
  throw new Error("Forum sparkline must not borrow the RUM sparkline's \"sessions\" label");
}
// A forum with no snapshot yet says so rather than rendering a confident zero
// (same rule the pre-migration zone card enforces above).
const secondForumAt = forumBlock.indexOf("Second Forum");
if (secondForumAt < 0) throw new Error("The no-data forum fixture did not render");
const secondForumCard = forumBlock.slice(secondForumAt, forumBlock.indexOf("</section>", secondForumAt));
if (!secondForumCard.includes("No snapshot yet")) {
  throw new Error("A forum with no stored snapshot must say so, not render a zero");
}

// ---- Traffic sources (spec item 6) ----------------------------------------
// "Other / unlisted" was the largest bucket on the page (1,060 of 2,012, 52.7%)
// and was never a class at all. It must not come back as a channel: not in the
// bar, not in the legend, not under that name anywhere.
const mixAt = html.indexOf(`class="source-overview"`);
const mixBlock = html.slice(mixAt, html.indexOf("</section>", mixAt));
if (mixBlock.includes("Other / unlisted") || /class="source-segment other"/.test(mixBlock)) {
  throw new Error("The unattributable residual must not render as a channel in the mix");
}
if (mixBlock.indexOf("Unattributed") < mixBlock.indexOf(`class="source-legend"`)) {
  throw new Error("Unattributed must render below the bar and legend, as a footnote");
}
if (!/class="source-note"/.test(mixBlock)) {
  throw new Error("The residual must render as a labelled footnote with its causes");
}
// `internal` is frozen into each stored row at write time, so a window reaching
// back before the change has no such row and the channel is ABSENT, not zero. A
// rendered "Internal 0 · 0.0%" would assert a measurement nobody took.
const historicalHtml = renderDashboard({
  ...fixture,
  totals: { ...fixture.totals, internalMeasured: false,
    sourceMix: { ...fixture.totals.sourceMix, internal: 0, unattributed: 200 } },
});
if (/<i class="internal"><\/i>/.test(historicalHtml)) {
  throw new Error("A window with no stored internal rows must omit the channel, not render a zero");
}
if (!historicalHtml.includes("were dropped rather than stored as an <i>internal</i> referral")) {
  throw new Error("With the internal channel absent, the residual note must name that as a cause");
}
if (!historicalHtml.includes("<b>Unattributed: 200 sessions (15.4%)</b>")) {
  throw new Error("The historical residual must still be quantified");
}
// The multi-day views are the ones that reach back over pre-change rows, so they
// are rendered too rather than trusting the 7-day fixture to cover it.
// A sampled night is said on the page, above the numbers, and only then.
const sampledHtml = renderDashboard({ ...fixture,
  totals: { ...fixture.totals, sampledNights: [{ date: "2026-07-13", interval: 10 }] } });
if (html.includes('class="sample-warning"')) throw new Error("exact nights must not carry the sampling warning");
if (!sampledHtml.includes('class="sample-warning"') || !sampledHtml.includes("is an estimate")) {
  throw new Error("a sampled night must be announced");
}

for (const periodDays of [1, 7, 30]) {
  const periodHtml = renderDashboard({ ...fixture, periodDays });
  if (!periodHtml.includes("Traffic sources (RUM sites only)")) {
    throw new Error(`The sources panel did not render at period=${periodDays}`);
  }
  if (periodHtml.includes("Other / unlisted")) {
    throw new Error(`The residual rendered as a channel at period=${periodDays}`);
  }
  // At 24h the tile value IS a daily figure, so the "N/day here" prefix would be
  // the same number twice; past that it is the period's own rate.
  const wantsPerDay = periodDays > 1;
  if (periodHtml.includes("/day here") !== wantsPerDay) {
    throw new Error(`period=${periodDays} rendered the wrong comparator form`);
  }
  if (!periodHtml.includes("14-day median 96/day")) {
    throw new Error(`period=${periodDays} lost its 14-day comparator`);
  }
}
// A fixture with no history yet must not print an empty comparator chip.
// Forum activity is read from its own table, on its own timeline, so "no
// history loaded" is spelled out for it too rather than left to carry over
// the traffic fixture's real 14-day mean.
const noTrendHtml = renderDashboard({
  ...fixture,
  totals: { ...fixture.totals,
    trend: { window: 14, days: 0, visitsPerDay: 0, viewsPerDay: 0, searchPerDay: 0, gscSnapshots: 0,
      gscClicksPerSnapshot: 0, gscImpressionsPerSnapshot: 0, gscCtr: 0,
      gscWindowFirst: null, gscWindowLast: null, gscSeries: [] } },
  forums: fixture.forums.map((f) => ({ ...f, hasData: false, meanActiveToday: 0, spark: [] })),
});
// Every comparator chip is a <span class="cmp">; the opportunity link is an
// <a class="cmp"> and is not a comparator.
if (noTrendHtml.includes(`<span class="cmp"`)) {
  throw new Error("With no history loaded the comparators must be absent, not rendered as zero");
}
if (!html.includes(`<span class="cmp"`)) {
  throw new Error("The comparator chips did not render on the normal fixture");
}

// ---- The CTR comparator names its population (spec item 8, correction) -----
// The expectation can only be computed over the stored top-query rows, so the
// actual it is compared against must be those same rows. A bare
// "expected ~N% at this position mix" beside a whole-corpus CTR is the bug.
if (/expected ~[\d.]+% at this position mix/.test(html)) {
  throw new Error("The CTR expectation renders without naming the population it covers");
}
// A sample covering a sliver of the corpus says so in the tile, not only in a
// tooltip nobody hovers.
const thinHtml = renderDashboard({
  ...fixture,
  totals: { ...fixture.totals,
    gscSampleImpressions: 200, gscSampleShare: 200 / 2200 },
});
if (!thinHtml.includes("9% of impr. · thin sample")) {
  throw new Error("A CTR comparator drawn from 9% of impressions did not declare itself thin");
}
if (html.includes("thin sample")) {
  throw new Error("A comparator covering 41% of impressions was labelled thin");
}
// Per-site query counts stopped being uniform when the stored-keyword cap went
// from 25 to KEYWORD_ROW_LIMIT: a site may store 40 queries or 500, so the
// sample count on this tile is now a four-figure number across the estate and the
// copy has to survive both the comma and the size. This is also what the raised
// cap is FOR — at high coverage the thin-sample label stops rendering on its own,
// because THIN_SAMPLE_SHARE was never the thing that needed changing.
const wideHtml = renderDashboard({
  ...fixture,
  totals: { ...fixture.totals,
    gscSampleQueries: 1842, gscSampleClicks: 214, gscSampleCtr: 214 / 47_300,
    gscSampleImpressions: 47_300, gscSampleShare: 47_300 / 58_832, gscImpressions: 58_832,
    gscPositionQueries: 968, gscTop10Queries: 121 },
});
if (!wideHtml.includes("top 1,842 queries:")) {
  throw new Error("The CTR tile's sample count did not render at estate scale");
}
if (!wideHtml.includes("121/968 top-10")) {
  throw new Error("The position tile's subtitle did not render at estate scale");
}
if (wideHtml.includes("thin sample")) {
  throw new Error("A comparator covering 80% of impressions was still labelled thin");
}

// ---- Opportunity classes (spec item 7) ------------------------------------
// Every badge names its class. A bare "opportunity" told the reader that
// something was wrong and nothing about which of two unrelated fixes applies.
if (/>opportunity<\/span>/.test(html)) {
  throw new Error("A bare `opportunity` badge remains; every badge must read snippet or rank");
}
const badges = html.match(/class="opportunity-tag[^"]*"[^>]*>([a-z]+)</g) || [];
if (!badges.length) throw new Error("No opportunity badges rendered at all");
for (const badge of badges) {
  if (!/>(snippet|rank)</.test(badge)) {
    throw new Error(`An opportunity badge reads something other than snippet/rank: ${badge}`);
  }
}
// A query already earning its position's CTR, and one with too few impressions
// for CTR to be a measurement, both stay unbadged.
const keywordPanelAt = html.indexOf("Search opportunities");
const keywordPanel = html.slice(keywordPanelAt, html.indexOf("</section>", keywordPanelAt));
for (const query of ["strong query", "one impression stray"]) {
  const rowAt = keywordPanel.indexOf(query);
  if (rowAt < 0) throw new Error(`${query} did not render in the query list`);
  const row = keywordPanel.slice(rowAt, keywordPanel.indexOf("</li>", rowAt));
  if (row.includes("opportunity-tag")) {
    throw new Error(`${query} must not be badged: it is performing at its position`);
  }
}
// The two remedies are different sentences, and the badge tooltip carries the one
// that applies.
if (!keywordPanel.includes("Rewrite the title and meta description.")) {
  throw new Error("A snippet badge must carry the snippet remedy");
}
if (!keywordPanel.includes("Strengthen the page and link to it.")) {
  throw new Error("A rank badge must carry the ranking remedy");
}

// ---- Item 17: the page beside the badge, the per-page lists, the split list --
// A badged row names the page it ranks; an unbadged row does not (it has no
// action to point at), and a badged row with no stored pair shows no page rather
// than a guessed one.
const badgedRowAt = keywordPanel.indexOf("high impression opportunity");
const badgedRow = keywordPanel.slice(badgedRowAt, keywordPanel.indexOf("</li>", badgedRowAt));
if (!badgedRow.includes('class="query-page"') || !badgedRow.includes(">/guides/analytics<")) {
  throw new Error("A badged query row must name the page it ranks");
}
const strongRowAt = keywordPanel.indexOf("strong query");
const strongRow = keywordPanel.slice(strongRowAt, keywordPanel.indexOf("</li>", strongRowAt));
if (strongRow.includes('class="query-page"')) {
  throw new Error("An unbadged query row must not carry a page link: it has no action");
}
const deepRowAt = keywordPanel.indexOf("deep ranking query");
const deepRow = keywordPanel.slice(deepRowAt, keywordPanel.indexOf("</li>", deepRowAt));
if (deepRow.includes('class="query-page"')) {
  throw new Error("A badged row with no stored pair must show no page rather than a guessed one");
}
// (The action text naming the page is a signals.js concern, asserted in
// dashboard-check.mjs 12b; this fixture's snippet-gap signal ranks fourth and
// the actions block renders three, so it is not on this page.)
// Pages to fix: both class headings, each in its own unit, labelled by population.
const pagesToFixAt = html.indexOf("Pages to fix");
if (pagesToFixAt < 0) throw new Error("The Pages to fix panel did not render");
const pagesToFix = html.slice(pagesToFixAt, html.indexOf("</section>", pagesToFixAt));
for (const needle of ["over stored queries", "Rewrite the snippet", "Strengthen and link",
  "clicks a window recoverable", "clicks a window out of reach", ">/guides/analytics<", ">/deep<", "~5.2", "~4.3"]) {
  if (!pagesToFix.includes(needle)) throw new Error(`Pages to fix is missing "${needle}"`);
}
if (/9\.5|clicks a window total|combined/.test(pagesToFix)) {
  throw new Error("Pages to fix must never add lost and potential clicks together");
}
// The two populations never share a line: the Pages to fix panel and the Top
// landing pages (Google Search) panel are separate sections, and the latter is
// not labelled "over stored queries".
const googlePagesAt = html.indexOf("Top landing pages (Google Search)");
const googlePages = html.slice(googlePagesAt, html.indexOf("</section>", googlePagesAt));
if (googlePages.includes("over stored queries") || googlePages.includes("clicks a window")) {
  throw new Error("Top landing pages (Google Search) must not carry a stored-queries figure");
}
// Split queries.
const splitAt = html.indexOf("Split queries");
if (splitAt < 0) throw new Error("The Split queries panel did not render");
const split = html.slice(splitAt, html.indexOf("</section>", splitAt));
for (const needle of ["split query", ">/guides/analytics<", ">/guides/analytics-old<", "58%", "42%", "120 imp", "over stored queries"]) {
  if (!split.includes(needle)) throw new Error(`Split queries is missing "${needle}"`);
}

// ---- Footer prose, interpolated from src/opportunities.js ------------------
// Computed here from the same imports, never typed, so changing a threshold
// fails this check until the prose follows (the same discipline the flood
// thresholds are held to below).
const opportunityProse = `A <b>snippet</b> gap is a query at position ${SNIPPET_MAX_POSITION} or better ` +
  `taking under ${(SNIPPET_CTR_RATIO * 100).toFixed(0)}% of the click-through its rank would ordinarily deliver`;
if (!html.includes(opportunityProse)) {
  throw new Error(`Footer snippet-class prose does not match src/opportunities.js: expected "${opportunityProse}"`);
}
const splitProse = `A <b>split query</b> is one with at least ${CANNIBAL_MIN_IMPRESSIONS} stored impressions where two or more ` +
  `of the site's own pages each hold at least ${(CANNIBAL_MIN_SHARE * 100).toFixed(0)}% of them`;
if (!html.includes(splitProse)) {
  throw new Error(`Footer split-query prose does not match src/opportunities.js: expected "${splitProse}"`);
}
const rankProse = `A <b>rank</b> gap is a query between position ${SNIPPET_MAX_POSITION} and ${RANK_MAX_POSITION}`;
if (!html.includes(rankProse)) {
  throw new Error(`Footer rank-class prose does not match src/opportunities.js: expected "${rankProse}"`);
}
for (const prose of [
  `what the query would earn at position ${TARGET_POSITION}`,
  `at least ${OPPORTUNITY_MIN_IMPRESSIONS} impressions and at least ${MIN_ACTIONABLE_CLICKS} clicks of gain`,
  `at least ${POSITION_MIN_IMPRESSIONS} impressions, not a mean`,
]) {
  if (!html.includes(prose)) {
    throw new Error(`Footer prose does not match the exported constants: expected "${prose}"`);
  }
}
// The GSC rolling-window caveat, and the sourcing of the CTR curve, are both
// claims the page has to make out loud rather than leaving to the reader.
for (const prose of [
  "GSC figures are a rolling window, not a daily series",
  "consecutive snapshots overlap by two days out of three",
  "SISTRIX 2020 CTR study",
  "it is a comparator and never a target",
  "Internal</b> is sessions arriving from one of a site's own hostnames",
  "it cannot be backfilled",
]) {
  if (!html.includes(prose)) throw new Error(`Footer is missing the required caveat: "${prose}"`);
}

// ---- AI-answer-engine referrer badge ---------------------------------------
// A per-row badge on the referrer list, not a mix-bar channel or a KPI tile —
// see the AI_ANSWER_ENGINES note in config.js for why. Just confirm it renders
// with its own tag class and label, same as the other referrer kinds.
if (!html.includes("chatgpt.com")) throw new Error("The ai-kind referrer row is missing from the rendered card");
if (!/class="tag ai"[^>]*>AI</.test(html)) {
  throw new Error("The ai-kind referrer must render with a \"tag ai\" class and an AI label");
}

// ---- "Today's actions" (spec item 5) --------------------------------------
// The block is the first thing in <main>, above the KPI tiles: it is the answer
// to "what do I do", and the tiles are the answer to "what happened".
const actionsAt = html.indexOf(`class="actions"`);
if (actionsAt < 0 || actionsAt > html.indexOf(`class="totals"`)) {
  throw new Error("Today's actions must render above the KPI tiles");
}
const actionsBlockHtml = html.slice(actionsAt, html.indexOf("</section>", actionsAt));
// At most three, and only severity 1 and 2. Severity 3 is context for the card,
// not an instruction — a context note must not displace a
// real finding from a three-slot list.
if ((actionsBlockHtml.match(/<li class="action /g) || []).length !== 3) {
  throw new Error("Today's actions must render exactly the top three severity-1/2 signals");
}
if (actionsBlockHtml.includes("partial.example sessions rose 40%")) {
  throw new Error("A severity-3 signal must not appear in Today's actions");
}
if (actionsBlockHtml.includes("example.com has 1 query ranking well but not clicked")) {
  throw new Error("Today's actions is capped at three; the fourth signal leaked in");
}
// Every rendered action carries all four parts. A headline with no action is the
// old NOTABLE list with better typography.
for (const part of ["action-head", "action-why", "action-do"]) {
  if (!actionsBlockHtml.includes(part)) {
    throw new Error(`An action row is missing its ${part}`);
  }
}
// Links must land on anchors the page actually renders.
for (const anchor of actionsBlockHtml.match(/href="#site-[a-z0-9-]+"/g) || []) {
  const id = anchor.slice(7, -1);
  if (!html.includes(`id="${id}"`)) {
    throw new Error(`Today's actions links at #${id}, which no card carries`);
  }
}

// Recurrence renders when the engine can populate it honestly, and is silent
// otherwise — spec item 11 owns filling it in for the remaining rules, and this
// keeps the slot it lands in wired up.
const repeatHtml = renderDashboard({
  ...fixture,
  signals: fixture.signals.map((s, i) => (i === 0 ? { ...s, recurrence: 3 } : s)),
});
if (!repeatHtml.includes("3 days running")) {
  throw new Error("A signal carrying a recurrence must render it");
}
if (html.includes("days running")) {
  throw new Error("A signal with recurrence null must render no recurrence text");
}

// With no signals at all the block still renders, and says so. An empty
// container is indistinguishable from the block failing to render.
const quietHtml = renderDashboard({ ...fixture, signals: [] });
if (!quietHtml.includes("Nothing needs attention today.")) {
  throw new Error("With no signals the actions block must say so, not render empty");
}
if (quietHtml.includes(`<li class="action `)) {
  throw new Error("An empty signal list must not render action rows");
}
// ...and with only severity-3 signals, which are context rather than instructions.
const contextOnlyHtml = renderDashboard({ ...fixture, signals: fixture.signals.filter((s) => s.severity === 3) });
if (!contextOnlyHtml.includes("Nothing needs attention today.")) {
  throw new Error("Severity-3-only signals must still read as nothing to act on");
}

// An estate-wide signal (item 12's stale-pipeline family) has host: null and no
// card to anchor to — it must render without throwing and without a card-anchor
// href, pointing at /health instead.
const pipelineSignal = {
  severity: 1, kind: "stale-pipeline", host: null,
  headline: "The main data pipeline looks stale",
  evidence: "Last run 2026-07-10T13:00:00Z (ok): ok.",
  action: "Check /health and wrangler tail for what's failing.",
  href: "/health", recurrence: null,
};
const pipelineHtml = renderDashboard({ ...fixture, signals: [pipelineSignal, ...fixture.signals] });
const pipelineActionsAt = pipelineHtml.indexOf(`class="actions"`);
const pipelineActionsHtml = pipelineHtml.slice(pipelineActionsAt, pipelineHtml.indexOf("</section>", pipelineActionsAt));
if (!pipelineActionsHtml.includes("The main data pipeline looks stale")) {
  throw new Error("An estate-wide signal must still render in Today's actions");
}
if (/href="#site-[a-z0-9-]*null/i.test(pipelineActionsHtml) || pipelineActionsHtml.includes("Open null")) {
  throw new Error("An estate-wide (host: null) signal must not render a card-anchor link or \"Open null\"");
}
if (!pipelineActionsHtml.includes(`href="/health"`)) {
  throw new Error("An estate-wide signal must link at /health, not a card anchor");
}

// ---- Absolute-change floor on the delta badge (spec item 4) ---------------
// 40 sessions from 27 is +48%, an absolute change of 13. The percentage is real
// and the movement is not, so the badge shows the raw change, muted.
const smallCardAt = html.indexOf(`id="site-davidveksler-com"`);
if (smallCardAt < 0) throw new Error("The small-change fixture card did not render");
const smallCard = html.slice(smallCardAt, html.indexOf("</section>", smallCardAt));
if (!/class="delta small"/.test(smallCard) || !smallCard.includes("+13")) {
  throw new Error("A change below the absolute floor must render as ±n, muted");
}
if (/class="delta up"[^>]*>↑ 48%/.test(smallCard) || smallCard.includes("↑ 48%<")) {
  throw new Error("A change below the absolute floor must not render as a percentage");
}
// ...while a real move keeps its percentage, in the same badge, at full weight.
const bigCardAt = html.indexOf(`id="site-example-com"`);
const bigCard = html.slice(bigCardAt, html.indexOf("</section>", bigCardAt));
if (!bigCard.includes(`class="delta up">↑ 38%`)) {
  throw new Error("A change above the absolute floor must still render as a percentage");
}

// Zone cards live below the "Zone-log measurement" heading, never above it and
// never interleaved with the RUM grid. Anchored on the card markup, not the
// class name, which also appears in the stylesheet above the heading.
const zoneCardAt = html.indexOf(`class="card card--zone`);
if (html.indexOf("Zone-log measurement") > zoneCardAt) {
  throw new Error("Zone cards must render below the Zone-log measurement heading");
}
// ...and nothing inside a zone card may call a request count a human session.
const zoneBlock = html.slice(zoneCardAt, html.indexOf("</main>", zoneCardAt));
if (/class="lbl">(?:human )?sessions/.test(zoneBlock)) {
  throw new Error("A zone-sourced card must never label its numbers as sessions");
}
// ...nor invent one under any other name. The verified-bot floor covers 12.8% of
// this fixture's requests; the remaining 87.2% is readers and unlabelled crawlers
// mixed together, and nothing on the card may present a slice of it as an audience.
for (const claim of [/human (?:requests|visits|traffic)/i, /likely human/i, /estimated (?:human|crawler)/i]) {
  if (claim.test(zoneBlock)) {
    throw new Error(`A zone-sourced card must not assert a human figure: matched ${claim}`);
  }
}
// Both lenses appear on the measured zone card, and the overlap warning appears
// with them — a combined total would double-count a crawler that fetched robots.txt.
const measuredCard = zoneBlock.slice(0, zoneBlock.indexOf("files.example"));
for (const marker of ["Verified crawlers (a floor)", "Non-content requests (a separate lens)",
  "must not be added"]) {
  if (!measuredCard.includes(marker)) {
    throw new Error(`Zone crawler accounting is missing from the card: ${marker}`);
  }
}
// The pre-migration card renders, and reports the lens as unmeasured instead of
// printing a floor of zero that would read as "no crawlers here".
const preMigrationCard = zoneBlock.slice(zoneBlock.indexOf("files.example"));
if (!preMigrationCard.includes("Verified-crawler figures appear after the next daily pull.")) {
  throw new Error("A zone card with no daily_zone_bots rows must say so, not render a zero floor");
}
if (/&ge;&nbsp;0 requests/.test(preMigrationCard)) {
  throw new Error("A zone card with no verified-bot data must not render a zero floor");
}

// The R2 panel: storage, billing classes, the cost estimate with its source, the
// population warning, and links to objects that survive spaces in their keys.
for (const marker of ["Cloudflare R2 bucket · example-library", "26,139", "objects stored", "+39", "162.9 GB", "$0.015/GB-month",
  "~$2.29/month", "developers.cloudflare.com/r2/pricing", "not a bill", "do not add up",
  "R2 operations by type", "class A", "unlisted", "Edge cache (zone log)", "1.0%",
  "https://library.example/books/Ludwig%20von%20Mises/Human%20Action.pdf",
  "Eastern North America (ENAM)", "R2 bucket by night", "HTTP methods",
  "Keys requested but not in the bucket", "(bucket root)"]) {
  if (!measuredCard.includes(marker)) throw new Error(`R2 panel is missing: ${marker}`);
}
// A bucket that has not been pulled yet says so rather than printing zeros.
if (!preMigrationCard.includes("Bucket analytics appear after the next nightly pull.")) {
  throw new Error("An unpulled R2 bucket must say so, not render a bucket of zeros");
}
if (preMigrationCard.includes("R2 operations by type")) {
  throw new Error("An unpulled R2 bucket must not render an empty operations table");
}

// Footer prose is interpolated from the browser rule's own constants. Computed
// here from the same imports, never typed, so changing a threshold in bots.js
// fails this check until the prose follows.
const ruleProse = `no more than ${BROWSER_LAG} behind (or ${BROWSER_LEAD} ahead of) the newest version real visitors use, ` +
  `where "newest" is the highest version holding at least ${(NEWEST_MIN_SHARE * 100).toFixed(0)}% of that browser's ` +
  `referred sessions over the last ${EVIDENCE_DAYS} days`;
const segmentProse = `sending at least ${SEGMENT_MIN_VISITS.toLocaleString("en-US")} sessions in a night, ` +
  `${(SEGMENT_DIRECT_SHARE * 100).toFixed(0)}% or more of them with no referrer`;
if (!html.includes(segmentProse)) {
  throw new Error(`Footer direct-only-segment prose does not match src/bots.js: expected "${segmentProse}"`);
}
if (!html.includes(ruleProse)) {
  throw new Error(`Footer browser-rule prose does not match src/bots.js: expected "${ruleProse}"`);
}
// None of the old flood vocabulary may survive on the page.
for (const stale of ["flooded", "crawler flood", "&sim;&nbsp;", `class="spread"`, "Human vs crawler", "spark-flood",
  "not separable", "ratio estimate"]) {
  if (html.includes(stale)) throw new Error(`Old flood-era wording is still on the page: ${stale}`);
}
// A site with nothing set aside must not sprout an empty callout: exactly the
// two fixture sites with automated traffic carry one.
if (html.split(`class="crawler-row"`).length - 1 !== 2) {
  throw new Error("The automated-traffic line should render for exactly the two fixture sites that have some");
}

// Phone layout. A bare `1fr` KPI track cannot shrink below its nowrap comparator
// pill, which once made the whole page 472px wide on a 375px screen.
if (/\.totals\{[^}]*repeat\(\d,1fr\)/.test(html)) {
  throw new Error("KPI grid tracks must be minmax(0,1fr) or the page scrolls sideways on phones");
}
// Sections folded on a phone have no visible toggle above 560px, so widening must reopen them.
if (!html.includes('if (!phone.matches) document.querySelectorAll("details.detail")')) {
  throw new Error("Folded detail sections must reopen when the screen widens past 560px");
}
// Every foldable section needs the label the toggle script writes to.
const foldable = html.match(/<details class="(?:detail|insights)[ "]/g) || [];
if (foldable.length !== (html.match(/<span class="summary-action">/g) || []).length) {
  throw new Error("A foldable section is missing its .summary-action label");
}

if (process.argv.includes("--write")) {
  await mkdir(".preview", { recursive: true });
  await writeFile(".preview/dashboard.html", html, "utf8");
  console.log("Preview written to .preview/dashboard.html");
} else {
  console.log("Render checks passed");
}
