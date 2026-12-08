import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { CONFIG, ROOT } from './config.js';

/**
 * Key safety check.
 *
 * Two questions, both worth answering out loud on every run:
 *   1. Does the key sit inside a git working tree? If it does, one `git add .` leaks it.
 *   2. If it does, is it actually ignored / already tracked?
 * Also checks that this tool's own .gitignore covers .env and *.json key files.
 */

function git(args, cwd) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

export function checkKeySafety(keyFile = CONFIG.keyFile) {
  const result = {
    keyFile,
    exists: fs.existsSync(keyFile),
    inGitRepo: false,
    repoRoot: null,
    ignored: null,
    tracked: null,
    warnings: [],
    ok: true,
  };
  if (!result.exists) {
    result.ok = false;
    result.warnings.push(`Key file not found at ${keyFile}`);
    return result;
  }

  const dir = path.dirname(keyFile);
  const top = git(['rev-parse', '--show-toplevel'], dir);
  if (top) {
    result.inGitRepo = true;
    result.repoRoot = path.resolve(top);
    result.tracked = git(['ls-files', '--error-unmatch', keyFile], result.repoRoot) !== null;
    result.ignored = git(['check-ignore', '-q', keyFile], result.repoRoot) !== null;

    result.ok = false;
    result.warnings.push(
      `The service-account key is INSIDE a git repository: ${result.repoRoot}`
    );
    if (result.tracked) {
      result.warnings.push('The key is TRACKED by git. Remove it from history before pushing anywhere.');
    } else if (!result.ignored) {
      result.warnings.push('The key is untracked but NOT ignored — a `git add .` would commit it.');
    } else {
      result.warnings.push('The key is gitignored, so it will not be committed by accident. Still better moved out of the tree.');
      result.ok = true;
    }
  }

  // This tool's own .gitignore
  const gi = path.join(ROOT, '.gitignore');
  if (!fs.existsSync(gi)) {
    result.warnings.push('indexing-tool/.gitignore is missing.');
    result.ok = false;
  } else {
    const text = fs.readFileSync(gi, 'utf8');
    if (!/^\.env\s*$/m.test(text)) {
      result.warnings.push('indexing-tool/.gitignore does not exclude .env');
      result.ok = false;
    }
    if (!/^\*\.json\s*$/m.test(text)) {
      result.warnings.push('indexing-tool/.gitignore does not exclude *.json key files');
      result.ok = false;
    }
  }
  return result;
}

/** Scan sibling site repos for a stray copy of a service-account key. */
export function scanForStrayKeys(parentDir) {
  const hits = [];
  let entries = [];
  try { entries = fs.readdirSync(parentDir, { withFileTypes: true }); } catch { return hits; }

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const repo = path.join(parentDir, e.name);
    if (!fs.existsSync(path.join(repo, '.git'))) continue;
    const tracked = git(['ls-files'], repo);
    if (!tracked) continue;
    for (const f of tracked.split('\n')) {
      if (!/\.json$/i.test(f)) continue;
      if (!/(service[-_]?account|credential|indexing2?-api|gcloud|-key\.json$)/i.test(f)) continue;
      hits.push(path.join(e.name, f));
    }
  }
  return hits;
}
