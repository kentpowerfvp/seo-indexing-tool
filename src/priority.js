import fs from 'node:fs';
import path from 'node:path';
import { LEGAL_SLUGS } from './config.js';
import { pathOf, segmentsOf } from './sitemap.js';

/**
 * Priority ordering.
 *
 * Tier:   homepage -> pillar -> spoke -> legal
 *   homepage = '/'
 *   legal    = a known legal/corporate slug at depth 1
 *   pillar   = any other depth-1 content page
 *   spoke    = depth >= 2
 *
 * Within a tier, highest measured monthly search volume first. Volume is read from each
 * site's keyword map in <site>/docs/. Two shapes are supported:
 *
 *   A. architecture code-block   "/app/  PILLAR  example app  4,400  cluster 11,070"
 *   B. markdown page-map table   "| `/login/` | example login | 450 | 660 | access | ... |"
 *
 * When a site's map has no per-URL rows, the cluster-allocation table
 * ("| login | ~8,980 | yes | 3 |") supplies a volume for the whole branch.
 * URLs with no measured volume sort last within their tier, alphabetically, so the
 * ordering is always deterministic.
 */

const KEYWORD_DOC_RE = /(keywords?|keyword-map)[^/\\]*\.md$/i;

export function findKeywordDocs(docsDir) {
  if (!docsDir || !fs.existsSync(docsDir)) return [];
  return fs.readdirSync(docsDir)
    .filter(f => KEYWORD_DOC_RE.test(f))
    .sort()
    .map(f => path.join(docsDir, f));
}

