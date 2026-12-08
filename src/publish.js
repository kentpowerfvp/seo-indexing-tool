import { describeError, statusOf, sleep } from './google.js';
import { CONFIG } from './config.js';
import { pacificDay } from './quota.js';

/**
 * Publishing.
 *
 * POST https://indexing.googleapis.com/v3/urlNotifications:publish
 * body: { "url": "...", "type": "URL_UPDATED" }
 *
 * Rules enforced here, in order of how much damage breaking them would do:
 *   1. Never exceed the daily cap. The ledger is checked before every single request and
 *      written after every single request, so a crash mid-run cannot lose the count.
 *   2. On 429, stop cleanly. No retry, no backoff, no continuing to the next URL — a 429
 *      means the pool is gone and every further request would be wasted.
 *   3. One request every PUBLISH_INTERVAL_MS (2s default).
 *   4. Never resubmit a URL the ledger already has as successfully submitted — unless the
 *      caller passes `resubmit` (URL Inspection says it is not indexed), and never twice in
 *      one Pacific day.
 */

export const STOP_REASONS = {
  QUOTA_EXHAUSTED: 'daily cap reached',
  RATE_LIMITED: 'HTTP 429 from the Indexing API',
  BATCH_COMPLETE: 'batch complete',
};

export async function publishUrl(indexing, url, type = 'URL_UPDATED') {
  const res = await indexing.urlNotifications.publish({ requestBody: { url, type } });
  return res.data;
}

/**
 * Submit rows in order. Returns a full account of what happened, including everything that
 * did not get submitted and why, so the caller can report "queued for tomorrow" honestly.
 */
export async function publishBatch(indexing, rows, ledger, {
  intervalMs = CONFIG.publishIntervalMs,
  type = 'URL_UPDATED',
  resubmit = false,
  onEvent,
} = {}) {
  const submitted = [];
  const errors = [];
  const queued = [];
  let stopReason = STOP_REASONS.BATCH_COMPLETE;
  let stoppedAt = null;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const day = pacificDay();

    // Re-read the cap every iteration: a long run can cross Pacific midnight, and the
    // day key changing mid-run is correct behaviour, not an edge case to paper over.
    if (ledger.remainingToday(day) <= 0) {
      stopReason = STOP_REASONS.QUOTA_EXHAUSTED;
      stoppedAt = i;
      queued.push(...rows.slice(i));
      break;
    }

    // --resubmit lets a URL go again on a later day (the caller has confirmed it is not
    // indexed); a URL already submitted today is never sent twice.
    if (resubmit ? ledger.submittedOn(row.url, day) : ledger.hasBeenSubmitted(row.url)) {
      onEvent?.({ kind: 'already-submitted', row });
      continue;
    }

    if (submitted.length > 0 || errors.length > 0) await sleep(intervalMs);

    try {
      const data = await publishUrl(indexing, row.url, type);
      ledger.recordAttempt(row.url, { ok: true, status: 200, type, day });
      ledger.save();
      const entry = {
        ...row,
        notifyTime: data?.urlNotificationMetadata?.latestUpdate?.notifyTime ?? null,
      };
      submitted.push(entry);
      onEvent?.({ kind: 'submitted', row: entry, index: submitted.length });
    } catch (err) {
      const status = statusOf(err);
      const message = describeError(err);

      ledger.recordAttempt(row.url, { ok: false, status, error: message, type, day });
      ledger.save();

      const entry = { ...row, status, error: message };
      errors.push(entry);
      onEvent?.({ kind: 'error', row: entry });

      // 429: stop cleanly, do not retry, do not continue.
      if (status === 429) {
        stopReason = STOP_REASONS.RATE_LIMITED;
        stoppedAt = i;
        queued.push(...rows.slice(i + 1));
        break;
      }
    }
  }

  return { submitted, errors, queued, stopReason, stoppedAt };
}
