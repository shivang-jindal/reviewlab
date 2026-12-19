#!/usr/bin/env node
/**
 * cli.js — reviewlab v0 command line.
 *
 *   profile build   reviews JSON fixture or GitHub REST (injected fetch,
 *                   real mode opt-in with --token)
 *   run / explain   diff -> candidates -> policy funnel -> draft review
 *   feedback        👍/👎/nit verdicts -> .reviewlab/overlay.json
 *   note            repo convention text -> overlay
 *   cap             /rl more|less -> hard-cap delta in the overlay
 *   audit           replay the pipeline over historical PRs, score vs humans
 *
 * Exit codes: 0 ok · 1 policy-blocked / nothing-to-post (or fetch failed,
 * or audit gate failed) · 2 usage error.
 *
 * fetch and the clock are injected (deps); tests never touch the network.
 * v0 is dry-run only: posting is deferred and documented as such.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProfile, MIN_CORPUS_REVIEWS } from './profile.js';
import { fetchReviewsCorpus, fetchPrDiff, GitHubError } from './github.js';
import { runPipeline } from './run.js';
import { renderFunnel, renderSarif } from './emit.js';
import { runAudit, renderAudit, AuditError } from './audit.js';
import {
  DEFAULT_OVERLAY_PATH, readOverlay, writeOverlay, recordVerdict, addNote,
  adjustCap, parseCommentId, OverlayError, CAP_DIRECTIONS,
} from './feedback.js';

export const VERSION = '0.1.0';

const HELP = `reviewlab ${VERSION} — AI first-pass code review that sounds like you.

usage:
  reviewlab profile build --reviews <file> [--out <file>] [--subject-id <id>]
  reviewlab profile build --github <owner/repo> --pr <n> --token <t> [--out <file>]
  reviewlab profile show <file> [--json]
  reviewlab run --diff <file> --profile <file> [--explain] [--format md|json|sarif]
  reviewlab run --pr <n> --github <owner/repo> --token <t> --profile <file>
  reviewlab explain <same flags as run>       run and print the policy funnel
  reviewlab feedback <comment-id> --up|--down|--nit [--overlay <file>]
  reviewlab note "<convention text>" [--overlay <file>]
  reviewlab cap more|less|reset [--overlay <file>]
  reviewlab audit --corpus <file> --profile <file> [--format md|json]
                  [--min-precision <n>] [--min-recall <n>] [--adjacency <n>]
                  [--overlay <file>]
  reviewlab --help | --version

run options:
  --diff <file>          unified diff to review (untrusted data)
  --pr <n>               real mode: fetch PR #n (needs --github + --token)
  --profile <file>       style profile (default: .reviewlab/profile.json,
                         then profile.json)
  --overlay <file>       feedback overlay (default: .reviewlab/overlay.json)
  --explain              print the full policy funnel (N -> M -> K)
  --format md|json|sarif output format (default md; sarif = SARIF 2.1.0)
  --min-severity <s>     low | medium | high (default medium)
  --min-confidence <n>   0..1 (default 0.75)
  --hard-cap <n>         override the profile's p90 hard cap
  --skip <substr>        extra skip-list pattern (repeatable, comma-separated)
  --dry-run              default in v0; posts are deferred, flag is a no-op
  --post                 rejected in v0 (posting not implemented)

cap:
  more|less              adjust the hard cap by ±1 (floor 1, ceiling p90)
  reset                  drop the delta (back to the profile's hard cap)
  --hard-cap on run wins over the stored delta

audit:
  --corpus <file>        historical PRs: { repo?, prs: [{ id?, diff, comments }] }
  --min-precision <n>    gate: aggregate precision must be >= n (0..1)
  --min-recall <n>       gate: aggregate recall must be >= n (0..1)
  --adjacency <n>        max line distance for a match (default 3)

exit codes:
  0  success (review emitted / command completed / audit gates passed)
  1  policy blocked: nothing to post (or upstream fetch failed, or an audit
     gate failed)
  2  usage error

v0: dry-run only — nothing is ever posted. Candidates come from deterministic
heuristics behind the future LLM interface; the policy filter is the product.`;

const BOOLEAN_FLAGS = new Set([
  'help', 'version', 'explain', 'dry-run', 'up', 'down', 'nit', 'post',
]);

// Flags documented as repeatable (`--skip a --skip b`). parseArgs keeps every
// occurrence as an array instead of silently letting the last one win.
const REPEATABLE_FLAGS = new Set(['skip']);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        const key = a.slice(2, eq);
        const val = a.slice(eq + 1);
        flags[key] = REPEATABLE_FLAGS.has(key) && flags[key] !== undefined
          ? [].concat(flags[key], val)
          : val;
        continue;
      }
      const key = a.slice(2);
      const next = argv[i + 1];
      // `-1` / `-0.5` are VALUES, not flags — without the numeric lookahead,
      // `--hard-cap -1` set the flag to true and left "-1" as a confusing
      // positional argument
      const nextIsValue = next !== undefined && (!next.startsWith('-') || /^-\d/.test(next));
      if (!BOOLEAN_FLAGS.has(key) && nextIsValue) {
        flags[key] = REPEATABLE_FLAGS.has(key) && flags[key] !== undefined
          ? [].concat(flags[key], next)
          : next;
        i++;
      } else {
        flags[key] = true;
      }
      continue;
    }
    if (a === '-h') { flags.help = true; continue; }
    if (a === '-v') { flags.version = true; continue; }
    positional.push(a);
  }
  return { flags, positional };
}

function checkFlags(flags, allowed) {
  const unknown = Object.keys(flags).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new UsageError(`unknown option${unknown.length > 1 ? 's' : ''}: ${unknown.map((k) => `--${k}`).join(', ')}`);
  }
}

class UsageError extends Error {
  constructor(msg) {
    super(msg);
    this.name = 'UsageError';
  }
}

function readFileOrThrow(p, what) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    throw new UsageError(`cannot read ${what}: ${p}`);
  }
}

function parseJsonOrThrow(text, what) {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new UsageError(`invalid JSON in ${what}: ${err.message}`);
  }
}

function loadProfile(flags) {
  const p = flags.profile ?? path.join('.reviewlab', 'profile.json');
  let text;
  try {
    text = fs.readFileSync(p, 'utf8');
  } catch {
    const alt = flags.profile ? null : 'profile.json';
    if (!alt) throw new UsageError(`cannot read profile: ${p}`);
    try {
      text = fs.readFileSync(alt, 'utf8');
    } catch {
      throw new UsageError(`cannot read profile: ${p} (or ${alt}); run "reviewlab profile build" first`);
    }
  }
  return parseJsonOrThrow(text, 'profile');
}

/** Positive integer or undefined; NaN used to slip past the corpus minimum. */
function parseMinReviews(raw) {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new UsageError(`invalid --min-reviews: ${raw} (expected a positive integer)`);
  }
  return n;
}