/** Parse "12,345" / "~8,980" / "450" -> number. Returns null when not a volume-looking token. */
function toNum(tok) {
  if (!tok) return null;
  const cleaned = String(tok).replace(/[~]/g, '').replace(/,/g, '').trim();
  if (!/^\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/** Every volume-shaped number on a line, ignoring years, percentages and money. */
function numbersOn(line) {
  const out = [];
  const re = /(~?\d{1,3}(?:,\d{3})+|~?\d{1,7})(?!%)/g;
  let m;
  while ((m = re.exec(line)) !== null) {
    const before = line.slice(Math.max(0, m.index - 2), m.index);
    const after = line.slice(m.index + m[0].length, m.index + m[0].length + 1);
    if (/[$+.\-]$/.test(before)) continue;        // $1.06, +320, -76, 1.5
    if (after === '.' || after === '%') continue;  // decimals and percentages
    const n = toNum(m[1]);
    if (n === null) continue;
    if (n >= 1900 && n <= 2100 && /^\d{4}$/.test(m[1])) continue; // bare years
    out.push(n);
  }
  return out;
}

/** Split a markdown table row into trimmed cells, dropping the empty edge cells. */
function tableCells(line) {
  const cells = line.split('|').map(c => c.trim());
  if (cells.length && cells[0] === '') cells.shift();
  if (cells.length && cells[cells.length - 1] === '') cells.pop();
  return cells;
}

const isTableRow = line => line.trim().startsWith('|');

/** Pull explicit "<path> ... <volume>" rows out of one keyword doc. */
export function parsePerUrlVolumes(text) {
  const map = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    if (/^\s*\|?\s*:?-{3,}/.test(line)) continue;  // table rules
    if (/^\s*#/.test(line)) continue;              // headings

    // The path must be the first meaningful token on the line (optionally backticked,
    // optionally inside a leading table cell). This is what keeps prose out.
    const m = line.match(/^\s*(?:\|\s*)?`?(\/[a-z0-9][a-z0-9\-/]*\/)`?(?=[\s|])/i);
    if (!m) continue;
    const p = m[1].toLowerCase();

    let vol = null;
    if (isTableRow(line)) {
      // Only the first two numeric cells after the path are volume columns
      // (primary volume, cluster volume). Later cells hold KD, CPC and prose.
      const cells = tableCells(line).slice(1);
      const nums = [];
      for (const c of cells) {
        const n = toNum(c.replace(/[`*]/g, ''));
        if (n !== null) nums.push(n);
        if (nums.length === 2) break;
      }
      if (nums.length) vol = Math.max(...nums);
    } else {
      // Architecture code-block line: "/app/ PILLAR example app 4,400 cluster 11,070".
      // The cluster total is the better ordering signal, so take the largest.
      const nums = numbersOn(line.slice(m[0].length));
      if (nums.length) vol = Math.max(...nums);
    }

    if (vol === null) continue;
    const prev = map.get(p);
    if (prev === undefined || vol > prev) map.set(p, vol);
  }
  return map;
}

/** Cluster-name -> URL-segment synonyms used by keyword allocation tables. */
const CLUSTER_SYNONYMS = {
  address: ['link', 'domain', 'domains', 'mirror'],
  mirror: ['link', 'domains'],
  domain: ['link', 'domains'],
  install: ['apk', 'app', 'download'],
  app: ['app', 'apk', 'download'],
  apk: ['apk', 'app'],
  trust: ['legit', 'vip'],
  legit: ['legit'],
  register: ['register', 'registration', 'signup'],
  login: ['login'],
  casino: ['casino', 'slots', 'games'],
  slots: ['slots', 'casino'],
  vip: ['vip', 'club'],
  club: ['club', 'vip'],
  win: ['win'],
  promo: ['promo-code', 'promo', 'bonus'],
  code: ['promo-code'],
};

const CLUSTER_STOPWORDS = new Set(['the', 'and', 'n/a', 'na']);

/** Parse "| login | ~8,980 | yes | 3 |" allocation tables -> segment -> volume. */
export function parseClusterVolumes(text) {
  const map = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('|')) continue;
    if (/^\|\s*:?-{3,}/.test(line)) continue;

    const cells = tableCells(line).map(c => c.replace(/[`*]/g, ''));
    if (cells.length < 2) continue;

    // Find the label cell (the first non-numeric, non-empty cell) and the first
    // numeric cell after it. This reads both "| login | ~8,980 | yes |" and the
    // ranked "| 12 | example slot | 5,400 | 0 | $1.72 |" keyword tables.
    let labelIdx = -1;
    for (let i = 0; i < cells.length; i++) {
      if (cells[i] && toNum(cells[i]) === null) { labelIdx = i; break; }
    }
    if (labelIdx === -1) continue;

    let vol = null;
    for (let i = labelIdx + 1; i < cells.length; i++) {
      const n = toNum(cells[i]);
      if (n !== null) { vol = n; break; }
    }
    if (vol === null || vol < 10 || vol > 10_000_000) continue;

    const name = cells[labelIdx].toLowerCase();
    if (!name || name.startsWith('/')) continue;
    if (/^(cluster|url|page|#|metric|month|keyword|point|pair|term|latest|peak|combined|volume|search)\b/.test(name)) continue;
    if (/^\d{4}-\d{2}$/.test(name)) continue;   // monthly-volume rows

    // Tokens from the cluster name: "install (APK-led)" -> install, apk, led
    const tokens = new Set(
      name.split(/[^a-z0-9]+/).filter(t => t && t.length > 1 && !CLUSTER_STOPWORDS.has(t))
    );
    for (const t of [...tokens]) for (const syn of (CLUSTER_SYNONYMS[t] || [])) tokens.add(syn);

    for (const t of tokens) {
      const prev = map.get(t);
      if (prev === undefined || vol > prev) map.set(t, vol);
    }
  }
  return map;
}

export function loadSiteVolumes(site) {
  const docs = findKeywordDocs(site.docsDir);
  const perUrl = new Map();
  const cluster = new Map();
  for (const f of docs) {
    const text = fs.readFileSync(f, 'utf8');
    for (const [k, v] of parsePerUrlVolumes(text)) {
      if (!perUrl.has(k) || v > perUrl.get(k)) perUrl.set(k, v);
    }
    for (const [k, v] of parseClusterVolumes(text)) {
      if (!cluster.has(k) || v > cluster.get(k)) cluster.set(k, v);
    }
  }
  return { docs, perUrl, cluster };
}

export function classifyTier(url) {
  const segs = segmentsOf(url);
  if (segs.length === 0) return 'homepage';
  if (segs.length === 1 && LEGAL_SLUGS.has(segs[0])) return 'legal';
  if (segs.length === 1) return 'pillar';
  return 'spoke';
}

function volumeFor(url, vols) {
  const p = pathOf(url);
  if (vols.perUrl.has(p)) return { volume: vols.perUrl.get(p), source: 'url' };

  const segs = segmentsOf(url);
  if (segs.length === 0) {
    // Homepage: the brand head term is the largest number any of the maps carry.
    const all = [...vols.perUrl.values(), ...vols.cluster.values()];
    return { volume: all.length ? Math.max(...all) : 0, source: all.length ? 'head' : 'none' };
  }

  // A spoke inherits its parent's measured volume, minus a small depth penalty so it
  // never outranks the parent it hangs off.
  const parent = '/' + segs.slice(0, -1).join('/') + '/';
  if (segs.length > 1 && vols.perUrl.has(parent)) {
    return { volume: Math.max(0, vols.perUrl.get(parent) - 1), source: 'parent' };
  }

  if (vols.cluster.has(segs[0])) {
    const base = vols.cluster.get(segs[0]);
    return { volume: Math.max(0, base - (segs.length - 1)), source: 'cluster' };
  }
  return { volume: 0, source: 'none' };
}

const TIER_RANK = { homepage: 0, pillar: 1, spoke: 2, legal: 3, generated: 4 };

/**
 * Sites that carry docs/topical-map.json, which states each page's type and
 * whether it was generated. When present it decides the tier instead of URL depth:
 *   home -> homepage; pillar and trust pages -> pillar; legal -> legal (after spokes, as on
 *   sites without a map: homepages, pillars and trust, spokes, generated);
 *   generated -> generated; every other written page -> spoke. Volume is the map's primary_volume.
 */
export function loadTopicalMap(site) {
  const f = site.docsDir && path.join(site.docsDir, 'topical-map.json');
  if (!f || !fs.existsSync(f)) return null;
  const map = new Map();
  for (const p of JSON.parse(fs.readFileSync(f, 'utf8')).pages ?? []) {
    if (p?.url) map.set(pathOf('https://x' + p.url), p);
  }
  return map;
}

export function tierFromMap(page) {
  // Legacy-expansion maps mark the original pages `legacy` and carry the real type in `archetype`.
  const type = page.page_type === 'legacy' && page.archetype ? page.archetype : page.page_type;
  if (type === 'home') return 'homepage';
  if (page.generated) return 'generated';
  if (type === 'legal') return 'legal';
  if (['pillar', 'trust'].includes(type)) return 'pillar';
  return 'spoke';
}

/** Returns the site's URLs as ordered, annotated records. */
export function prioritise(site, urls) {
  const vols = loadSiteVolumes(site);
  const topical = loadTopicalMap(site);
  const rows = urls.map(url => {
    const page = topical?.get(pathOf(url));
    if (page) {
      const volume = Number(page.primary_volume) || 0;
      return { url, site: site.domain, path: pathOf(url), tier: tierFromMap(page), volume, volumeSource: 'topical-map' };
    }
    const tier = classifyTier(url);
    const { volume, source } = volumeFor(url, vols);
    return { url, site: site.domain, path: pathOf(url), tier, volume, volumeSource: source };
  });

  rows.sort((a, b) =>
    TIER_RANK[a.tier] - TIER_RANK[b.tier] ||
    b.volume - a.volume ||
    a.path.localeCompare(b.path)
  );

  rows.forEach((r, i) => { r.siteRank = i + 1; });
  return { rows, docs: vols.docs, hasTopicalMap: !!topical, hasPerUrlData: vols.perUrl.size > 0, hasClusterData: vols.cluster.size > 0 };
}

/** Batch 1 of staged mode: homepage + the top 3 pillars, per site. */
export function stagedBatch(rows) {
  const home = rows.filter(r => r.tier === 'homepage');
  const pillars = rows.filter(r => r.tier === 'pillar').slice(0, 3);
  return [...home, ...pillars];
}

/**
 * "Important pages" selection (--important).
 *
 * Every pillar, plus only those spokes carrying measured search volume. Legal pages are
 * excluded outright — they have no search demand and are not worth a request. Homepages
 * are excluded because batch 1 already confirmed all six as indexed; the pre-check would
 * skip them anyway, so leaving them out saves the inspection call too.
 *
 * Trust pages (/legit/, /vip/) and the mirror hub (/link/) sit at depth 1, so they are
 * already pillars and are always included regardless of measured volume.
 */
export function importantBatch(rows) {
  return rows.filter(r =>
    r.tier === 'pillar' || (r.tier === 'spoke' && r.volume > 0)
  );
}
