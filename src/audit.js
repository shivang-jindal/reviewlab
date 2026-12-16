/**
 * audit.js — the evaluation harness (SPEC §9).
 *
 * `reviewlab audit` replays the pipeline over historical PRs where human
 * reviews are ground truth, blinded to those reviews, and scores the draft:
 *
 *   precision  of the bot's comments, how many overlap a human comment
 *              (same file, nearby line, same topic or similar text)
 *   recall     of the human comments, how many the bot also raised
 *   noise      bot comments with no human counterpart (1 - precision)
 *
 * Corpus schema (JSON):
 *   {
 *     "repo": "acme/widget",                       // optional label
 *     "prs": [{
 *       "id": 101,                                 // optional, defaults to index
 *       "diff": "<unified diff text>",             // required
 *       "comments": [                              // human ground truth
 *         { "path": "src/a.ts", "line": 12, "body": "Handle this error" }
 *       ]
 *     }]
 *   }
 *
 * Matching is deterministic and greedy: same normalized path, line distance
 * <= adjacency (default 3), and either the same theme topic or concern/body
 * cosine similarity >= minTextSimilarity (default 0.5). Topic matches rank
 * first, then text similarity, then the closest line. Each bot comment and
 * each human comment is used at most once.
 *
 * Metrics with an empty denominator are `null` ("n/a"), never a fake 0 or 1:
 * a bot that says nothing has no precision to speak of, and a gate on a null
 * metric passes vacuously (use a recall gate to catch silence).
 *
 * Style-match (blind human rating) is not part of the v0 harness; it needs
 * human raters and is documented as deferred.
 */

import { runPipeline } from './run.js';
import { primaryTheme, contentTokens } from './themes.js';
import { cosineFromTokens, cmpStr, round, isoFrom } from './util.js';
import { normPath } from './diff.js';

export const DEFAULT_ADJACENCY = 3;
export const DEFAULT_MIN_TEXT_SIMILARITY = 0.5;
export const METRIC_DIGITS = 3;

export class AuditError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AuditError';
  }
}

/**
 * Validate the corpus shape before any pipeline work: it is user-owned file
 * data, so a clear AuditError beats a crash halfway through PR 37.
 */
export function validateAuditCorpus(corpus, label = 'audit corpus') {
  const bad = (msg) => {
    throw new AuditError(`invalid ${label}: ${msg}`);
  };
  if (corpus === null || typeof corpus !== 'object' || Array.isArray(corpus)) {
    bad('expected a JSON object');
  }
  if (corpus.repo !== undefined && typeof corpus.repo !== 'string') bad('repo must be a string');
  if (!Array.isArray(corpus.prs) || corpus.prs.length === 0) {
    bad('prs must be a non-empty array');
  }
  corpus.prs.forEach((pr, i) => {
    const where = `prs[${i}]`;
    if (pr === null || typeof pr !== 'object' || Array.isArray(pr)) bad(`${where} must be an object`);
    if (typeof pr.diff !== 'string' || pr.diff.trim() === '') bad(`${where}.diff must be a non-empty string`);
    if (!Array.isArray(pr.comments)) bad(`${where}.comments must be an array`);
    pr.comments.forEach((c, j) => {
      const at = `${where}.comments[${j}]`;
      if (c === null || typeof c !== 'object' || Array.isArray(c)) bad(`${at} must be an object`);
      if (typeof c.path !== 'string' || c.path.trim() === '') bad(`${at}.path must be a non-empty string`);
      if (!Number.isInteger(c.line) || c.line < 1) bad(`${at}.line must be a positive integer`);
      if (c.body !== undefined && typeof c.body !== 'string') bad(`${at}.body must be a string`);
    });
  });
  return corpus;
}

/** Normalize one human comment; topic is derived from its text. */
export function normalizeHumanComment(c, index = 0) {
  const body = String(c.body ?? '');
  return {
    index,
    path: normPath(c.path),
    line: Number(c.line),
    body,
    topic: primaryTheme(body),
  };
}

function ratio(n, d) {
  return d === 0 ? null : round(n / d, METRIC_DIGITS);
}

/**
 * Match bot comments to human comments (one-to-one, deterministic).
 * @param {Array} botComments   assembled review comments ({ id, topic, file, line, concern })
 * @param {Array} humanComments [{ path, line, body }] (raw or normalized)
 * @param {object} opts         { adjacency, minTextSimilarity }
 * @returns {{ matches, unmatchedBot, unmatchedHuman }}
 */
