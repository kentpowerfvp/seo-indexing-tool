#!/usr/bin/env node
import { CONFIG, SITES, SITES_ROOT, TIERS, PRIORITY_SITES } from './config.js';
import { fetchSitemapUrls } from './sitemap.js';
import { prioritise, stagedBatch, importantBatch } from './priority.js';
import { QuotaLedger, pacificDay, pacificTime, msUntilQuotaReset, formatDuration } from './quota.js';
import { assertKeyFile, getIndexingClient, getSearchConsoleClient, resolveProperties, describeError } from './google.js';
import { inspectAll } from './inspect.js';
import { publishBatch, STOP_REASONS } from './publish.js';
import { checkKeySafety, scanForStrayKeys } from './keycheck.js';

const argv = process.argv.slice(2);
const has = f => argv.includes(f);
const valueOf = (f, d = null) => {
  const i = argv.indexOf(f);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};

const list = v => (v ? v.split(',').map(s => s.trim()).filter(Boolean) : []);

const OPTS = {
  dryRun: has('--dry-run') || has('-n'),
  full: has('--full'),
  important: has('--important'),
  inspect: has('--inspect'),
  noInspect: has('--no-inspect'),
  status: has('--status'),
  site: list(valueOf('--site')),
  exclude: list(valueOf('--exclude')),
  tiers: list(valueOf('--tiers')),
  resubmit: has('--resubmit'),
  inspectAll: has('--inspect-all'),
  legalLast: has('--legal-last'),
  limit: valueOf('--limit') ? Number(valueOf('--limit')) : null,
  json: has('--json'),
  help: has('--help') || has('-h'),
};

const HELP = `
indexing-tool — Google Indexing API submission with quota management and staged rollout

  node src/index.js [options]

  (no flags)        STAGED mode: homepage + top 3 pillars per site (~40 URLs), then stop
  --full            Submit the full priority queue, up to the daily cap
  --important       All pillars + spokes with measured volume; no legal, no homepage
  --exclude <list>  Comma-separated domains to leave out entirely
  --dry-run, -n     Plan only. Makes no publish calls at all
  --inspect         Also run URL Inspection during a dry run (separate ~2,000/day pool)
  --no-inspect      Skip the index-status pre-check on a live run (not recommended)
  --status          Show ledger + quota state and exit
  --site <list>     Restrict to these domains (comma-separated)
  --tiers <list>    Restrict to these tiers (homepage,pillar,spoke,legal,generated)
  --resubmit        Also submit URLs already in the ledger when URL Inspection says they are
                    not indexed (never a URL already submitted today)
  --inspect-all     Inspect every candidate instead of stopping once the quota is covered;
                    the run report then shows indexed/inspected per site
  --legal-last      Queue legal pages after generated pages instead of before
  --limit <n>       Cap this run at n submissions (still bounded by the daily cap)
  --json            Emit the run report as JSON as well
  --help, -h        This text

Quota: ${CONFIG.dailyQuota} publish requests per calendar day, ${CONFIG.timezone}.
The urlNotifications/metadata endpoint is never called — it draws from the same pool.
`;

const c = {
  b: s => `\x1b[1m${s}\x1b[0m`,
  dim: s => `\x1b[2m${s}\x1b[0m`,
  g: s => `\x1b[32m${s}\x1b[0m`,
  y: s => `\x1b[33m${s}\x1b[0m`,
  r: s => `\x1b[31m${s}\x1b[0m`,
  cy: s => `\x1b[36m${s}\x1b[0m`,
};

const fmt = n => n.toLocaleString('en-US');
const rule = (ch = '─') => c.dim(ch.repeat(74));

function heading(text) {
  console.log('\n' + c.b(text));
  console.log(rule());
}

