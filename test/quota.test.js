import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { QuotaLedger, pacificDay, msUntilQuotaReset } from '../src/quota.js';
import { publishBatch, STOP_REASONS } from '../src/publish.js';
import { parsePerUrlVolumes, parseClusterVolumes, classifyTier, stagedBatch, prioritise, tierFromMap } from '../src/priority.js';
import { parseLocs, pathOf, segmentsOf } from '../src/sitemap.js';
import { readVerdict } from '../src/inspect.js';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'idx-')), 'submission-log.json');

// ---------------------------------------------------------------- Pacific day
test('pacificDay uses Pacific time, not the local clock', () => {
  // 2026-01-05T03:30:00Z is still 2026-01-04 in Los Angeles (UTC-8).
  assert.equal(pacificDay(new Date('2026-01-05T03:30:00Z')), '2026-01-04');
  // 2026-01-05T08:30:00Z has rolled over.
  assert.equal(pacificDay(new Date('2026-01-05T08:30:00Z')), '2026-01-05');
  // Across DST: 2026-07-05T06:30:00Z is 2026-07-04 in LA (UTC-7).
  assert.equal(pacificDay(new Date('2026-07-05T06:30:00Z')), '2026-07-04');
});

test('msUntilQuotaReset lands before the next Pacific midnight', () => {
  const now = new Date('2026-09-19T20:00:00Z');       // 13:00 PDT
  const ms = msUntilQuotaReset(now);
  assert.ok(ms > 0 && ms <= 24 * 3600_000);
  const after = new Date(now.getTime() + ms + 120_000);
  assert.notEqual(pacificDay(after), pacificDay(now));
});

// ---------------------------------------------------------------- ledger
test('ledger caps at the daily quota and persists across instances', () => {
  const file = tmp();
  const a = new QuotaLedger(file, 5);
  assert.equal(a.remainingToday(), 5);
  for (let i = 0; i < 5; i++) a.recordAttempt(`https://x.test/${i}`, { ok: true, status: 200 });
  a.save();
  assert.equal(a.remainingToday(), 0);

  const b = new QuotaLedger(file, 5);
  assert.equal(b.usedToday(), 5, 'count survives a restart');
  assert.equal(b.hasBeenSubmitted('https://x.test/3'), true);
  assert.equal(b.hasBeenSubmitted('https://x.test/9'), false);
});

test('a failed attempt still consumes quota but is not marked submitted', () => {
  const l = new QuotaLedger(tmp(), 200);
  l.recordAttempt('https://x.test/a', { ok: false, status: 500, error: 'boom' });
  assert.equal(l.usedToday(), 1, 'the request was spent');
  assert.equal(l.hasBeenSubmitted('https://x.test/a'), false, 'so it may be retried on a later run');
});

test('a corrupt ledger is refused rather than silently overwritten', () => {
  const file = tmp();
  fs.writeFileSync(file, '{not json');
  assert.throws(() => new QuotaLedger(file, 200), /could not be parsed/i);
});

// ---------------------------------------------------------------- publishing
function fakeIndexing(behaviour) {
  const calls = [];
  return {
    calls,
    urlNotifications: {
      publish: async ({ requestBody }) => {
        calls.push(requestBody);
        const r = behaviour(requestBody.url, calls.length);
        if (r instanceof Error) throw r;
        return { data: { urlNotificationMetadata: { latestUpdate: { notifyTime: '2026-09-19T12:00:00Z' } } } };
      },
    },
  };
}

const httpError = status => Object.assign(new Error(`HTTP ${status}`), {
  response: { status, data: { error: { message: status === 429 ? 'Quota exceeded' : 'Server error' } } },
});

const rows = n => Array.from({ length: n }, (_, i) => ({
  url: `https://x.test/${i}/`, site: 'x.test', path: `/${i}/`, tier: 'pillar', volume: 100 - i,
}));

test('publish sends the right body and stops at the daily cap', async () => {
  const ledger = new QuotaLedger(tmp(), 3);
  const api = fakeIndexing(() => null);
  const res = await publishBatch(api, rows(10), ledger, { intervalMs: 0 });

  assert.equal(res.submitted.length, 3);
  assert.equal(res.stopReason, STOP_REASONS.QUOTA_EXHAUSTED);
  assert.equal(res.queued.length, 7, 'the rest is queued, not dropped');
  assert.deepEqual(api.calls[0], { url: 'https://x.test/0/', type: 'URL_UPDATED' });
  assert.equal(ledger.remainingToday(), 0);
});

