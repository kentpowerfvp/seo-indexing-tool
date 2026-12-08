/**
 * Fetch a site's sitemap and return its page URLs, de-duplicated and normalised.
 * A sitemap index (<sitemapindex>) is followed one level down to its child sitemaps.
 */
export async function fetchSitemapUrls(site, { timeoutMs = 20000 } = {}) {
  const xml = await fetchXml(site.sitemap, timeoutMs);
  if (!/<sitemapindex[\s>]/i.test(xml)) return parseLocs(xml);
  const urls = [];
  const seen = new Set();
  for (const child of parseLocs(xml)) {
    for (const u of parseLocs(await fetchXml(child, timeoutMs))) {
      if (!seen.has(u)) { seen.add(u); urls.push(u); }
    }
  }
  return urls;
}

async function fetchXml(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'user-agent': 'indexing-tool/1.0 (+sitemap reader)' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

export function parseLocs(xml) {
  const urls = [];
  const seen = new Set();
  const re = /<loc>\s*([\s\S]*?)\s*<\/loc>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const url = decodeEntities(m[1].trim());
    if (!/^https?:\/\//i.test(url)) continue;
    const norm = normaliseUrl(url);
    if (seen.has(norm)) continue;
    seen.add(norm);
    urls.push(norm);
  }
  return urls;
}

function decodeEntities(s) {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Strip fragments and trailing '?' but otherwise leave the URL exactly as the sitemap states it. */
export function normaliseUrl(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    if (u.search === '?') u.search = '';
    return u.toString();
  } catch {
    return url;
  }
}

/** Path portion, always with a single leading and trailing slash: '/', '/app/', '/app/apk/' */
export function pathOf(url) {
  try {
    let p = new URL(url).pathname || '/';
    if (!p.startsWith('/')) p = '/' + p;
    if (!p.endsWith('/')) p += '/';
    return p.replace(/\/{2,}/g, '/');
  } catch {
    return '/';
  }
}

/** ['app','apk'] for '/app/apk/' ; [] for '/' */
export function segmentsOf(url) {
  return pathOf(url).split('/').filter(Boolean);
}
