# seo-indexing-tool

A Node.js CLI that submits URLs from your sitemaps to the **Google Indexing API** and
**IndexNow**, for one site or many, while managing the 200/day Google quota.

It decides **what to submit first**: homepages, then pillar pages, then deeper pages, ordered
by search volume from your keyword maps. It **never wastes quota**: it skips pages that are
already indexed, never resubmits a URL, and stops on the first 429.

> **Note:** Google officially supports the Indexing API only for pages with `JobPosting` or
> `BroadcastEvent` (livestream) structured data. Use it within Google's
> [guidelines](https://developers.google.com/search/apis/indexing-api/v3/quickstart); you are
> responsible for how you use it. IndexNow (Bing, Yandex, Seznam, Naver) has no such limit.

## Features

- **Quota ledger, Pacific-day aware.** The 200/day cap resets at midnight `America/Los_Angeles`,
  whatever your local timezone. The ledger is written after every request, so a crash can't
  lose the count, and a corrupt ledger stops the tool instead of resetting to zero.
- **Never double-submits.** A URL that was submitted successfully is never sent again
  (unless you use `--resubmit` and URL Inspection says it is still not indexed).
- **Stops on 429.** No retry loops that burn quota or get the key flagged.
- **Skips indexed pages.** URL Inspection (Search Console API, separate ~2,000/day pool)
  pre-checks pages, so quota only goes to pages that need it. The `urlNotifications/metadata`
  endpoint is never called, because it draws from the same 200/day pool.
- **Ownership gate.** Sites where the service account isn't a Search Console *Owner* are
  skipped before any request, instead of failing one URL at a time.
- **Priority queue.** `homepage → pillar → spoke → legal → generated`, highest search volume
  first inside each tier, round-robin across sites, so every site gets its homepage before
  any site gets a deep page.
- **Staged rollout.** The default run sends only homepage + top 3 pillars per site.
  `--full` sends the whole queue up to the cap.
- **IndexNow.** Sends every sitemap URL per host in one POST. It checks first that your
  key file is live.
- **Key safety.** Warns if the service-account key sits inside a git repo, and
  scans your sites folder for stray key files.
- **Tested offline.** `npm test` covers the quota rules with no network and no quota.

## Setup

Requires Node.js 18+.

```bash
git clone https://github.com/kentpowerfvp/seo-indexing-tool
cd seo-indexing-tool
npm install
cp .env.example .env
cp sites.example.json sites.json
```

1. In Google Cloud, create a project and enable the **Web Search Indexing API** and the
   **Google Search Console API**.
2. Create a service account and download its JSON key. **Keep the key outside any git repo.**
3. In Search Console, add the service account's email as an **Owner** of each property.
4. Set `GOOGLE_APPLICATION_CREDENTIALS` in `.env` to the key's absolute path.
5. List your sites in `sites.json`:

```json
{
  "sites": [
    { "domain": "example.com" },
    { "domain": "example.org", "dir": "example-org-site", "sitemap": "https://example.org/sitemap-0.xml" }
  ],
  "priority": [["example.org"]]
}
```

| Field | Meaning |
|---|---|
| `domain` | Search Console property (domain or URL-prefix property both work) |
| `sitemap` | optional, defaults to `https://<domain>/sitemap.xml`; sitemap indexes are followed |
| `dir` | optional, the site's folder under `SITES_ROOT`, for keyword maps and IndexNow keys |
| `priority` | optional ordered groups of domains that go ahead of everything else |

## Usage

```bash
npm run dry        # plan only: shows the queue, makes no publish calls
npm test           # offline tests
npm run staged     # LIVE: homepage + top 3 pillars per site
npm run full       # LIVE: the full queue, up to the daily cap
npm run status     # ledger + quota state
```

| Flag | Effect |
|---|---|
| *(none)* | staged batch, live |
| `--full` | full priority queue, up to the daily cap |
| `--dry-run`, `-n` | plan only; no publish calls |
| `--inspect` | also run the URL Inspection pre-check during a dry run |
| `--no-inspect` | skip the pre-check on a live run |
| `--status` | ledger + quota state, then exit |
| `--site <list>` / `--exclude <list>` | only / never these domains (comma-separated) |
| `--tiers <list>` | only these tiers, e.g. `homepage,pillar` |
| `--important` | all pillars + spokes with measured volume |
| `--resubmit` | resend ledger URLs that URL Inspection reports not indexed (never twice a day) |
| `--inspect-all` | inspect every candidate; the report shows indexed/inspected per site |
| `--legal-last` | queue legal pages after generated pages |
| `--limit <n>` | cap this run at n submissions |
| `--json` | also print the report as JSON |

**Other tools:**

```bash
node src/indexnow.js --site a.com,b.com [--dry-run]      # IndexNow, no daily cap
node src/inspect-report.js --site a.com --out report.json  # coverage state per URL, no publish quota
node src/run-queue.js [--dry-run] [--limit n]              # submit a hand-ordered queue.json
```

IndexNow needs the key file at `<SITES_ROOT>/<dir>/public/<key>.txt` and live at
`https://<domain>/<key>.txt`. Don't run it alongside `index.js`, because both write the ledger.

`queue.json` format: `{ "builtAt": "...", "items": [{ "url", "site", "tier", "resubmit" }] }`.
Each run sends items in order up to the day's remaining cap, then removes what was sent.

## How priority works

Tier comes from URL depth: `/` is the homepage, a depth-1 path is a pillar (unless its
slug is a legal page like `/privacy-policy/`), and depth 2+ is a spoke.

Search volume comes from keyword maps in `<SITES_ROOT>/<dir>/docs/` (`*keywords*.md`).
Two formats are read:

```
A.  /app/  PILLAR  example app  4,400  cluster 11,070      (architecture code block)
B.  | `/login/` | example login | 450 | 660 | access |      (markdown table)
```

If a site has `docs/topical-map.json` (`{ "pages": [{ "url", "type", "primary_volume", "generated" }] }`),
the map sets tier and volume instead. URLs with no volume sort last within their tier,
alphabetically, so the order is always deterministic.

## Configuration (`.env`)

| Variable | Default | |
|---|---|---|
| `GOOGLE_APPLICATION_CREDENTIALS` | — | absolute path to the service-account key |
| `DAILY_QUOTA` | `200` | publish requests per Pacific day |
| `PUBLISH_INTERVAL_MS` | `2000` | delay between publish requests |
| `INSPECT_INTERVAL_MS` | `1000` | delay between URL Inspection requests |
| `QUOTA_TIMEZONE` | `America/Los_Angeles` | timezone of the quota day |
| `SITES_FILE` | `./sites.json` | your site list |
| `SITES_ROOT` | parent folder | folder holding your site repos |

`sites.json`, `submission-log.json` and `queue.json` are gitignored, so your site list and
history stay local.

## License

MIT © [Kent Gloria](https://kentseo.io)