test('on 429 it stops cleanly and does not retry', async () => {
  const ledger = new QuotaLedger(tmp(), 200);
  const api = fakeIndexing((url, n) => (n === 3 ? httpError(429) : null));
  const res = await publishBatch(api, rows(10), ledger, { intervalMs: 0 });

  assert.equal(api.calls.length, 3, 'stopped on the 429 request itself');
  assert.equal(res.submitted.length, 2);
  assert.equal(res.errors.length, 1);
  assert.equal(res.stopReason, STOP_REASONS.RATE_LIMITED);
  assert.equal(res.queued.length, 7);
  const urls = api.calls.map(c => c.url);
  assert.equal(new Set(urls).size, urls.length, 'no URL was retried');
});

test('a non-429 error does not stop the run', async () => {
  const ledger = new QuotaLedger(tmp(), 200);
  const api = fakeIndexing((url, n) => (n === 2 ? httpError(500) : null));
  const res = await publishBatch(api, rows(4), ledger, { intervalMs: 0 });
  assert.equal(res.submitted.length, 3);
  assert.equal(res.errors.length, 1);
  assert.equal(res.stopReason, STOP_REASONS.BATCH_COMPLETE);
});

test('a URL already in the ledger is never resubmitted', async () => {
  const file = tmp();
  const first = new QuotaLedger(file, 200);
  const api1 = fakeIndexing(() => null);
  await publishBatch(api1, rows(3), first, { intervalMs: 0 });
  assert.equal(api1.calls.length, 3);

  const second = new QuotaLedger(file, 200);
  const api2 = fakeIndexing(() => null);
  const res = await publishBatch(api2, rows(5), second, { intervalMs: 0 });
  assert.equal(api2.calls.length, 2, 'only the two new URLs went out');
  assert.equal(res.submitted.length, 2);
  assert.equal(second.usedToday(), 5, 'skips cost no quota beyond the original 3');
});

test('--resubmit resends an earlier-day URL but never one already sent today', async () => {
  const file = tmp();
  const ledger = new QuotaLedger(file, 200);
  ledger.recordAttempt('https://x.test/0/', { ok: true, status: 200, day: '2000-01-01' });
  const api1 = fakeIndexing(() => null);
  await publishBatch(api1, rows(2), ledger, { intervalMs: 0, resubmit: true });
  assert.deepEqual(api1.calls.map(c => c.url), ['https://x.test/0/', 'https://x.test/1/']);

  const api2 = fakeIndexing(() => null);
  const res = await publishBatch(api2, rows(2), ledger, { intervalMs: 0, resubmit: true });
  assert.equal(api2.calls.length, 0, 'both went out today already');
  assert.equal(res.submitted.length, 0);
});

test('rate limiting waits between requests', async () => {
  const ledger = new QuotaLedger(tmp(), 200);
  const api = fakeIndexing(() => null);
  const t0 = Date.now();
  await publishBatch(api, rows(3), ledger, { intervalMs: 60 });
  assert.ok(Date.now() - t0 >= 110, 'two gaps of 60ms between three requests');
});

// ---------------------------------------------------------------- sitemap
test('sitemap parsing de-duplicates and normalises', () => {
  const xml = `<urlset>
    <url><loc>https://a.test/</loc></url>
    <url><loc>https://a.test/app/#top</loc></url>
    <url><loc>https://a.test/</loc></url>
    <url><loc>not-a-url</loc></url>
  </urlset>`;
  assert.deepEqual(parseLocs(xml), ['https://a.test/', 'https://a.test/app/']);
  assert.equal(pathOf('https://a.test/app/apk'), '/app/apk/');
  assert.deepEqual(segmentsOf('https://a.test/app/apk/'), ['app', 'apk']);
});

// ---------------------------------------------------------------- priority
test('tiers split homepage / pillar / spoke / legal', () => {
  assert.equal(classifyTier('https://a.test/'), 'homepage');
  assert.equal(classifyTier('https://a.test/app/'), 'pillar');
  assert.equal(classifyTier('https://a.test/app/apk/'), 'spoke');
  assert.equal(classifyTier('https://a.test/privacy-policy/'), 'legal');
  assert.equal(classifyTier('https://a.test/responsible-gaming/'), 'legal');
});

test('architecture code-block rows are read, cluster totals preferred', () => {
  const doc = [
    '/app/                      PILLAR       example app                            4,400   cluster 11,070',
    '  /app/download/           access       example download                       1,900',
    '/login/                    PILLAR       example login                          6,600   cluster 9,980',
  ].join('\n');
  const m = parsePerUrlVolumes(doc);
  assert.equal(m.get('/app/'), 11070);
  assert.equal(m.get('/app/download/'), 1900);
  assert.equal(m.get('/login/'), 9980);
});