function loadOverlay(flags) {
  const p = flags.overlay ?? DEFAULT_OVERLAY_PATH;
  if (!fs.existsSync(p)) {
    if (flags.overlay) throw new UsageError(`cannot read overlay: ${p}`);
    return null;
  }
  try {
    return readOverlay(p);
  } catch (e) {
    // A corrupt/wrong-shaped overlay is its own clear error (OverlayError,
    // handled in main); anything else is an unreadable path.
    if (e instanceof OverlayError) throw e;
    if (flags.overlay) throw new UsageError(`cannot read overlay: ${p}`);
    return null;
  }
}

function requireGithubArgs(flags) {
  if (!flags.github || typeof flags.github !== 'string' || !/^[^/]+\/[^/]+$/.test(flags.github)) {
    throw new UsageError('--github <owner/repo> is required for real mode');
  }
  if (!flags.token || typeof flags.token !== 'string') {
    throw new UsageError('--token is required for real mode (real mode is opt-in)');
  }
  if (!flags.pr) throw new UsageError('--pr <n> is required for real mode');
  const pr = Number(flags.pr);
  if (!Number.isInteger(pr) || pr < 1) throw new UsageError(`invalid --pr: ${flags.pr}`);
  const [owner, repo] = flags.github.split('/');
  return { owner, repo, pr };
}

/* ------------------------------------------------------------------ */

