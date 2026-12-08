import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from './config.js';

/**
 * Quota ledger.
 *
 * The cap is 200 *publish requests* per calendar day in Pacific time, so the day key is
 * derived with Intl in the configured timezone rather than from the local clock. Every
 * publish attempt that reaches Google is counted, including one that comes back an error:
 * a rejected request still consumed a request. That is the conservative reading and it is
 * the one that keeps the tool under the cap.
 *
 * submission-log.json is the durable record. A URL that has been submitted successfully is
 * never submitted again.
 */

const EMPTY = { version: 1, createdAt: null, submissions: {}, dailyCounts: {}, runs: [], indexnow: [] };

/** 'YYYY-MM-DD' for right now in the quota timezone (default America/Los_Angeles). */
export function pacificDay(date = new Date(), timeZone = CONFIG.timezone) {
  // en-CA gives ISO-ordered parts, so this is a plain YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

/** Human-readable local time in the quota timezone, for the report header. */
export function pacificTime(date = new Date(), timeZone = CONFIG.timezone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short',
  }).format(date);
}

/** Milliseconds until the next Pacific midnight — i.e. when quota resets. */
export function msUntilQuotaReset(date = new Date(), timeZone = CONFIG.timezone) {
  const today = pacificDay(date, timeZone);
  // Walk forward in hour steps until the Pacific day rolls over, then refine to the minute.
  let probe = new Date(date.getTime());
  for (let i = 0; i < 48 && pacificDay(probe, timeZone) === today; i++) {
    probe = new Date(probe.getTime() + 3600_000);
  }
  let lo = new Date(probe.getTime() - 3600_000);
  for (let i = 0; i < 60; i++) {
    const step = new Date(lo.getTime() + 60_000);
    if (pacificDay(step, timeZone) !== today) { lo = step; break; }
    lo = step;
  }
  return Math.max(0, lo.getTime() - date.getTime());
}

export function formatDuration(ms) {
  const mins = Math.round(ms / 60000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

export class QuotaLedger {
  constructor(file = CONFIG.logFile, dailyQuota = CONFIG.dailyQuota) {
    this.file = file;
    this.dailyQuota = dailyQuota;
    this.data = this.#load();
  }

  #load() {
    if (!fs.existsSync(this.file)) {
      return { ...structuredClone(EMPTY), createdAt: new Date().toISOString() };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return {
        version: parsed.version ?? 1,
        createdAt: parsed.createdAt ?? new Date().toISOString(),
        submissions: parsed.submissions ?? {},
        dailyCounts: parsed.dailyCounts ?? {},
        runs: Array.isArray(parsed.runs) ? parsed.runs : [],
        // IndexNow submissions (Bing/Yandex etc.), recorded by hand or script; no daily cap.
        indexnow: Array.isArray(parsed.indexnow) ? parsed.indexnow : [],
      };
    } catch (err) {
      // A corrupt log must never be silently discarded — that would risk resubmitting
      // everything. Refuse to run instead.
      throw new Error(
        `submission-log.json exists but could not be parsed (${err.message}). ` +
        `Refusing to continue: overwriting it would lose the record of what has already ` +
        `been submitted. Inspect or move ${this.file} and rerun.`
      );
    }
  }

  save() {
    const tmp = this.file + '.tmp';
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.file);           // atomic-ish: never a half-written ledger
  }

  usedToday(day = pacificDay()) { return this.data.dailyCounts[day] ?? 0; }

  remainingToday(day = pacificDay()) {
    return Math.max(0, this.dailyQuota - this.usedToday(day));
  }

  /** True when this URL has already been published successfully at some point. */
  hasBeenSubmitted(url) {
    const rec = this.data.submissions[url];
    return Boolean(rec && rec.ok);
  }

  /** True when this URL was published successfully on the given Pacific day. */
  submittedOn(url, day = pacificDay()) {
    const rec = this.data.submissions[url];
    return Boolean(rec && rec.ok && rec.lastStatus === 200 && rec.pacificDay === day);
  }

  getRecord(url) { return this.data.submissions[url]; }

  /** Count one publish attempt against today's cap and record its outcome. */
  recordAttempt(url, { ok, status, error = null, type = 'URL_UPDATED', day = pacificDay() }) {
    this.data.dailyCounts[day] = (this.data.dailyCounts[day] ?? 0) + 1;

    const now = new Date().toISOString();
    const prev = this.data.submissions[url];
    this.data.submissions[url] = {
      url,
      type,
      ok: Boolean(ok) || Boolean(prev?.ok),
      firstSubmitted: prev?.firstSubmitted ?? (ok ? now : null),
      lastAttempt: now,
      lastStatus: status ?? null,
      attempts: (prev?.attempts ?? 0) + 1,
      pacificDay: day,
      lastError: ok ? null : error,
    };
  }

  recordRun(summary) {
    this.data.runs.push(summary);
    if (this.data.runs.length > 200) this.data.runs = this.data.runs.slice(-200);
  }

  totalSubmitted() {
    return Object.values(this.data.submissions).filter(r => r.ok).length;
  }
}
