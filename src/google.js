import fs from 'node:fs';
import { google } from 'googleapis';
import { CONFIG, SCOPE_INDEXING, SCOPE_SEARCHCONSOLE } from './config.js';

/**
 * Auth.
 *
 * Two separate clients, deliberately. The publishing client holds exactly one scope —
 * https://www.googleapis.com/auth/indexing — so nothing in the submission path can reach
 * any other API. The read-only Search Console client is what checks index status, and it
 * draws on a different daily pool (~2,000 URL inspections/day).
 */

export function assertKeyFile() {
  if (!CONFIG.keyFile) {
    throw new Error('GOOGLE_APPLICATION_CREDENTIALS is not set. Copy .env.example to .env and set it.');
  }
  if (!fs.existsSync(CONFIG.keyFile)) {
    throw new Error(`Service-account key not found at: ${CONFIG.keyFile}`);
  }
  const key = JSON.parse(fs.readFileSync(CONFIG.keyFile, 'utf8'));
  if (key.type !== 'service_account' || !key.client_email || !key.private_key) {
    throw new Error(`${CONFIG.keyFile} does not look like a service-account key.`);
  }
  return { clientEmail: key.client_email, projectId: key.project_id };
}

function authFor(scopes) {
  return new google.auth.GoogleAuth({ keyFile: CONFIG.keyFile, scopes });
}

export async function getIndexingClient() {
  const auth = await authFor([SCOPE_INDEXING]).getClient();
  return google.indexing({ version: 'v3', auth });
}

export async function getSearchConsoleClient() {
  const auth = await authFor([SCOPE_SEARCHCONSOLE]).getClient();
  return google.searchconsole({ version: 'v1', auth });
}

/**
 * Map each domain to the Search Console property string the service account can actually
 * read. Prefers a domain property (sc-domain:example.com) and falls back to a URL-prefix
 * property. Listing sites costs nothing against either quota pool.
 */
export async function resolveProperties(sites, searchconsole) {
  let entries = [];
  try {
    const res = await searchconsole.sites.list({});
    entries = res.data.siteEntry ?? [];
  } catch (err) {
    throw new Error(`Could not list Search Console properties: ${describeError(err)}`);
  }
  const available = entries.map(e => e.siteUrl);
  const level = new Map(entries.map(e => [e.siteUrl, e.permissionLevel]));

  const out = new Map();
  const owners = new Set();
  for (const site of sites) {
    const domainProp = `sc-domain:${site.domain}`;
    const candidates = [
      domainProp,
      `https://${site.domain}/`,
      `https://www.${site.domain}/`,
      `http://${site.domain}/`,
    ];
    const found = candidates.find(c => available.includes(c));
    out.set(site.domain, found ?? null);
    if (candidates.some(c => level.get(c) === 'siteOwner')) owners.add(site.domain);
  }
  return { properties: out, available, owners };
}

/** Pull a usable message and HTTP status out of a googleapis error. */
export function describeError(err) {
  const status = err?.response?.status ?? err?.code ?? null;
  const body = err?.response?.data;
  const msg =
    body?.error?.message ??
    body?.error_description ??
    err?.message ??
    String(err);
  return status ? `HTTP ${status}: ${msg}` : msg;
}

export function statusOf(err) {
  const s = err?.response?.status ?? err?.code;
  return typeof s === 'number' ? s : null;
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));
