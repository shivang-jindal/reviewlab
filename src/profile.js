/**
 * profile.js — corpus ingestion → style profile (SPEC §2 schema, §3 steps).
 *
 * v0 clustering is the deterministic theme lexicon in themes.js (no
 * embeddings): tokenize → drop stopwords → map tokens to themes. Primary
 * theme of a comment = theme of its first theme-bearing token ("comments
 * lead with their concern").
 *
 * neverFlag approximation (v0, documented honestly): real §3.5 compares diff
 * topic distribution vs comment topic distribution. v0 has no corpus diffs,
 * so we approximate with the comment corpus itself: a theme that is COMMON
 * (mentioned in >= 20% of reviews) but is NEVER the primary theme of any
 * comment is treated as background noise the maintainer never flags.
 *
 * blindSpots approximation (v0): the grey zone between neverFlag and
 * alwaysFlag. A theme the maintainer touches repeatedly but makes the point
 * of a comment in < 25% of those reviews is under-attended, not dismissed:
 * the owner sees it and moves on. neverFlag (0 flags) is a declared
 * non-concern, alwaysFlag (>= 25%) is attention; blind spots are what falls
 * between. Surfaced in every run summary so the bot deliberately covers them.
 *
 * Corpus minimum: >= 10 reviews (v0; SPEC §3's 50 is the v1 bar). Below that
 * we return a conservative fallback profile (correctness-only, hardCap 1)
 * plus a warning.
 */

import { contentTokens, primaryTheme, themeOfToken, THEME_LEXICON } from './themes.js';
import { median, percentileNearestRank, round, cmpStr } from './util.js';

export const MIN_CORPUS_REVIEWS = 10;
export const ALWAYS_FLAG_RATIO = 0.25;
export const NEVER_FLAG_MIN_TOUCH = 0.2;
export const MIN_TOUCH_FOR_ALWAYS = 2;

const LEXICON_IDS = new Set(THEME_LEXICON.map(([id]) => id));

function isHumanReview(r) {
  const userType = r.userType ?? 'Human';
  const user = String(r.user ?? '');
  if (userType === 'Bot') return false;
  if (/\[bot\]$/i.test(user)) return false;
  return true;
}

function isMergedReview(r) {
  // absent field = assume filtered upstream (fixture may omit)
  return r.merged !== false;
}

/** Conservative generic profile used when the corpus is too small. */
export function fallbackProfile({ reviews, subject, builtAt, source, warnings }) {
  return {
    version: 1,
    subject,
    corpus: { reviews, prs: 0, comments: 0, windowDays: 0, builtAt, source },
    verbosity: { commentsPerPrMedian: 0, p90: 1, hardCap: 1 },
    focusOrder: ['correctness'],
    focusClusters: [{ id: 'correctness', count: 0 }],
    alwaysFlag: [
      { id: 'correctness', weight: 0.9, evidence: 'fallback profile: correctness-only' },
    ],
    neverFlag: [],
    style: {
      tone: 'terse',
      emoji: false,
      prefersQuestion: true,
      suggestsConcreteCode: false,
      maxCommentLines: 6,
      questionRatio: 0,
      avgLengthChars: 0,
      suggestionRate: 0,
    },
    repoConventions: [],
    blindSpots: [],
    weights: {},
    fallback: true,
    warnings: [...warnings],
  };
}

/**
 * @param {object} corpus { repo?, subject?, reviewer?, windowDays?, reviews: [...] }
 * @param {object} opts { now, subjectId, source, minReviews, repoConventions }
 */