async function main() {
  if (OPTS.help) { console.log(HELP); return; }

  const day = pacificDay();
  const ledger = new QuotaLedger();

  console.log(c.b('\n  Google Indexing API — submission tool'));
  console.log(c.dim(`  ${pacificTime()}  ·  quota day ${day}  ·  cap ${CONFIG.dailyQuota}/day`));

  // ---------------------------------------------------------------- key safety
  heading('Key safety');
  const key = assertKeyFile();
  const safety = checkKeySafety();
  console.log(`  Key file       ${CONFIG.keyFile}`);
  console.log(`  Service acct   ${key.clientEmail}`);
  console.log(`  GCP project    ${key.projectId}`);
  if (!safety.inGitRepo) {
    console.log(c.g('  ✓ The key is NOT inside any git repository.'));
  }
  for (const w of safety.warnings) {
    console.log((safety.ok ? c.y('  ! ') : c.r('  ✗ ')) + w);
  }
  const strays = scanForStrayKeys(SITES_ROOT);
  if (strays.length) {
    console.log(c.r(`  ✗ Service-account-shaped JSON tracked in sibling repos:`));
    strays.forEach(s => console.log(c.r(`      ${s}`)));
  } else {
    console.log(c.g('  ✓ No service-account key tracked in any sibling site repo.'));
  }
  console.log(c.g('  ✓ indexing-tool/.gitignore excludes .env and *.json'));

  // ---------------------------------------------------------------- status only
  if (OPTS.status) {
    heading('Ledger');
    console.log(`  Log file            ${CONFIG.logFile}`);
    console.log(`  URLs submitted ever ${fmt(ledger.totalSubmitted())}`);
    console.log(`  Used today          ${fmt(ledger.usedToday(day))} / ${fmt(CONFIG.dailyQuota)}`);
    console.log(`  Remaining today     ${fmt(ledger.remainingToday(day))}`);
    console.log(`  Quota resets in     ${formatDuration(msUntilQuotaReset())}`);
    const days = Object.entries(ledger.data.dailyCounts).sort();
    if (days.length) {
      console.log('\n  Per-day history:');
      days.slice(-14).forEach(([d, n]) => console.log(`    ${d}  ${String(n).padStart(4)}`));
    }
    return;
  }

  // ---------------------------------------------------------------- build queue
  let sites = SITES;
  if (OPTS.site.length) sites = sites.filter(s => OPTS.site.includes(s.domain));
  if (OPTS.exclude.length) sites = sites.filter(s => !OPTS.exclude.includes(s.domain));
  if (!sites.length) {
    console.log(c.r(`\n  No site matches --site ${OPTS.site.join(',')} / --exclude ${OPTS.exclude.join(',')}`));
    process.exitCode = 1;
    return;
  }
  if (OPTS.exclude.length) {
    console.log(c.dim(`\n  Excluded: ${OPTS.exclude.join(', ')}`));
  }
  const badTier = OPTS.tiers.filter(t => !TIERS.includes(t));
  if (badTier.length) {
    console.log(c.r(`\n  Unknown tier(s): ${badTier.join(', ')}. Valid: ${TIERS.join(', ')}`));
    process.exitCode = 1;
    return;
  }
  if (OPTS.tiers.length) console.log(c.dim(`  Tiers: ${OPTS.tiers.join(', ')}`));

  heading('Sitemaps');
  const perSite = [];
  const fetchErrors = [];
  for (const site of sites) {
    try {
      const all = await fetchSitemapUrls(site);
      // Live apex URLs only: never a workers.dev preview or any other host.
      const urls = all.filter(u => new URL(u).hostname === site.domain);
      if (urls.length !== all.length) {
        console.log(c.y(`  ${site.domain}: dropped ${all.length - urls.length} sitemap URL(s) not on ${site.domain}`));
      }
      const prio = prioritise(site, urls);
      const { docs, hasTopicalMap, hasPerUrlData } = prio;
      const rows = OPTS.tiers.length ? prio.rows.filter(r => OPTS.tiers.includes(r.tier)) : prio.rows;
      const batch1 = OPTS.important ? importantBatch(rows) : stagedBatch(rows);
      perSite.push({ site, rows, batch1, docs });
      const src = hasTopicalMap ? 'topical map' : hasPerUrlData ? 'per-URL map' : 'cluster table';
      console.log(`  ${site.domain.padEnd(18)} ${String(urls.length).padStart(3)} URLs  ${c.dim(`(${src}: ${docs.map(d => d.split(/[\\/]/).pop()).join(', ') || 'none'})`)}`);
    } catch (err) {
      fetchErrors.push({ site: site.domain, error: describeError(err) });
      console.log(`  ${site.domain.padEnd(18)} ${c.r('sitemap fetch failed: ' + describeError(err))}`);
    }
  }

  const totalUrls = perSite.reduce((n, p) => n + p.rows.length, 0);

  // Interleave by site so no single site monopolises the head of the queue, while
  // preserving each site's own tier+volume order.
  // PRIORITY_SITES groups go first, in order, then everyone else.
  const isPriority = p => PRIORITY_SITES.some(g => g.includes(p.site.domain));
  const prioFirst = pick => [
    ...PRIORITY_SITES.flatMap(g => interleaveByTier(perSite.filter(p => g.includes(p.site.domain)).map(pick))),
    ...interleaveByTier(perSite.filter(p => !isPriority(p)).map(pick)),
  ];
  const fullQueue = prioFirst(p => p.rows);
  const stagedQueue = prioFirst(p => p.batch1);
  const queue = OPTS.full ? fullQueue : stagedQueue;
  const modeLabel = OPTS.full ? 'FULL' : OPTS.important ? 'IMPORTANT' : 'STAGED (batch 1)';

  // ---------------------------------------------------------------- plan report
  heading(
    OPTS.full ? 'Full priority queue'
    : OPTS.important ? 'IMPORTANT pages — all pillars + spokes with measured volume, no legal'
    : 'STAGED batch 1 — homepage + top 3 pillars per site'
  );

  for (const p of perSite) {
    const list = OPTS.full ? p.rows : p.batch1;
    console.log(`\n  ${c.cy(p.site.domain)} ${c.dim(`(${list.length} of ${p.rows.length} URLs)`)}`);
    list.slice(0, (OPTS.full || OPTS.important) ? 200 : 10).forEach((r, i) => {
      const vol = r.volume ? fmt(r.volume) : '—';
      console.log(
        `    ${String(i + 1).padStart(3)}. ${r.tier.padEnd(8)} ${r.path.padEnd(26)} ` +
        c.dim(`${vol.padStart(9)}/mo ${r.volumeSource}`)
      );
    });
  }

  if (!OPTS.full) {
    const beyond = totalUrls - stagedQueue.length;
    console.log(c.dim(`\n  Held back until --full: ${fmt(beyond)} URLs (spokes, remaining pillars, legal).`));
  }

  // ---------------------------------------------------------------- quota maths
  const remaining = ledger.remainingToday(day);
  // --resubmit: a URL already in the ledger is a candidate again (URL Inspection decides), but
  // never one already submitted on this Pacific day.
  const blocked = r => OPTS.resubmit ? ledger.submittedOn(r.url, day) : ledger.hasBeenSubmitted(r.url);
  const alreadyDone = queue.filter(blocked);
  let candidates = queue.filter(r => !blocked(r));

  // ---------------------------------------------------------------- ownership gate
  // The Indexing API only accepts URLs on properties where the service account is Owner.
  // Anything else would come back 403 and still cost a request, so it never reaches the queue.
  heading('Search Console ownership (service account must be siteOwner)');
  let owners;
  try {
    ({ owners } = await resolveProperties(SITES, await getSearchConsoleClient()));
  } catch (err) {
    if (!OPTS.dryRun) throw new Error(`Ownership check failed, nothing submitted: ${describeError(err)}`);
    console.log(c.y(`  Ownership check unavailable: ${describeError(err)}`));
  }
  const notOwned = owners ? perSite.map(p => p.site.domain).filter(d => !owners.has(d)) : [];
  if (owners) {
    perSite.forEach(p => console.log(`  ${p.site.domain.padEnd(18)} ${owners.has(p.site.domain) ? c.g('siteOwner') : c.r('NOT owner — skipped')}`));
    candidates = candidates.filter(r => owners.has(r.site));
  }
  if (OPTS.limit) candidates = candidates.slice(0, OPTS.limit);

  heading('Quota');
  console.log(`  Cap                      ${fmt(CONFIG.dailyQuota)} publish requests / day (${CONFIG.timezone})`);
  console.log(`  Used today               ${fmt(ledger.usedToday(day))}`);
  console.log(`  Remaining today          ${fmt(remaining)}`);
  console.log(`  Already in ledger        ${fmt(alreadyDone.length)} of this batch — will not be resubmitted`);
  console.log(`  Candidates this run      ${fmt(candidates.length)}`);
  console.log(`  Quota resets in          ${formatDuration(msUntilQuotaReset())}`);

  const willSubmitCount = Math.min(candidates.length, remaining);
  const overflow = Math.max(0, candidates.length - remaining);

  // ---------------------------------------------------------------- dry run
  if (OPTS.dryRun) {
    let inspected = null;
    if (OPTS.inspect) {
      heading('Index status pre-check (URL Inspection API — separate pool)');
      inspected = await runInspection(candidates, OPTS.inspectAll ? Infinity : remaining);
    }

    heading('DRY RUN — what would be submitted today');
    const wouldSkip = [];
    const wouldSubmit = [];
    for (const r of candidates) {
      const ins = inspected?.results.get(r.url);
      if (ins?.checked && ins.indexed) wouldSkip.push({ ...r, ...ins });
      else wouldSubmit.push(r);
    }
    const capped = wouldSubmit.slice(0, remaining);

    console.log(`  Order below is exactly the submission order.\n`);
    capped.forEach((r, i) => {
      const ins = inspected?.results.get(r.url);
      const note = ins ? c.dim(`  [${ins.checked ? (ins.coverageState ?? 'unknown') : 'check failed'}]`) : '';
      console.log(`  ${String(i + 1).padStart(3)}. ${r.site.padEnd(18)} ${r.tier.padEnd(8)} ${r.url}${note}`);
    });

    console.log('\n' + rule());
    console.log(`  ${c.b('Would submit')}            ${fmt(capped.length)}`);
    const skipLabel = inspected
      ? fmt(wouldSkip.length)
      : (OPTS.inspect
          ? c.y('unavailable — index pre-check failed (see above)')
          : c.dim('not checked — pass --inspect'));
    console.log(`  Would skip (indexed)    ${skipLabel}`);
    console.log(`  Already in ledger       ${fmt(alreadyDone.length)}`);
    console.log(`  Quota left after run    ${fmt(Math.max(0, remaining - capped.length))}`);
    console.log(`  Queued for tomorrow     ${fmt(Math.max(0, wouldSubmit.length - capped.length) + (OPTS.full ? 0 : 0))}`);
    if (!OPTS.full) {
      console.log(`  Held for --full         ${fmt(totalUrls - stagedQueue.length)}`);
    }
    if (notOwned.length) console.log(`  Sites skipped (not Owner) ${c.y(notOwned.join(', '))}`);
    console.log(`  ${c.y('No requests were sent to the Indexing API.')}`);
    if (fetchErrors.length) {
      console.log(`\n  ${c.r('Sitemap errors:')}`);
      fetchErrors.forEach(e => console.log(`    ${e.site}: ${e.error}`));
    }
    if (OPTS.json) console.log('\n' + JSON.stringify({ mode: 'dry-run', day, capped, wouldSkip, fetchErrors }, null, 2));
    return;
  }

  // ---------------------------------------------------------------- live run
  if (!candidates.length) {
    console.log(c.g('\n  Nothing to submit — every URL in this batch is already in the ledger.'));
    return;
  }
  if (remaining <= 0) {
    console.log(c.y(`\n  Daily cap already reached. Quota resets in ${formatDuration(msUntilQuotaReset())}.`));
    return;
  }

  let inspected = null;
  if (!OPTS.noInspect) {
    heading('Index status pre-check (URL Inspection API — separate pool)');
    inspected = await runInspection(candidates, OPTS.inspectAll ? Infinity : remaining);
  }

  const skippedIndexed = [];
  let toSubmit = [];
  for (const r of candidates) {
    const ins = inspected?.results.get(r.url);
    if (ins?.checked && ins.indexed) skippedIndexed.push({ ...r, ...ins });
    else toSubmit.push(r);
  }
  const deferred = toSubmit.slice(remaining);
  toSubmit = toSubmit.slice(0, remaining);

  heading(`Publishing ${fmt(toSubmit.length)} URLs — one request every ${CONFIG.publishIntervalMs / 1000}s`);
  const indexing = await getIndexingClient();

  const result = await publishBatch(indexing, toSubmit, ledger, {
    resubmit: OPTS.resubmit,
    onEvent: ev => {
      if (ev.kind === 'submitted') {
        console.log(`  ${c.g('✓')} ${String(ev.index).padStart(3)}/${fmt(toSubmit.length)}  ${ev.row.url}`);
      } else if (ev.kind === 'error') {
        console.log(`  ${c.r('✗')}      ${ev.row.url}`);
        console.log(`        ${c.r(ev.row.error)}`);
      }
    },
  });

  const queuedForTomorrow = [...deferred, ...result.queued];
  const heldForFull = OPTS.full ? 0 : totalUrls - stagedQueue.length;

  ledger.recordRun({
    at: new Date().toISOString(),
    pacificDay: day,
    mode: OPTS.full ? 'full' : OPTS.important ? 'important' : 'staged',
    ...(OPTS.resubmit ? { resubmit: true } : {}),
    submitted: result.submitted.length,
    skippedAlreadyIndexed: skippedIndexed.length,
    skippedAlreadySubmitted: alreadyDone.length,
    errors: result.errors.length,
    queuedForTomorrow: queuedForTomorrow.length,
    stopReason: result.stopReason,
  });
  ledger.save();

  // ---------------------------------------------------------------- run report
  heading('Run report');
  console.log(`  Mode                        ${modeLabel}`);
  console.log(`  ${c.b('Submitted')}                   ${c.g(fmt(result.submitted.length))}`);
  console.log(`  Skipped — already indexed   ${fmt(skippedIndexed.length)}`);
  console.log(`  Skipped — already in ledger ${fmt(alreadyDone.length)}`);
  console.log(`  Errors                      ${result.errors.length ? c.r(fmt(result.errors.length)) : '0'}`);
  console.log(`  Quota used today            ${fmt(ledger.usedToday())} / ${fmt(CONFIG.dailyQuota)}`);
  console.log(`  ${c.b('Quota remaining')}             ${fmt(ledger.remainingToday())}`);
  console.log(`  Queued for tomorrow         ${fmt(queuedForTomorrow.length)}`);
  if (heldForFull) console.log(`  Held back pending --full    ${fmt(heldForFull)}`);
  console.log(`  Quota resets in             ${formatDuration(msUntilQuotaReset())}`);
  console.log(`  Stopped because             ${result.stopReason}`);
  if (notOwned.length) console.log(`  Sites skipped (not Owner)   ${c.y(notOwned.join(', '))}`);

  if (inspected) {
    console.log(`\n  ${c.b('Per site')}  ${c.dim('(indexed / inspected · submitted today in this run · not submitted)')}`);
    for (const p of perSite) {
      const rows = candidates.filter(r => r.site === p.site.domain);
      const checked = rows.filter(r => inspected.results.get(r.url)?.checked);
      const idx = checked.filter(r => inspected.results.get(r.url).indexed).length;
      const sub = result.submitted.filter(r => r.site === p.site.domain).length;
      const left = queuedForTomorrow.filter(r => r.site === p.site.domain).length;
      console.log(`    ${p.site.domain.padEnd(18)} ${String(idx).padStart(3)} / ${String(checked.length).padEnd(3)}  submitted ${String(sub).padStart(3)}  left ${left}`);
    }
  }

  if (skippedIndexed.length) {
    console.log(`\n  ${c.b('Already indexed — quota not spent:')}`);
    skippedIndexed.forEach(r => console.log(`    ${r.url} ${c.dim(`(${r.coverageState})`)}`));
  }
  if (result.errors.length) {
    console.log(`\n  ${c.r('Errors:')}`);
    result.errors.forEach(e => console.log(`    ${e.url}\n      ${c.r(e.error)}`));
  }
  if (queuedForTomorrow.length) {
    console.log(`\n  ${c.b('Queued for tomorrow (first 20):')}`);
    queuedForTomorrow.slice(0, 20).forEach(r => console.log(`    ${r.tier.padEnd(8)} ${r.url}`));
  }
  if (result.stopReason === STOP_REASONS.RATE_LIMITED) {
    console.log(c.y('\n  Stopped on HTTP 429. No retry was attempted, by design.'));
  }
  if (!OPTS.full) {
    console.log(c.dim(
      OPTS.important
        ? '\n  Important-pages mode: legal pages and zero-volume spokes were not submitted.'
        : '\n  Staged mode: nothing beyond batch 1 was submitted. Pass --full to continue.'
    ));
  }

  if (OPTS.json) {
    console.log('\n' + JSON.stringify({
      mode: OPTS.full ? 'full' : OPTS.important ? 'important' : 'staged', day,
      submitted: result.submitted, skippedIndexed, errors: result.errors,
      queuedForTomorrow, quotaRemaining: ledger.remainingToday(),
    }, null, 2));
  }
}

