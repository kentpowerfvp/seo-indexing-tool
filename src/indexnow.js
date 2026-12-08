/**
 * IndexNow submission: every sitemap-0.xml URL of the named sites, one POST per host to
 * api.indexnow.org. No daily cap and no Google quota. Each submission is recorded in the
 * ledger's `indexnow` array.
 *
 *   node src/indexnow.js --site a.com,b.com [--dry-run]
 *
 * The key is the <32 hex>.txt file in the site repo's public/. A site is skipped (not sent)
 * when that file is missing or the live copy at https://<host>/<key>.txt does not return the
 * key: the search engines would reject the submission.
 *
 * Do not run while src/index.js is running: both write submission-log.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { SITES, SITES_ROOT } from './config.js';
import { fetchSitemapUrls } from './sitemap.js';
import { QuotaLedger } from './quota.js';

const ENDPOINT = 'https://api.indexnow.org/indexnow';
const KEY_FILE_RE = /^([a-f0-9]{8,128})\.txt$/;

const argv = process.argv.slice(2);
const siteArg = argv.includes('--site') ? argv[argv.indexOf('--site') + 1] ?? '' : '';
const dryRun = argv.includes('--dry-run') || argv.includes('-n');
const wanted = siteArg.split(',').map(s => s.trim()).filter(Boolean);
if (!wanted.length) {
  console.error('Usage: node src/indexnow.js --site a.com,b.com [--dry-run]');
  process.exit(1);
}

function findKey(site) {
  const dir = path.join(SITES_ROOT, site.dir, 'public');
  if (!fs.existsSync(dir)) return null;
  for (const f of fs.readdirSync(dir)) {
    const m = KEY_FILE_RE.exec(f);
    if (m && fs.readFileSync(path.join(dir, f), 'utf8').trim() === m[1]) return m[1];
  }
  return null;
}

const ledger = new QuotaLedger();
const results = [];
for (const domain of wanted) {
  const site = SITES.find(s => s.domain === domain);
  if (!site) { results.push({ host: domain, skipped: 'not in SITES' }); continue; }
  const key = findKey(site);
  if (!key) { results.push({ host: domain, skipped: `no key file in ${site.dir}/public/` }); continue; }
  const keyLocation = `${site.origin}/${key}.txt`;
  const live = await fetch(keyLocation).then(async r => (r.ok ? (await r.text()).trim() : `HTTP ${r.status}`)).catch(e => e.message);
  if (live !== key) { results.push({ host: domain, key, skipped: `key file not live at ${keyLocation} (${live.slice(0, 40)})` }); continue; }

  const urlList = (await fetchSitemapUrls(site)).filter(u => new URL(u).hostname === domain);
  if (dryRun) { results.push({ host: domain, key, urls: urlList.length, status: 'dry-run' }); continue; }

  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ host: domain, key, keyLocation, urlList }),
  });
  const entry = {
    at: new Date().toISOString(),
    endpoint: ENDPOINT,
    host: domain,
    key,
    keyLocation,
    urls: urlList.length,
    status: res.status,
    scope: 'all sitemap-0.xml URLs',
  };
  ledger.data.indexnow.push(entry);
  ledger.save();
  results.push(entry);
}

for (const r of results) {
  console.log(r.skipped
    ? `  ${r.host.padEnd(18)} SKIPPED  ${r.skipped}`
    : `  ${r.host.padEnd(18)} ${String(r.urls).padStart(3)} URLs  ${r.status}`);
}
if (results.some(r => r.skipped || (typeof r.status === 'number' && r.status >= 300))) process.exitCode = 1;
