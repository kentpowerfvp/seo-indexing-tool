import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PARENT = path.resolve(ROOT, '..');

/** Minimal .env reader — no dependency, tolerates comments, blanks, quotes and Windows paths. */
export function loadEnv(file = path.join(ROOT, '.env')) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

const env = { ...loadEnv(), ...process.env };

export const CONFIG = {
  keyFile: env.GOOGLE_APPLICATION_CREDENTIALS || '',
  dailyQuota: Number(env.DAILY_QUOTA || 200),
  publishIntervalMs: Number(env.PUBLISH_INTERVAL_MS || 2000),
  inspectIntervalMs: Number(env.INSPECT_INTERVAL_MS || 1000),
  timezone: env.QUOTA_TIMEZONE || 'America/Los_Angeles',
  logFile: path.join(ROOT, 'submission-log.json'),
};

/**
 * Your sites live in sites.json (gitignored) — copy sites.example.json to get started.
 *   domain    the property, e.g. "example.com" (must be verified in Search Console)
 *   dir       optional: folder name of the site's repo under SITES_ROOT, used for keyword maps
 *             (docs/*keywords*.md or docs/topical-map.json) and IndexNow key files (public/<key>.txt)
 *   sitemap   optional: sitemap URL (default https://<domain>/sitemap.xml)
 * "priority" is an optional list of groups; each group's URLs are submitted before the next
 * group and before all other sites.
 */
const SITES_FILE = env.SITES_FILE || path.join(ROOT, 'sites.json');
export const SITES_ROOT = env.SITES_ROOT ? path.resolve(env.SITES_ROOT) : PARENT;
const sitesData = fs.existsSync(SITES_FILE)
  ? JSON.parse(fs.readFileSync(SITES_FILE, 'utf8'))
  : { sites: [], priority: [] };

export const SITES = (sitesData.sites || []).map(s => ({
  dir: s.domain,
  ...s,
  origin: `https://${s.domain}`,
  sitemap: s.sitemap || `https://${s.domain}/sitemap.xml`,
  docsDir: path.join(SITES_ROOT, s.dir || s.domain, 'docs'),
}));

export const PRIORITY_SITES = sitesData.priority || [];

/** Scopes kept separate so the publish client holds exactly the Indexing scope. */
export const SCOPE_INDEXING = 'https://www.googleapis.com/auth/indexing';
export const SCOPE_SEARCHCONSOLE = 'https://www.googleapis.com/auth/webmasters.readonly';

/**
 * Tier order. Lower number = submitted first. `generated` only occurs on sites that carry a
 * docs/topical-map.json, where the map (not URL depth) decides the tier.
 */
export const TIERS = ['homepage', 'pillar', 'spoke', 'legal', 'generated'];

export const LEGAL_SLUGS = new Set([
  'about', 'about-us', 'contact', 'privacy-policy', 'privacy', 'terms',
  'terms-of-service', 'terms-and-conditions', 'responsible-gaming',
  'responsible-gambling', 'cookie-policy', 'cookies', 'disclaimer', 'sitemap',
]);
