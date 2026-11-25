-- stats-dashboard D1 schema
-- Apply with:  npm run schema   (or via the Cloudflare D1 console)

CREATE TABLE IF NOT EXISTS daily_traffic (
  date   TEXT NOT NULL,              -- UTC date the 24h window ended
  host   TEXT NOT NULL,
  visits INTEGER NOT NULL DEFAULT 0, -- Cloudflare Web Analytics sessions (or zone-log visits, see config.js trafficSource)
  views  INTEGER NOT NULL DEFAULT 0, -- pageviews (or total requests, for zone-sourced hosts)
  bytes  INTEGER NOT NULL DEFAULT 0, -- edge response bytes; only populated for zone-sourced hosts
  PRIMARY KEY (date, host)
);

CREATE TABLE IF NOT EXISTS daily_referrers (
  date     TEXT NOT NULL,
  host     TEXT NOT NULL,
  referrer TEXT NOT NULL,            -- refererHost, or '(direct)'
  kind     TEXT NOT NULL DEFAULT 'ref', -- search|direct|social|ref
  visits   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, host, referrer)
);

CREATE TABLE IF NOT EXISTS daily_keywords (
  date        TEXT NOT NULL,         -- snapshot date (matches daily_traffic)
  host        TEXT NOT NULL,
  query       TEXT NOT NULL,
  clicks      INTEGER NOT NULL DEFAULT 0,
  impressions INTEGER NOT NULL DEFAULT 0,
  position    REAL NOT NULL DEFAULT 0,
  gsc_window  TEXT,                  -- the actual GSC date range pulled
  PRIMARY KEY (date, host, query)
);

CREATE TABLE IF NOT EXISTS daily_pages (
  date        TEXT NOT NULL,         -- snapshot date (matches daily_traffic)
  host        TEXT NOT NULL,
  page        TEXT NOT NULL,
  clicks      INTEGER NOT NULL DEFAULT 0,
  impressions INTEGER NOT NULL DEFAULT 0,
  ctr         REAL NOT NULL DEFAULT 0,
  position    REAL NOT NULL DEFAULT 0,
  gsc_window  TEXT,
  PRIMARY KEY (date, host, page)
);

-- Landing pages from Cloudflare Web Analytics (RUM), covering every referrer
-- (search, social, direct, etc.), unlike daily_pages which is Search-Console-only.
CREATE TABLE IF NOT EXISTS daily_cf_pages (
  date   TEXT NOT NULL,              -- UTC date the 24h window ended (matches daily_traffic)
  host   TEXT NOT NULL,
  page   TEXT NOT NULL,              -- requestPath, e.g. "/foo"
  visits INTEGER NOT NULL DEFAULT 0, -- sessions that entered on this path
  views  INTEGER NOT NULL DEFAULT 0, -- pageviews of this path
  PRIMARY KEY (date, host, page)
);

-- One row per (query, page) pair from the nightly pair pull (spec item 17):
-- which page ranks for which query. daily_keywords is DERIVED from these rows
-- (summed per query; exact when the pull is untruncated, and the same
-- population, since both omit Google's anonymized queries). daily_pages is NOT
-- derived from them and must not be: a page-dimension pull includes the
-- anonymized-query traffic in each page's totals, so a per-page sum over these
-- rows is a different population from a daily_pages row for the same page.
CREATE TABLE IF NOT EXISTS daily_query_pages (
  date        TEXT NOT NULL,         -- snapshot date (matches daily_keywords)
  host        TEXT NOT NULL,
  query       TEXT NOT NULL,
  page        TEXT NOT NULL,         -- full URL as GSC returns it, same as daily_pages.page
  clicks      INTEGER NOT NULL DEFAULT 0,
  impressions INTEGER NOT NULL DEFAULT 0,
  position    REAL NOT NULL DEFAULT 0,
  gsc_window  TEXT,
  PRIMARY KEY (date, host, query, page)
);

CREATE TABLE IF NOT EXISTS daily_search_summary (
  date        TEXT NOT NULL,         -- snapshot date (matches daily_traffic)
  host        TEXT NOT NULL,
  clicks      INTEGER NOT NULL DEFAULT 0,
  impressions INTEGER NOT NULL DEFAULT 0,
  ctr         REAL NOT NULL DEFAULT 0,
  position    REAL NOT NULL DEFAULT 0,
  gsc_window  TEXT,
  PRIMARY KEY (date, host)
);

-- Zone-log traffic detail (hosts with trafficSource: "zone" in config.js —
-- file hosts with no RUM beacon). Free-plan httpRequestsAdaptiveGroups has no
-- referrer dimension, so country and status code stand in for the referrer
-- and search-console panels that hosts with real GSC properties get instead.
CREATE TABLE IF NOT EXISTS daily_zone_countries (
  date    TEXT NOT NULL,
  host    TEXT NOT NULL,
  country TEXT NOT NULL,
  visits  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, host, country)
);