export function matchComments(botComments, humanComments, opts = {}) {
  const adjacency = opts.adjacency ?? DEFAULT_ADJACENCY;
  const minTextSimilarity = opts.minTextSimilarity ?? DEFAULT_MIN_TEXT_SIMILARITY;
  // Idempotent: normalized comments carry path/line/body too.
  const humans = humanComments.map((h, i) => normalizeHumanComment(h, i));

  const pairs = [];
  for (const b of botComments) {
    for (const h of humans) {
      if (normPath(b.file) !== h.path) continue;
      const distance = Math.abs(b.line - h.line);
      if (distance > adjacency) continue;
      const topicMatch = Boolean(b.topic && h.topic && b.topic === h.topic);
      const textSimilarity = cosineFromTokens(contentTokens(b.concern ?? ''), contentTokens(h.body ?? ''));
      if (!topicMatch && textSimilarity < minTextSimilarity) continue;
      pairs.push({ bot: b, human: h, distance, topicMatch, textSimilarity });
    }
  }

  pairs.sort((x, y) =>
    (Number(y.topicMatch) - Number(x.topicMatch)) ||
    (y.textSimilarity - x.textSimilarity) ||
    (x.distance - y.distance) ||
    cmpStr(x.bot.id, y.bot.id) ||
    (x.human.index - y.human.index));

  const usedBot = new Set();
  const usedHuman = new Set();
  const matches = [];
  for (const p of pairs) {
    if (usedBot.has(p.bot.id) || usedHuman.has(p.human.index)) continue;
    usedBot.add(p.bot.id);
    usedHuman.add(p.human.index);
    matches.push({
      botId: p.bot.id,
      botTopic: p.bot.topic,
      human: { path: p.human.path, line: p.human.line, topic: p.human.topic },
      distance: p.distance,
      topicMatch: p.topicMatch,
      textSimilarity: round(p.textSimilarity, METRIC_DIGITS),
    });
  }
  matches.sort((a, b) => cmpStr(a.botId, b.botId));

  return {
    matches,
    unmatchedBot: botComments.filter((b) => !usedBot.has(b.id)).map((b) => b.id),
    unmatchedHuman: humans.filter((h) => !usedHuman.has(h.index))
      .map((h) => ({ path: h.path, line: h.line, topic: h.topic })),
  };
}

/**
 * Run the audit harness.
 * @param {object} args
 *   corpus, profile, overlay?, now, config?, adjacency?, minTextSimilarity?,
 *   minPrecision?, minRecall?
 * @returns {object} report { repo, generatedAt, prs, totals, gates, pass }
 */
export function runAudit(args) {
  const {
    corpus, profile, overlay = null, now, config = {},
    adjacency = DEFAULT_ADJACENCY,
    minTextSimilarity = DEFAULT_MIN_TEXT_SIMILARITY,
    minPrecision, minRecall,
  } = args;

  validateAuditCorpus(corpus);

  const prs = corpus.prs.map((pr, i) => {
    const human = pr.comments.map((c, j) => normalizeHumanComment(c, j));
    const result = runPipeline({
      diffText: pr.diff, profile, overlay, now, config,
    });
    const bot = result.review.json.comments;
    const { matches, unmatchedBot, unmatchedHuman } = matchComments(bot, human, {
      adjacency, minTextSimilarity,
    });
    return {
      pr: pr.id ?? i + 1,
      botComments: bot.length,
      humanComments: human.length,
      matched: matches.length,
      precision: ratio(matches.length, bot.length),
      recall: ratio(matches.length, human.length),
      noiseRatio: bot.length === 0 ? null : round((bot.length - matches.length) / bot.length, METRIC_DIGITS),
      matches,
      unmatchedBot,
      unmatchedHuman,
    };
  });

  const totals = {
    botComments: prs.reduce((s, p) => s + p.botComments, 0),
    humanComments: prs.reduce((s, p) => s + p.humanComments, 0),
    matched: prs.reduce((s, p) => s + p.matched, 0),
  };
  totals.precision = ratio(totals.matched, totals.botComments);
  totals.recall = ratio(totals.matched, totals.humanComments);
  totals.noiseRatio = totals.botComments === 0
    ? null
    : round((totals.botComments - totals.matched) / totals.botComments, METRIC_DIGITS);

  const gates = [];
  if (minPrecision !== undefined) {
    gates.push({
      metric: 'precision', min: minPrecision, actual: totals.precision,
      pass: totals.precision === null || totals.precision >= minPrecision,
    });
  }
  if (minRecall !== undefined) {
    gates.push({
      metric: 'recall', min: minRecall, actual: totals.recall,
      pass: totals.recall === null || totals.recall >= minRecall,
    });
  }

  return {
    repo: corpus.repo ?? null,
    generatedAt: isoFrom(now),
    prs,
    totals,
    gates,
    pass: gates.every((g) => g.pass),
  };
}

/** Human-readable audit report (deterministic). */
export function renderAudit(report) {
  const f = (v) => (v === null ? 'n/a' : v.toFixed(METRIC_DIGITS));
  const lines = [];
  lines.push(`audit · ${report.repo ?? '(no repo label)'} · ${report.prs.length} PR${report.prs.length === 1 ? '' : 's'}`);
  for (const pr of report.prs) {
    lines.push(
      `  PR ${pr.pr}: bot ${pr.botComments} · human ${pr.humanComments} · matched ${pr.matched} · ` +
      `precision ${f(pr.precision)} · recall ${f(pr.recall)} · noise ${f(pr.noiseRatio)}`,
    );
  }
  const t = report.totals;
  lines.push(
    `  totals: bot ${t.botComments} · human ${t.humanComments} · matched ${t.matched} · ` +
    `precision ${f(t.precision)} · recall ${f(t.recall)} · noise ${f(t.noiseRatio)}`,
  );
  if (report.gates.length === 0) {
    lines.push('  gates: none (pass --min-precision / --min-recall to enforce)');
  } else {
    for (const g of report.gates) {
      lines.push(`  gate ${g.metric} >= ${g.min}: ${g.actual === null ? 'n/a' : g.actual} ${g.pass ? '✓ pass' : '✗ FAIL'}`);
    }
  }
  return lines.join('\n');
}
