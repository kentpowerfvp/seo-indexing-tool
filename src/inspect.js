import { describeError, statusOf, sleep } from './google.js';
import { CONFIG } from './config.js';

/**
 * URL Inspection (Search Console API).
 *
 * This is a DIFFERENT quota pool from the Indexing API — roughly 2,000 inspections per
 * property per day — so checking index status here costs nothing against the 200/day
 * publish cap. The whole point is to avoid spending a publish on a URL Google already has.
 *
 * Note what this file does NOT do: it never calls urlNotifications/metadata. That endpoint
 * draws from the same 200/day pool as publishing, so it is not used anywhere in this tool.
 */

const INDEXED_RE = /\b(submitted and indexed|indexed, not submitted in sitemap|indexed)\b/i;
const NOT_INDEXED_RE = /(not indexed|unknown to google|excluded|blocked|error|noindex|redirect|duplicate|discovered|crawled)/i;

export function readVerdict(result) {
  const idx = result?.inspectionResult?.indexStatusResult ?? {};
  const coverageState = idx.coverageState ?? null;
  const verdict = idx.verdict ?? null;
  const cs = (coverageState ?? '').toLowerCase();

  let indexed;
  if (NOT_INDEXED_RE.test(cs)) indexed = false;
  else if (verdict === 'PASS') indexed = true;
  else indexed = INDEXED_RE.test(cs);

  return {
    indexed,
    coverageState,
    verdict,
    lastCrawlTime: idx.lastCrawlTime ?? null,
    robotsTxtState: idx.robotsTxtState ?? null,
    googleCanonical: idx.googleCanonical ?? null,
  };
}

/**
 * Inspect one URL. Returns { checked, indexed, ... } — `checked:false` means the lookup
 * itself failed, in which case the caller should treat index status as unknown and still
 * consider the URL for submission rather than silently skipping it.
 */
export async function inspectUrl(searchconsole, { url, siteUrl }) {
  if (!siteUrl) {
    return { checked: false, indexed: null, reason: 'no Search Console property matched this domain' };
  }
  try {
    const res = await searchconsole.urlInspection.index.inspect({
      requestBody: { inspectionUrl: url, siteUrl, languageCode: 'en-US' },
    });
    return { checked: true, ...readVerdict(res.data) };
  } catch (err) {
    return {
      checked: false,
      indexed: null,
      status: statusOf(err),
      reason: describeError(err),
    };
  }
}

/**
 * Inspect a list of rows in sequence, rate-limited. Stops early on 429 (inspection has its
 * own quota, and blowing through it helps nobody) but that stop is not fatal: anything
 * unchecked simply proceeds as "unknown".
 */
export async function inspectAll(searchconsole, rows, properties, { intervalMs = CONFIG.inspectIntervalMs, onProgress, needed = Infinity } = {}) {
  const results = new Map();
  let rateLimited = false;
  let submittable = 0;

  // `needed` = today's remaining publish quota. Once that many rows are known to be worth
  // submitting, inspecting further rows only delays the run: they roll to tomorrow anyway
  // and will be inspected then.
  for (let i = 0; i < rows.length && submittable < needed; i++) {
    const row = rows[i];
    if (i > 0) await sleep(intervalMs);

    const res = await inspectUrl(searchconsole, {
      url: row.url,
      siteUrl: properties.get(row.site),
    });
    results.set(row.url, res);
    if (!(res.checked && res.indexed)) submittable++;
    onProgress?.(row, res, i + 1, rows.length);

    if (!res.checked && res.status === 429) {
      rateLimited = true;
      break;
    }
  }
  return { results, rateLimited };
}