CREATE TABLE IF NOT EXISTS daily_zone_status (
  date     TEXT NOT NULL,
  host     TEXT NOT NULL,
  status   INTEGER NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, host, status)
);

-- Verified-crawler breakdown for zone-sourced hosts, from the
-- verifiedBotCategory dimension. Cloudflare labels only the bots it
-- cryptographically verifies, so these rows are a FLOOR on crawler volume, never
-- a bot/human split: everything unverified lands in the single '(unverified)'
-- row, which mixes real people with unverified and spoofing crawlers and cannot
-- be separated further (botScore is plan-gated on this zone). Nothing derives a
-- human count from this table.
-- RUM sessions the browser rules set aside as automated (see src/bots.js), one
-- row per RUM host per night. Its existence also marks that night's
-- daily_traffic/daily_referrers/daily_cf_pages rows as counted under the rules:
-- RUM rows from before 2026-10-29 hold raw totals, crawlers included, and the
-- dashboard reads no RUM row without a marker.
CREATE TABLE IF NOT EXISTS daily_rum_filter (
  date             TEXT NOT NULL,
  host             TEXT NOT NULL,
  automated_visits INTEGER NOT NULL DEFAULT 0,
  automated_views  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, host)
);

-- The newest version per browser series each night's rule counted from.
CREATE TABLE IF NOT EXISTS daily_browser_current (
  date     TEXT NOT NULL,
  browser  TEXT NOT NULL,             -- Cloudflare's userAgentBrowser, e.g. 'Chrome', 'MobileSafari'
  newest   INTEGER NOT NULL,          -- major version; one family can carry two series
  evidence INTEGER NOT NULL DEFAULT 0, -- referred sessions behind it, over EVIDENCE_DAYS
  PRIMARY KEY (date, browser, newest)
);

CREATE TABLE IF NOT EXISTS daily_zone_bots (
  date     TEXT NOT NULL,
  host     TEXT NOT NULL,
  category TEXT NOT NULL,             -- e.g. 'AI Crawler', 'Archiver', or '(unverified)'
  requests INTEGER NOT NULL DEFAULT 0,
  visits   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, host, category)
);

-- Small closed zone-log dimensions as (dim, value) rows: 'cache' (cacheStatus:
-- hit, miss, expired, dynamic, ...) and 'method' (GET, HEAD, ...).
CREATE TABLE IF NOT EXISTS daily_zone_dims (
  date     TEXT NOT NULL,
  host     TEXT NOT NULL,
  dim      TEXT NOT NULL,
  value    TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  bytes    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, host, dim, value)
);

-- R2 bucket analytics for SITES rows with an `r2Bucket` (src/r2.js). The bucket
-- side of an R2-backed host: operations that reached the bucket (edge cache
-- misses plus S3-API calls), not edge requests — a different population from
-- daily_traffic/daily_zone_* for the same host, never added to or subtracted
-- from them.
CREATE TABLE IF NOT EXISTS daily_r2_summary (
  date            TEXT NOT NULL,
  host            TEXT NOT NULL,
  bucket          TEXT NOT NULL,
  object_count    INTEGER NOT NULL DEFAULT 0,   -- Standard class, latest storage sample
  payload_bytes   INTEGER NOT NULL DEFAULT 0,
  metadata_bytes  INTEGER NOT NULL DEFAULT 0,
  upload_count    INTEGER NOT NULL DEFAULT 0,   -- in-progress multipart uploads
  ia_object_count INTEGER NOT NULL DEFAULT 0,   -- Infrequent Access class
  ia_payload_bytes INTEGER NOT NULL DEFAULT 0,
  storage_at      TEXT,                         -- when that storage sample was taken
  requests        INTEGER NOT NULL DEFAULT 0,   -- the day's operations, all classes
  response_bytes  INTEGER NOT NULL DEFAULT 0,
  class_a         INTEGER NOT NULL DEFAULT 0,
  class_b         INTEGER NOT NULL DEFAULT 0,
  class_free      INTEGER NOT NULL DEFAULT 0,
  class_unlisted  INTEGER NOT NULL DEFAULT 0,   -- ops the pricing page does not classify
  errors          INTEGER NOT NULL DEFAULT 0,   -- actionStatus other than 'success'
  mtd_class_a     INTEGER NOT NULL DEFAULT 0,   -- month-to-date, for the free-tier meter
  mtd_class_b     INTEGER NOT NULL DEFAULT 0,
  mtd_start       TEXT,
  PRIMARY KEY (date, host)
);