async function runInspection(rows, needed) {
  try {
    const sc = await getSearchConsoleClient();
    const { properties, available } = await resolveProperties(SITES, sc);
    const unmatched = [...properties.entries()].filter(([, v]) => !v).map(([k]) => k);
    console.log(`  Properties visible to the service account: ${available.length}`);
    if (unmatched.length) {
      console.log(c.y(`  No property matched: ${unmatched.join(', ')} — these will be treated as unknown.`));
    }
    const out = await inspectAll(sc, rows, properties, {
      needed,
      onProgress: (row, res, i, n) => {
        const state = res.checked ? (res.indexed ? c.g(res.coverageState) : c.dim(res.coverageState ?? 'not indexed')) : c.y('check failed');
        console.log(`  ${String(i).padStart(3)}/${n}  ${row.url}  ${state}`);
      },
    });
    if (out.rateLimited) console.log(c.y('  Inspection hit HTTP 429 — remaining URLs treated as unknown.'));
    return out;
  } catch (err) {
    console.log(c.y(`  Index pre-check unavailable: ${describeError(err)}`));
    console.log(c.y('  Continuing without it — all candidates treated as not indexed.'));
    return null;
  }
}

/**
 * Tier-major queue: every site's homepage before any pillar, every pillar before any spoke,
 * and so on. Inside a tier, sites are round-robined, each in its own volume order.
 */
function interleaveByTier(lists) {
  const order = OPTS.legalLast ? [...TIERS.filter(t => t !== 'legal'), 'legal'] : TIERS;
  return order.flatMap(t => interleave(lists.map(l => l.filter(r => r.tier === t))));
}

/** Round-robin the per-site lists into one queue. */
function interleave(lists) {
  const out = [];
  const max = Math.max(0, ...lists.map(l => l.length));
  for (let i = 0; i < max; i++) for (const l of lists) if (l[i]) out.push(l[i]);
  return out;
}

main().catch(err => {
  console.error('\n' + c.r('Fatal: ' + (err?.stack || err?.message || String(err))));
  process.exitCode = 1;
});
