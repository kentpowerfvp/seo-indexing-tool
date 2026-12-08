#!/usr/bin/env node
/**
 * Index-status report (URL Inspection API only — never touches the 200/day publish pool).
 *
 *   node src/inspect-report.js --site a.com,b.com [--out file.json]
 *
 * Inspects every sitemap URL of the named sites and groups them by Google's coverage state.
 */
import fs from 'node:fs';
import { google } from 'googleapis';
import { SITES } from './config.js';
import { fetchSitemapUrls } from './sitemap.js';
import { getSearchConsoleClient, resolveProperties } from './google.js';
import { inspectAll } from './inspect.js';

const argv = process.argv.slice(2);
const val = f => { const i = argv.indexOf(f); return i !== -1 ? argv[i + 1] : null; };
const want = (val('--site') || '').split(',').map(s => s.trim()).filter(Boolean);
const out = val('--out');
const sites = SITES.filter(s => want.includes(s.domain));
if (!sites.length) { console.error('No site matches --site'); process.exit(1); }

// A dropped connection must fail the one request, not hang the whole report.
google.options({ timeout: 30_000 });

const sc = await getSearchConsoleClient();
const { properties } = await resolveProperties(SITES, sc);
const report = {};
for (const site of sites) {
  const urls = (await fetchSitemapUrls(site)).filter(u => new URL(u).hostname === site.domain);
  const rows = urls.map(url => ({ url, site: site.domain }));
  const { results, rateLimited } = await inspectAll(sc, rows, properties);
  const byState = {};
  const pages = [];
  for (const r of rows) {
    const res = results.get(r.url) ?? { checked: false, reason: 'not inspected' };
    const state = res.checked ? (res.coverageState ?? 'unknown') : `check failed: ${res.reason}`;
    byState[state] = (byState[state] ?? 0) + 1;
    pages.push({ url: r.url, state, verdict: res.verdict ?? null, lastCrawlTime: res.lastCrawlTime ?? null,
      robotsTxtState: res.robotsTxtState ?? null, googleCanonical: res.googleCanonical ?? null });
  }
  report[site.domain] = { total: rows.length, rateLimited, byState, pages };
  console.log(`\n${site.domain} (${rows.length} URLs)${rateLimited ? ' — 429, partial' : ''}`);
  Object.entries(byState).sort((a, b) => b[1] - a[1]).forEach(([s, n]) => console.log(`  ${String(n).padStart(4)}  ${s}`));
  if (out) fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), report }, null, 2) + '\n');
}