CREATE TABLE IF NOT EXISTS daily_r2_ops (
  date           TEXT NOT NULL,
  host           TEXT NOT NULL,
  action_type    TEXT NOT NULL,                 -- GetObject, PutObject, HeadObject, ...
  action_status  TEXT NOT NULL,                 -- success, userError, internalError
  requests       INTEGER NOT NULL DEFAULT 0,
  response_bytes INTEGER NOT NULL DEFAULT 0,
  object_bytes   INTEGER NOT NULL DEFAULT 0,    -- for PutObject: bytes uploaded
  PRIMARY KEY (date, host, action_type, action_status)
);

-- Top objects READ FROM THE BUCKET: cache misses, not every download (the
-- zone log's daily_cf_pages is the every-download list). kind 'read' is a
-- successful GetObject; 'missing' is a GetObject for a key that is not there
-- (broken links, scanner probes).
CREATE TABLE IF NOT EXISTS daily_r2_objects (
  date           TEXT NOT NULL,
  host           TEXT NOT NULL,
  kind           TEXT NOT NULL,
  object         TEXT NOT NULL,
  requests       INTEGER NOT NULL DEFAULT 0,
  response_bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, host, kind, object)
);

-- (dim, value) rows: 'status' (HTTP status R2 returned), 'region' (eyeball region).
CREATE TABLE IF NOT EXISTS daily_r2_dims (
  date           TEXT NOT NULL,
  host           TEXT NOT NULL,
  dim            TEXT NOT NULL,
  value          TEXT NOT NULL,
  requests       INTEGER NOT NULL DEFAULT 0,
  response_bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, host, dim, value)
);

-- Forum user login/activity stats (see src/discourse.js). One row per
-- (date, host) snapshot, same shape as daily_traffic, sourced from each
-- Discourse forum's own /about.json rather than Cloudflare or GSC.
CREATE TABLE IF NOT EXISTS daily_forum_activity (
  date         TEXT NOT NULL,
  host         TEXT NOT NULL,
  users_count  INTEGER NOT NULL DEFAULT 0, -- total registered users
  active_today INTEGER NOT NULL DEFAULT 0, -- distinct users seen in the last 24h
  active_7d    INTEGER NOT NULL DEFAULT 0, -- rolling 7-day window
  active_30d   INTEGER NOT NULL DEFAULT 0, -- rolling 30-day window
  new_today    INTEGER NOT NULL DEFAULT 0, -- new signups, rolling 24h
  new_7d       INTEGER NOT NULL DEFAULT 0,
  new_30d      INTEGER NOT NULL DEFAULT 0,
  posts_today  INTEGER NOT NULL DEFAULT 0,
  posts_count  INTEGER NOT NULL DEFAULT 0, -- lifetime total
  topics_count INTEGER NOT NULL DEFAULT 0, -- lifetime total
  PRIMARY KEY (date, host)
);