export function buildProfile(corpus, opts = {}) {
  const now = opts.now;
  const builtAt = typeof now === 'function' ? now() : (now ?? new Date());
  const builtAtIso = new Date(builtAt).toISOString();
  const source = opts.source ?? 'fixture';
  const minReviews = opts.minReviews ?? MIN_CORPUS_REVIEWS;

  const subject = {
    kind: 'user',
    id: opts.subjectId ?? `@${corpus.reviewer ?? 'maintainer'}`,
  };

  const included = (corpus.reviews ?? []).filter((r) => isHumanReview(r) && isMergedReview(r));
  const excluded = (corpus.reviews ?? []).length - included.length;

  if (included.length < minReviews) {
    const p = fallbackProfile({
      reviews: included.length,
      subject,
      builtAt: builtAtIso,
      source,
      warnings: [
        `corpus too small (${included.length} < ${minReviews} reviews): ` +
        'using conservative fallback profile (correctness-only, hardCap 1)',
      ],
    });
    if (excluded > 0) {
      p.warnings.push(`${excluded} review(s) excluded (bots / unmerged)`);
    }
    return p;
  }

  const warnings = [];
  if (excluded > 0) warnings.push(`${excluded} review(s) excluded (bots / unmerged)`);

  /* ---- verbosity: comments per PR, median + p90 + hardCap ---- */
  const perPr = new Map();
  let commentTotal = 0;
  for (const r of included) {
    const n = (r.comments ?? []).length;
    commentTotal += n;
    perPr.set(r.pr, (perPr.get(r.pr) ?? 0) + n);
  }
  const counts = [...perPr.values()];
  const commentsPerPrMedian = median(counts);
  const p90 = percentileNearestRank(counts, 0.9);
  const verbosity = {
    commentsPerPrMedian,
    p90,
    hardCap: p90, // policy never exceeds p90 by default (SPEC §2)
  };

  /* ---- focus clusters: tokenize, drop stopwords, count themes ---- */
  const themeMentions = new Map(); // theme -> token occurrence count
  const themeComments = new Map(); // theme -> # comments mentioning
  const themeReviewsTouched = new Map(); // theme -> # reviews mentioning
  const themeReviewsFlagged = new Map(); // theme -> # reviews where primary
  const touchedByReview = [];

  for (const r of included) {
    const reviewThemes = new Set();
    const reviewFlagged = new Set();
    for (const c of r.comments ?? []) {
      const body = String(c.body ?? '');
      const toks = contentTokens(body);
      const perCommentThemes = new Set();
      for (const tok of toks) {
        const th = themeOfToken(tok);
        if (!th) continue;
        themeMentions.set(th, (themeMentions.get(th) ?? 0) + 1);
        perCommentThemes.add(th);
      }
      for (const th of perCommentThemes) {
        themeComments.set(th, (themeComments.get(th) ?? 0) + 1);
        reviewThemes.add(th);
      }
      const primary = primaryTheme(body);
      if (primary) reviewFlagged.add(primary);
    }
    touchedByReview.push(reviewThemes);
    for (const th of reviewThemes) {
      themeReviewsTouched.set(th, (themeReviewsTouched.get(th) ?? 0) + 1);
    }
    for (const th of reviewFlagged) {
      themeReviewsFlagged.set(th, (themeReviewsFlagged.get(th) ?? 0) + 1);
    }
  }

  const focusClusters = [...themeMentions.entries()]
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => b.count - a.count || cmpStr(a.id, b.id));
  const focusOrder = focusClusters.slice(0, 5).map((c) => c.id);

  /* ---- alwaysFlag: primary-flagged in >=25% of reviews touching theme ---- */
  const alwaysFlag = [];
  for (const [th, touched] of themeReviewsTouched) {
    const flagged = themeReviewsFlagged.get(th) ?? 0;
    if (touched < MIN_TOUCH_FOR_ALWAYS) continue;
    const ratio = flagged / touched;
    if (ratio >= ALWAYS_FLAG_RATIO) {
      alwaysFlag.push({
        id: th,
        weight: round(ratio, 2),
        evidence: `flagged in ${flagged}/${touched} reviews touching ${th}`,
      });
    }
  }
  alwaysFlag.sort((a, b) => b.weight - a.weight || cmpStr(a.id, b.id));

  /* ---- neverFlag: common in corpus, never the point of a comment ---- */
  const reviewCount = included.length;
  const neverFlag = [];
  for (const [th, touched] of themeReviewsTouched) {
    const flagged = themeReviewsFlagged.get(th) ?? 0;
    const share = touched / reviewCount;
    if (flagged === 0 && share >= NEVER_FLAG_MIN_TOUCH) {
      neverFlag.push({
        id: th,
        weight: -1,
        evidence: `0 primary flags across ${reviewCount} reviews; mentioned in ${touched}/${reviewCount} reviews`,
      });
    }
  }
  neverFlag.sort((a, b) => (themeReviewsTouched.get(b.id) ?? 0) - (themeReviewsTouched.get(a.id) ?? 0) || cmpStr(a.id, b.id));

  /* ---- blindSpots: touched repeatedly, rarely the point (grey zone) ---- */
  const blindSpots = [];
  for (const [th, touched] of themeReviewsTouched) {
    const flagged = themeReviewsFlagged.get(th) ?? 0;
    if (touched < MIN_TOUCH_FOR_ALWAYS) continue;
    if (flagged === 0) continue; // neverFlag owns these
    const ratio = flagged / touched;
    if (ratio < ALWAYS_FLAG_RATIO) blindSpots.push({ id: th, touched, flagged, ratio });
  }
  blindSpots.sort((a, b) => b.touched - a.touched || cmpStr(a.id, b.id));

  /* ---- style stats ---- */
  const bodies = included.flatMap((r) => (r.comments ?? []).map((c) => String(c.body ?? '')));
  const n = Math.max(1, bodies.length);
  const questions = bodies.filter((b) => b.includes('?')).length;
  const withCode = bodies.filter((b) => b.includes('```')).length;
  const emojiRe = /\p{Extended_Pictographic}/u;
  const hasEmoji = bodies.some((b) => emojiRe.test(b));
  const avgLengthChars = round(bodies.reduce((s, b) => s + b.length, 0) / n, 1);
  const wordCounts = bodies.map((b) => b.trim().split(/\s+/).filter(Boolean).length);
  const medianWords = median(wordCounts);
  const questionRatio = round(questions / n, 2);
  const suggestionRate = round(withCode / n, 2);

  const style = {
    tone: medianWords <= 30 ? 'terse' : 'detailed',
    emoji: hasEmoji,
    prefersQuestion: questionRatio > 0.5,
    suggestsConcreteCode: withCode > 0,
    maxCommentLines: 6, // SPEC default; not learned in v0
    questionRatio,
    avgLengthChars,
    suggestionRate,
    medianWords,
  };

  const alwaysIds = new Set(alwaysFlag.map((e) => e.id));
  const neverIds = new Set(neverFlag.map((e) => e.id));
  for (const th of alwaysIds) neverIds.delete(th); // never both

  return {
    version: 1,
    subject,
    corpus: {
      reviews: reviewCount,
      prs: perPr.size,
      comments: commentTotal,
      windowDays: corpus.windowDays ?? 0,
      builtAt: builtAtIso,
      source,
    },
    verbosity,
    focusOrder,
    focusClusters,
    alwaysFlag,
    neverFlag,
    style,
    repoConventions: opts.repoConventions ?? corpus.repoConventions ?? [],
    blindSpots: blindSpots.map((b) => b.id),
    weights: {}, // v1: profile-level feedback (v0 keeps weights in overlay)
    fallback: false,
    warnings,
  };
}

/** Guard used by tests: every theme id in profile comes from the lexicon. */
export function knownTheme(id) {
  return LEXICON_IDS.has(id);
}