test('markdown page-map rows are read, prose numbers ignored', () => {
  const doc = [
    '| URL | Primary term | Vol | Cluster | Archetype |',
    '|---|---|---:|---:|---|',
    '| `/login/` | example login | 450 | 660 | access |',
    '| /games/provider/ | example provider | 140 | 7 | Under 200. Cut candidate. |',
  ].join('\n');
  const m = parsePerUrlVolumes(doc);
  assert.equal(m.get('/login/'), 660);
  assert.equal(m.get('/games/provider/'), 140, 'the 200 in the prose cell is not a volume');
});

test('cluster tables map cluster names to URL segments, including ranked keyword tables', () => {
  const alloc = [
    '| Cluster | Combined volume | Pillar? | Pages |',
    '|---|---|---|---|',
    '| address / mirror | ~23,000 | yes | 5 |',
    '| login | ~20,900 | yes | 5 |',
    '| install (APK-led) | ~4,080 | yes | 3 |',
  ].join('\n');
  const m = parseClusterVolumes(alloc);
  assert.equal(m.get('link'), 23000, 'address/mirror -> /link/');
  assert.equal(m.get('login'), 20900);
  assert.equal(m.get('apk'), 4080, 'install (APK-led) -> /apk/');

  const ranked = [
    '| # | Keyword | Search Volume | KD | CPC |',
    '|---|---|---|---|---|',
    '| 4 | example login | 22,200 | 1 | $1.00 |',
    '| 12 | example slot | 5,400 | 0 | $1.72 |',
  ].join('\n');
  const r = parseClusterVolumes(ranked);
  assert.equal(r.get('login'), 22200, 'row-index column is skipped, keyword cell found');
});

test('monthly-volume and metric rows are not mistaken for clusters', () => {
  const doc = [
    '| Month | Searches |', '|---|---|', '| 2025-09 | 673,000 |',
    '| Search volume (monthly) | 450,000 |',
  ].join('\n');
  const m = parseClusterVolumes(doc);
  assert.equal(m.get('2025'), undefined);
  assert.equal(m.has('searches'), false);
});

test('prioritise orders by tier then volume, and staged batch is home + top 3 pillars', () => {
  const site = { domain: 'a.test', docsDir: path.join(os.tmpdir(), 'no-such-docs-dir') };
  const urls = [
    'https://a.test/terms/', 'https://a.test/app/apk/', 'https://a.test/login/',
    'https://a.test/', 'https://a.test/app/', 'https://a.test/casino/', 'https://a.test/vip/',
  ];
  const { rows: r } = prioritise(site, urls);
  assert.deepEqual(r.map(x => x.tier), ['homepage', 'pillar', 'pillar', 'pillar', 'pillar', 'spoke', 'legal']);

  const batch = stagedBatch(r);
  assert.equal(batch.length, 4);
  assert.equal(batch[0].tier, 'homepage');
  assert.ok(batch.slice(1).every(b => b.tier === 'pillar'));
  assert.ok(!batch.some(b => b.tier === 'spoke' || b.tier === 'legal'));
});

// ---------------------------------------------------------------- inspection
test('index verdicts are read conservatively', () => {
  const mk = (coverageState, verdict) => ({ inspectionResult: { indexStatusResult: { coverageState, verdict } } });
  assert.equal(readVerdict(mk('Submitted and indexed', 'PASS')).indexed, true);
  assert.equal(readVerdict(mk('URL is unknown to Google', 'FAIL')).indexed, false);
  assert.equal(readVerdict(mk('Discovered - currently not indexed', 'NEUTRAL')).indexed, false);
  assert.equal(readVerdict(mk('Crawled - currently not indexed', 'NEUTRAL')).indexed, false);
  assert.equal(readVerdict(mk(null, null)).indexed, false, 'unknown is treated as not indexed');
});

test('topical-map tiers: home, pillar + trust, spoke, legal, generated', () => {
  assert.equal(tierFromMap({ page_type: 'home' }), 'homepage');
  assert.equal(tierFromMap({ page_type: 'pillar' }), 'pillar');
  assert.equal(tierFromMap({ page_type: 'trust' }), 'pillar');
  assert.equal(tierFromMap({ page_type: 'spoke' }), 'spoke');
  assert.equal(tierFromMap({ page_type: 'legal' }), 'legal');
  assert.equal(tierFromMap({ page_type: 'glossary', generated: true }), 'generated');
});