async function cmdProfileBuild(flags, deps) {
  checkFlags(flags, new Set([
    'reviews', 'out', 'github', 'pr', 'token', 'subject-id', 'min-reviews',
  ]));
  const out = flags.out ?? 'profile.json';
  let corpus;
  let source;
  if (flags.reviews) {
    source = 'fixture';
    const text = readFileOrThrow(flags.reviews, 'reviews file');
    corpus = parseJsonOrThrow(text, 'reviews file');
  } else if (flags.github) {
    source = 'github';
    const { owner, repo, pr } = requireGithubArgs(flags);
    try {
      corpus = await fetchReviewsCorpus({
        fetch: deps.fetch, token: flags.token, owner, repo, pr, now: deps.now,
      });
    } catch (err) {
      if (err instanceof GitHubError || err instanceof TypeError) {
        deps.stderr(`error: github fetch failed: ${err.message}`);
        return 1;
      }
      throw err;
    }
  } else {
    throw new UsageError('profile build needs --reviews <file> or --github <owner/repo> --pr <n> --token');
  }

  const profile = buildProfile(corpus, {
    now: deps.now,
    source,
    subjectId: flags['subject-id'],
    minReviews: parseMinReviews(flags['min-reviews']),
  });

  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(profile, null, 2)}\n`, 'utf8');

  const s = profile.style;
  deps.stdout('profile build');
  for (const line of profileSummaryLines(profile, out)) deps.stdout(line);
  for (const w of profile.warnings ?? []) deps.stderr(`warning: ${w}`);
  if (profile.fallback) {
    deps.stderr(`warning: fallback profile in effect (need >= ${MIN_CORPUS_REVIEWS} reviews for a learned profile)`);
  }
  return 0;
}

/** The shared human summary of a profile (build writes it, show prints it). */
function profileSummaryLines(profile, sourceLabel) {
  const s = profile.style ?? {};
  const corpus = profile.corpus ?? {};
  return [
    `  ├─ learning from ${corpus.reviews ?? 0} merged reviews (${corpus.comments ?? 0} comments, source: ${corpus.source ?? sourceLabel ?? 'unknown'})`,
    `  ├─ verbosity: median ${profile.verbosity?.commentsPerPrMedian} comments/PR, p90 = ${profile.verbosity?.p90} (hardCap ${profile.verbosity?.hardCap})`,
    `  ├─ focus order: ${(profile.focusOrder ?? []).join(' → ') || '(none)'}`,
    `  ├─ always flags: ${(profile.alwaysFlag ?? []).map((e) => `${e.id} (${e.weight})`).join(', ') || '(none)'}`,
    `  ├─ never flags: ${(profile.neverFlag ?? []).map((e) => e.id).join(', ') || '(none)'}`,
    `  ├─ blind spots: ${(profile.blindSpots ?? []).join(', ') || '(none detected)'}`,
    `  ├─ style: ${s.tone}, questions ${Math.round((s.questionRatio ?? 0) * 100)}%, emoji ${s.emoji ? 'yes' : 'no'}, code suggestions ${Math.round((s.suggestionRate ?? 0) * 100)}%`,
    `  └─ wrote ${sourceLabel}`,
  ];
}

/**
 * `profile show <file> [--json]` - inspect a built profile without rebuilding:
 * the same summary `profile build` prints, or the raw JSON for tooling.
 */
function cmdProfileShow(flags, positional, deps) {
  checkFlags(flags, new Set(['json']));
  const file = positional[0];
  if (!file) throw new UsageError('usage: reviewlab profile show <file> [--json]');
  const text = readFileOrThrow(file, 'profile file');
  const profile = parseJsonOrThrow(text, 'profile file');
  if (flags.json) {
    deps.stdout(`${JSON.stringify(profile, null, 2)}\n`);
    return 0;
  }
  deps.stdout(`profile show ${file}`);
  for (const line of profileSummaryLines(profile, file)) deps.stdout(line);
  for (const w of profile.warnings ?? []) deps.stderr(`warning: ${w}`);
  return 0;
}

async function cmdRun(flags, positional, deps, { forceExplain } = {}) {
  checkFlags(flags, new Set([
    'diff', 'pr', 'github', 'token', 'profile', 'overlay', 'explain', 'format',
    'min-severity', 'min-confidence', 'hard-cap', 'skip', 'dry-run', 'post',
  ]));

  if (flags.post) {
    throw new UsageError('--post is not implemented in v0: reviews are dry-run only (see README "v0 status")');
  }
  const explain = Boolean(flags.explain) || forceExplain;
  const format = flags.format ?? 'md';
  if (format !== 'md' && format !== 'json' && format !== 'sarif') throw new UsageError(`invalid --format: ${format} (use md|json|sarif)`);

  const profile = loadProfile(flags);

  let diffText;
  if (flags.diff) {
    diffText = readFileOrThrow(flags.diff, 'diff file');
  } else if (flags.pr) {
    const { owner, repo, pr } = requireGithubArgs(flags);
    try {
      diffText = await fetchPrDiff({ fetch: deps.fetch, token: flags.token, owner, repo, pr });
    } catch (err) {
      deps.stderr(`error: github fetch failed: ${err.message}`);
      return 1;
    }
  } else {
    throw new UsageError('run needs --diff <file> or --pr <n> (with --github + --token)');
  }

  const config = {};
  if (flags['min-severity']) {
    const s = String(flags['min-severity']);
    if (!['low', 'medium', 'high'].includes(s)) throw new UsageError(`invalid --min-severity: ${s}`);
    config.minSeverity = s;
  }
  if (flags['min-confidence'] !== undefined) {
    const n = Number(flags['min-confidence']);
    if (!Number.isFinite(n) || n < 0 || n > 1) throw new UsageError(`invalid --min-confidence: ${flags['min-confidence']}`);
    config.minConfidence = n;
  }
  if (flags['hard-cap'] !== undefined) {
    const n = Number(flags['hard-cap']);
    if (!Number.isInteger(n) || n < 1) throw new UsageError(`invalid --hard-cap: ${flags['hard-cap']}`);
    config.hardCap = n;
  }
  if (flags.skip) {
    // --skip is repeatable and comma-separated: every occurrence contributes.
    config.skipList = [].concat(flags.skip)
      .flatMap((s) => String(s).split(','))
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const overlay = loadOverlay(flags);
  const result = runPipeline({
    diffText, profile, overlay, now: deps.now, config,
  });

  if (format === 'json') {
    deps.stdout(JSON.stringify(result.review.json, null, 2));
  } else if (format === 'sarif') {
    deps.stdout(JSON.stringify(renderSarif(result.review.json), null, 2));
  } else {
    if (explain) {
      deps.stdout(renderFunnel(result.funnel, result.suppressed));
      deps.stdout('');
    }
    deps.stdout(result.review.markdown);
    if (explain || result.funnel.emitted > 0) {
      deps.stdout('');
      deps.stdout(`dry-run: ${result.funnel.emitted} comment(s) ready; posting deferred in v0.`);
    }
  }

  return result.funnel.emitted > 0 ? 0 : 1;
}

async function cmdFeedback(flags, positional, deps) {
  checkFlags(flags, new Set(['overlay', 'up', 'down', 'nit']));
  const id = positional[0];
  if (!id) throw new UsageError('feedback needs a comment id (see `id:` line in a draft review)');
  if (positional.length > 1) throw new UsageError(`unexpected extra argument: ${positional[1]}`);
  if (!parseCommentId(id)) {
    throw new UsageError(`invalid comment id (expected rl:<generator>:<topic>:<file>:<line>): ${id}`);
  }
  const verdicts = ['up', 'down', 'nit'].filter((v) => flags[v]);
  if (verdicts.length !== 1) throw new UsageError('feedback needs exactly one of --up, --down, --nit');
  const overlayPath = flags.overlay ?? DEFAULT_OVERLAY_PATH;
  const overlay = readOverlay(overlayPath);
  const res = recordVerdict(overlay, id, verdicts[0], { now: deps.now });
  writeOverlay(overlayPath, overlay);
  deps.stdout(
    `recorded ${res.verdict} for topic ${res.topic} → weight ${res.weight}` +
    (res.nitCount ? ` (nit ${res.nitCount}/3)` : '') +
    ` · overlay: ${overlayPath}`,
  );
  if (res.neverFlagged) {
    deps.stdout(`topic ${res.topic} is now in the neverFlag overlay — its comments are dropped.`);
  }
  return 0;
}

async function cmdNote(flags, positional, deps) {
  checkFlags(flags, new Set(['overlay']));
  const text = positional.join(' ').trim();
  if (!text) throw new UsageError('note needs text: reviewlab note "we never use any"');
  const overlayPath = flags.overlay ?? DEFAULT_OVERLAY_PATH;
  const overlay = readOverlay(overlayPath);
  const note = addNote(overlay, text, { now: deps.now });
  writeOverlay(overlayPath, overlay);
  deps.stdout(`recorded note: ${note.text} · overlay: ${overlayPath}`);
  return 0;
}

async function cmdCap(flags, positional, deps) {
  checkFlags(flags, new Set(['overlay']));
  const direction = positional[0];
  if (!direction) throw new UsageError('cap needs a direction: more | less | reset');
  if (positional.length > 1) throw new UsageError(`unexpected extra argument: ${positional[1]}`);
  if (!CAP_DIRECTIONS.includes(direction)) {
    throw new UsageError(`invalid cap direction: ${direction} (use ${CAP_DIRECTIONS.join('|')})`);
  }
  const overlayPath = flags.overlay ?? DEFAULT_OVERLAY_PATH;
  const overlay = readOverlay(overlayPath);
  const res = adjustCap(overlay, direction);
  writeOverlay(overlayPath, overlay);
  const sign = res.capDelta > 0 ? '+' : '';
  deps.stdout(
    `hard-cap delta: ${sign}${res.capDelta} (${direction}) · ` +
    `applied at run time against the profile cap (floor 1, ceiling p90) · overlay: ${overlayPath}`,
  );
  return 0;
}

/** 0..1 fraction flag with a clear usage error. */
function parseFraction(raw, name) {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw new UsageError(`invalid --${name}: ${raw} (expected a number in 0..1)`);
  }
  return n;
}

async function cmdAudit(flags, deps) {
  checkFlags(flags, new Set([
    'corpus', 'profile', 'overlay', 'format', 'min-precision', 'min-recall', 'adjacency',
  ]));
  if (!flags.corpus) throw new UsageError('audit needs --corpus <file>');
  const format = flags.format ?? 'md';
  if (format !== 'md' && format !== 'json') throw new UsageError(`invalid --format: ${format} (use md|json)`);

  let adjacency;
  if (flags.adjacency !== undefined) {
    adjacency = Number(flags.adjacency);
    if (!Number.isInteger(adjacency) || adjacency < 0) {
      throw new UsageError(`invalid --adjacency: ${flags.adjacency} (expected a non-negative integer)`);
    }
  }

  const corpus = parseJsonOrThrow(readFileOrThrow(flags.corpus, 'audit corpus'), 'audit corpus');
  const profile = loadProfile(flags);
  const overlay = loadOverlay(flags);
  const report = runAudit({
    corpus,
    profile,
    overlay,
    now: deps.now,
    adjacency,
    minPrecision: parseFraction(flags['min-precision'], 'min-precision'),
    minRecall: parseFraction(flags['min-recall'], 'min-recall'),
  });

  deps.stdout(format === 'json' ? JSON.stringify(report, null, 2) : renderAudit(report));
  return report.pass ? 0 : 1;
}

/* ------------------------------------------------------------------ */

export async function main(argv, deps = {}) {
  const out = deps.stdout ?? ((s) => console.log(s));
  const err = deps.stderr ?? ((s) => console.error(s));
  const d = {
    stdout: out,
    stderr: err,
    fetch: deps.fetch,
    now: deps.now ?? (() => new Date()),
  };

  const { flags, positional } = parseArgs(argv);

  try {
    if (flags.help || positional[0] === 'help') {
      out(HELP);
      return 0;
    }
    if (flags.version) {
      out(`reviewlab ${VERSION}`);
      return 0;
    }

    const cmd = positional[0];
    const sub = positional[1];

    if (cmd === 'profile') {
      if (sub === 'build') return await cmdProfileBuild(flags, d);
      if (sub === 'show') return cmdProfileShow(flags, positional.slice(2), d);
      throw new UsageError('usage: reviewlab profile build --reviews <file> | --github <o/r> --pr <n> --token <t>\n       reviewlab profile show <file> [--json]');
    }
    if (cmd === 'run') {
      return await cmdRun(flags, positional.slice(1), d, { forceExplain: false });
    }
    if (cmd === 'explain') {
      return await cmdRun(flags, positional.slice(1), d, { forceExplain: true });
    }
    if (cmd === 'feedback') {
      return await cmdFeedback(flags, positional.slice(1), d);
    }
    if (cmd === 'note') {
      return await cmdNote(flags, positional.slice(1), d);
    }
    if (cmd === 'cap') {
      return await cmdCap(flags, positional.slice(1), d);
    }
    if (cmd === 'audit') {
      return await cmdAudit(flags, d);
    }
    if (cmd === undefined) {
      out(HELP);
      return 0;
    }
    throw new UsageError(`unknown command: ${cmd} (try --help)`);
  } catch (e) {
    if (e instanceof UsageError) {
      err(`error: ${e.message}`);
      err('run with --help for usage');
      return 2;
    }
    if (e instanceof OverlayError || e instanceof AuditError) {
      // User-owned file, user-fixable: a clean message, not a stack trace.
      err(`error: ${e.message}`);
      return 2;
    }
    err(`error: ${e?.stack ?? e}`);
    return 1;
  }
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    const a = fs.realpathSync(process.argv[1]);
    const b = fs.realpathSync(fileURLToPath(import.meta.url));
    const eq = process.platform === 'win32'
      ? (x, y) => x.toLowerCase() === y.toLowerCase()
      : (x, y) => x === y;
    return eq(a, b);
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (e) => {
      console.error(e?.stack ?? String(e));
      process.exitCode = 1;
    },
  );
}