-- Bing Webmaster Tools search stats (see src/bing.js). Independent of the GSC
-- tables above: a different search engine, a different auth model (a flat
-- per-account API key, not OAuth), and a different shape (two position fields
-- instead of GSC's one; the site-wide summary updates daily but per-query rows
-- update weekly, per Bing's own docs). Never summed with the Google numbers
-- above -- they measure different engines' audiences, and combining them would
-- repeat the exact population-mismatch mistake documented in AGENTS.md for the
-- RUM/zone split. There is deliberately no daily_bing_pages: a third Bing call
-- per site was cut to protect the Worker's subrequest budget -- see the note in
-- src/bing.js and AGENTS.md's subrequest-budget entry.
CREATE TABLE IF NOT EXISTS daily_bing_summary (
  date        TEXT NOT NULL,         -- snapshot date (matches daily_traffic)
  host        TEXT NOT NULL,
  clicks      INTEGER NOT NULL DEFAULT 0,
  impressions INTEGER NOT NULL DEFAULT 0,
  ctr         REAL NOT NULL DEFAULT 0,
  bing_window TEXT,                  -- the actual date Bing's data is for
  PRIMARY KEY (date, host)
);

CREATE TABLE IF NOT EXISTS daily_bing_keywords (
  date                    TEXT NOT NULL,
  host                    TEXT NOT NULL,
  query                   TEXT NOT NULL,
  clicks                  INTEGER NOT NULL DEFAULT 0,
  impressions             INTEGER NOT NULL DEFAULT 0,
  avg_click_position      REAL NOT NULL DEFAULT 0,
  avg_impression_position REAL NOT NULL DEFAULT 0,
  bing_window             TEXT,
  PRIMARY KEY (date, host, query)
);

-- Nights whose sampled RUM rows were replaced by an exact re-read (repairSampledNights).
CREATE TABLE IF NOT EXISTS rum_repairs (
  date        TEXT PRIMARY KEY,
  repaired_at TEXT NOT NULL
);

-- Weighted Cloudflare sample interval of the RUM rows stored for each date (1 =
-- exact). A sampled pull only replaces them when it is finer.
CREATE TABLE IF NOT EXISTS daily_rum_sampling (
  date            TEXT PRIMARY KEY,
  sample_interval REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  run_at TEXT PRIMARY KEY,
  date   TEXT,
  ok     INTEGER,
  note   TEXT
);

-- Every signal computeSignals produced for a date, not just the one severity-1
-- finding runDaily used to pick out for the ntfy push (spec item 14). Read back
-- by item 15's real recurrence. host is '' rather than NULL for an estate-wide
-- signal (item 12's stale-pipeline family) so the primary key stays usable --
-- SQLite treats NULL as distinct from itself, which would let duplicate
-- estate-wide rows silently coexist within one date.
CREATE TABLE IF NOT EXISTS daily_signals (
  date     TEXT NOT NULL,
  host     TEXT NOT NULL,   -- '' for an estate-wide signal, never NULL
  kind     TEXT NOT NULL,
  severity INTEGER NOT NULL,
  headline TEXT,
  evidence TEXT,            -- JSON-encoded evidence, exactly what the signal carried
  PRIMARY KEY (date, host, kind)
);
CREATE INDEX IF NOT EXISTS idx_signals_dh ON daily_signals(date, host);

CREATE INDEX IF NOT EXISTS idx_traffic_date ON daily_traffic(date);
CREATE INDEX IF NOT EXISTS idx_ref_dh ON daily_referrers(date, host);
CREATE INDEX IF NOT EXISTS idx_kw_dh  ON daily_keywords(date, host);
CREATE INDEX IF NOT EXISTS idx_pages_dh ON daily_pages(date, host);
CREATE INDEX IF NOT EXISTS idx_qp_dh ON daily_query_pages(date, host);
CREATE INDEX IF NOT EXISTS idx_cf_pages_dh ON daily_cf_pages(date, host);
CREATE INDEX IF NOT EXISTS idx_search_summary_dh ON daily_search_summary(date, host);
CREATE INDEX IF NOT EXISTS idx_zone_countries_dh ON daily_zone_countries(date, host);
CREATE INDEX IF NOT EXISTS idx_zone_status_dh ON daily_zone_status(date, host);
CREATE INDEX IF NOT EXISTS idx_zone_bots_dh ON daily_zone_bots(date, host);
CREATE INDEX IF NOT EXISTS idx_zone_dims_dh ON daily_zone_dims(date, host);
CREATE INDEX IF NOT EXISTS idx_r2_ops_dh ON daily_r2_ops(date, host);
CREATE INDEX IF NOT EXISTS idx_r2_objects_dh ON daily_r2_objects(date, host);
CREATE INDEX IF NOT EXISTS idx_r2_dims_dh ON daily_r2_dims(date, host);
CREATE INDEX IF NOT EXISTS idx_forum_activity_dh ON daily_forum_activity(date, host);
CREATE INDEX IF NOT EXISTS idx_bing_summary_dh ON daily_bing_summary(date, host);
CREATE INDEX IF NOT EXISTS idx_bing_keywords_dh ON daily_bing_keywords(date, host);
