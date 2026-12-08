#!/usr/bin/env node
/**
 * Queue runner: submit queue.json in its saved order, up to the day's remaining cap, then
 * rewrite queue.json without what went out, so the next day's run continues from there.
 *
 *   node src/run-queue.js [--dry-run] [--limit n]
 *
 * queue.json: { builtAt, order, items: [{ url, site, tier, group, resubmit }] }. An item with
 * `resubmit: true` is a URL already in the ledger that URL Inspection reported as not indexed
 * when the queue was built; it goes out once more, never twice after `builtAt` and never twice
 * in one Pacific day. Every other item is dropped as soon as the ledger holds it.
 * Same rules as index.js: ledger written after every request, stop on 429, service account
 * must be siteOwner. urlNotifications/metadata is never called.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, SITES, ROOT } from './config.js';
import { QuotaLedger, pacificDay } from './quota.js';
import { assertKeyFile, getIndexingClient, getSearchConsoleClient, resolveProperties } from './google.js';
import { publishBatch } from './publish.js';

const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run') || argv.includes('-n');
const limitArg = argv.includes('--limit') ? Number(argv[argv.indexOf('--limit') + 1]) : null;
const QUEUE_FILE = path.join(ROOT, 'queue.json');

if (!fs.existsSync(QUEUE_FILE)) {
  console.error(`No queue file at ${QUEUE_FILE}. Build one first (see README: Queue runner).`);
  process.exit(1);
}
const queue = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
const ledger = new QuotaLedger();
const day = pacificDay();

const account = assertKeyFile().clientEmail;
const { owners } = await resolveProperties(SITES, await getSearchConsoleClient());

// Still pending = not handled since the queue was built.
const pending = it => {
  const rec = ledger.getRecord(it.url);
  if (!rec?.ok) return true;
  // A resubmit is handled only by a successful request after the queue was built; a failed
  // attempt (timeout, 5xx) leaves it pending.
  return Boolean(it.resubmit) && !(rec.lastStatus === 200 && rec.lastAttempt >= queue.builtAt);
};
const items = queue.items.filter(pending);
const eligible = items.filter(it => owners.has(it.site));
const cap = Math.min(limitArg ?? CONFIG.dailyQuota, CONFIG.dailyQuota);
const batch = eligible.slice(0, Math.min(cap, ledger.remainingToday(day)));

const count = rows => {
  const by = {};
  for (const r of rows) { const k = `${r.group} ${r.site}`; by[k] = (by[k] ?? 0) + 1; }
  return Object.entries(by).map(([k, n]) => `    ${k.padEnd(34)} ${String(n).padStart(3)}`).join('\n');
};

console.log(`\n  Account ${account}${items.length - eligible.length ? ` · ${items.length - eligible.length} queued URL(s) on properties it does not own are skipped` : ''}`);
console.log(`  Queue run · Pacific day ${day} · used ${ledger.usedToday(day)}/${CONFIG.dailyQuota} · queue ${items.length} pending (${queue.items.length - items.length} already handled)`);
console.log(`  ${dryRun ? 'Would submit' : 'Submitting'} ${batch.length}:\n${count(batch)}`);
if (dryRun || !batch.length) process.exit(0);

const result = await publishBatch(await getIndexingClient(), batch, ledger, {
  resubmit: true,
  onEvent: ev => {
    if (ev.kind === 'submitted') console.log(`  ✓ ${String(ev.index).padStart(3)}/${batch.length}  ${ev.row.url}`);
    else if (ev.kind === 'error') console.log(`  ✗ ${ev.row.url}\n      ${ev.row.error}`);
  },
});

const sent = new Set(result.submitted.map(r => r.url));
queue.items = items.filter(it => !sent.has(it.url));
queue.lastRun = { at: new Date().toISOString(), pacificDay: day, account, submitted: result.submitted.length, errors: result.errors.length, left: queue.items.length };
fs.writeFileSync(QUEUE_FILE, JSON.stringify(queue, null, 1) + '\n');

ledger.recordRun({
  at: new Date().toISOString(),
  pacificDay: day,
  mode: 'queue',
  account,
  submitted: result.submitted.length,
  resubmitted: result.submitted.filter(r => r.resubmit).length,
  skippedAlreadyIndexed: queue.skippedIndexed ?? 0,
  skippedAlreadySubmitted: 0,
  errors: result.errors.length,
  queuedForTomorrow: queue.items.length,
  stopReason: result.stopReason,
});
ledger.save();

console.log(`\n  Submitted ${result.submitted.length} · errors ${result.errors.length} · stopped: ${result.stopReason}`);
console.log(`  Quota used today ${ledger.usedToday()} / ${CONFIG.dailyQuota} · queue left ${queue.items.length}`);
console.log(count(result.submitted));
if (result.errors.length) process.exitCode = 1;
