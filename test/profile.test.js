/**
 * profile.test.js — SPEC §3 corpus extraction, golden stats from the fixture
 * corpus, small-corpus fallback, GitHub real mode via injected fetch.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildProfile, MIN_CORPUS_REVIEWS } from '../src/profile.js';
import { fetchReviewsCorpus } from '../src/github.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const load = (name) => readFileSync(join(FIXTURES, name), 'utf8');
const FIXED = () => new Date('2026-01-15T00:00:00.000Z');

test('profile build: golden stats from the 12-review fixture corpus', () => {
  const corpus = JSON.parse(load('reviews.json'));
  const p = buildProfile(corpus, { now: FIXED });

  assert.equal(p.version, 1);
  assert.equal(p.subject.id, '@maintainer');
  assert.equal(p.fallback, false);
  assert.deepEqual(p.blindSpots, []); // every touched theme is dismissed or attended
  assert.deepEqual(p.corpus, {
    reviews: 12,
    prs: 10,
    comments: 30,
    windowDays: 730,
    builtAt: '2026-01-15T00:00:00.000Z',
    source: 'fixture',
  });

  // verbosity math: per-PR counts [0,1,1,1,2,2,2,3,3,15]
  assert.equal(p.verbosity.commentsPerPrMedian, 2);
  assert.equal(p.verbosity.p90, 3);
  assert.equal(p.verbosity.hardCap, 3);

  // focus ranking: tokenize, drop stopwords, map to themes, count
  assert.deepEqual(p.focusOrder, ['error-handling', 'correctness', 'logging', 'tests', 'naming']);
  assert.deepEqual(p.focusClusters.slice(0, 3), [
    { id: 'error-handling', count: 17 },
    { id: 'correctness', count: 12 },
    { id: 'logging', count: 7 },
  ]);

  // alwaysFlag: primary-flagged in >= 25% of reviews touching the theme
  assert.deepEqual(
    p.alwaysFlag.map((e) => [e.id, e.weight]),
    [
      ['naming', 1],
      ['style', 1],
      ['tests', 1],
      ['error-handling', 0.88],
      ['correctness', 0.86],
      ['security', 0.5],
    ],
  );
  assert.equal(p.alwaysFlag[3].evidence, 'flagged in 7/8 reviews touching error-handling');

  // neverFlag approximation: common in the corpus, never the primary theme
  assert.deepEqual(p.neverFlag.map((e) => e.id), ['logging', 'comment-style', 'import-order']);
  for (const e of p.neverFlag) {
    assert.equal(e.weight, -1);
    assert.match(e.evidence, /0 primary flags across 12 reviews/);
  }

  // style stats
  assert.equal(p.style.tone, 'terse');
  assert.equal(p.style.emoji, false);
  assert.equal(p.style.prefersQuestion, true);
  assert.equal(p.style.questionRatio, 0.7);
  assert.equal(p.style.suggestsConcreteCode, true);
  assert.equal(p.style.suggestionRate, 0.13);
  assert.ok(p.style.avgLengthChars > 20 && p.style.avgLengthChars < 200);
  assert.equal(p.style.maxCommentLines, 6);

  // bots and unmerged reviews are excluded, with a warning
  assert.deepEqual(p.warnings, ['2 review(s) excluded (bots / unmerged)']);
});

test('profile build is deterministic (byte-identical JSON)', () => {
  const raw = load('reviews.json');
  const a = buildProfile(JSON.parse(raw), { now: FIXED });
  const b = buildProfile(JSON.parse(raw), { now: FIXED });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test('small corpus: conservative fallback profile + warning', () => {
  const corpus = JSON.parse(load('reviews-small.json'));
  assert.equal(corpus.reviews.length, MIN_CORPUS_REVIEWS - 1);
  const p = buildProfile(corpus, { now: FIXED });

  assert.equal(p.fallback, true);
  assert.deepEqual(p.verbosity, { commentsPerPrMedian: 0, p90: 1, hardCap: 1 });
  assert.deepEqual(p.focusOrder, ['correctness']);
  assert.deepEqual(p.blindSpots, []);
  assert.deepEqual(p.style.suggestsConcreteCode, false);
  assert.ok(
    p.warnings.some((w) => /corpus too small \(9 < 10 reviews\)/.test(w)),
    `expected corpus-size warning, got: ${JSON.stringify(p.warnings)}`,
  );
});

test('blind spots: touched repeatedly, rarely the point (disjoint from always/never)', () => {
  // 10 merged human reviews:
  //  5x "error ... cache"  -> error-handling primary, performance touched
  //  1x "performance ..."  -> performance primary (1/6 = 0.17 < 0.25)
  //  4x "error ... log"    -> error-handling primary, logging touched (0 flags)
  const reviews = [];
  for (let i = 1; i <= 10; i++) {
    const body = i <= 5
      ? 'the error path around the cache is odd'
      : i === 6
        ? 'performance: this is slow'
        : 'the error is fine but the log output is noisy';
    reviews.push({
      id: i, pr: 100 + i, user: '@maintainer', userType: 'Human', merged: true,
      comments: [{ id: i * 10, path: 'src/a.ts', line: i, body }],
    });
  }
  const p = buildProfile({ reviews }, { now: FIXED });

  assert.deepEqual(p.blindSpots, ['performance']);
  assert.ok(!p.neverFlag.some((e) => e.id === 'performance'), 'a blind spot is not dismissed');
  assert.ok(!p.alwaysFlag.some((e) => e.id === 'performance'), 'a blind spot is not attended');
  assert.ok(p.neverFlag.some((e) => e.id === 'logging'), 'zero-flag themes stay neverFlag');
  assert.ok(p.alwaysFlag.some((e) => e.id === 'error-handling'));
});

test('profile build --github real mode maps REST pages via injected fetch', async () => {
  const calls = [];
  const fakeFetch = async (url, opts = {}) => {
    calls.push({ url, auth: opts.headers?.Authorization, accept: opts.headers?.Accept });
    const json = (body) => ({ ok: true, status: 200, json: async () => body });
    if (url.includes('/pulls/42/comments')) {
      return json([
        { id: 1, review_id: 10, user: { login: 'maintainer', type: 'User' }, path: 'src/a.ts', line: 3, body: 'Is this null? It could crash.' },
        { id: 2, review_id: 11, user: { login: 'ci-bot[bot]', type: 'Bot' }, path: 'src/a.ts', line: 4, body: 'Automated noise about coverage.' },
      ]);
    }
    if (url.includes('/pulls/42/reviews')) {
      return json([
        { id: 10, user: { login: 'maintainer', type: 'User' }, state: 'approved', body: '' },
        { id: 11, user: { login: 'ci-bot[bot]', type: 'Bot' }, state: 'commented', body: '' },
      ]);
    }
    if (url.includes('/pulls/42')) {
      return json({ merged_at: '2026-01-01T00:00:00Z' });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const corpus = await fetchReviewsCorpus({
    fetch: fakeFetch, token: 'tkn', owner: 'acme', repo: 'widget', pr: 42, now: FIXED,
  });

  assert.equal(corpus.reviews.length, 2);
  assert.equal(corpus.reviews[0].userType, 'Human');
  assert.equal(corpus.reviews[0].comments.length, 1);
  assert.equal(corpus.reviews[1].userType, 'Bot');
  assert.ok(calls.length >= 3);
  assert.ok(calls.every((c) => c.auth === 'Bearer tkn'));
  assert.ok(calls.some((c) => c.url.includes('/reviews?per_page=100&page=1')));
  assert.ok(calls.some((c) => c.url.includes('/comments?per_page=100&page=1')));

  const p = buildProfile(corpus, { now: FIXED, source: 'github', minReviews: 1 });
  assert.equal(p.corpus.reviews, 1);
  assert.equal(p.corpus.source, 'github');
  assert.equal(p.subject.id, '@maintainer');
});
