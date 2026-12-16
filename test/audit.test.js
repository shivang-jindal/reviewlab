/**
 * audit.test.js — the evaluation harness (SPEC §9).
 *
 * Matching is the heart: same file, nearby line, same topic or similar text,
 * one-to-one and deterministic. Then the aggregate report: precision/recall/
 * noise over a corpus, null denominators (n/a, never a fake 0), and gates.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { main } from '../src/cli.js';
import {
  AuditError, matchComments, renderAudit, runAudit, validateAuditCorpus,
} from '../src/audit.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const load = (name) => readFileSync(join(FIXTURES, name), 'utf8');
const PROFILE = join(FIXTURES, 'profile.json');
const profile = () => JSON.parse(load('profile.json'));
const NOW = () => new Date('2026-10-20T12:00:00.000Z');

const bot = (over = {}) => ({
  id: 'rl:empty-catch:error-handling:src/a.ts:10',
  topic: 'error-handling',
  file: 'src/a.ts',
  line: 10,
  concern: 'Empty catch block swallows failures - handle or rethrow.',
  ...over,
});

const human = (over = {}) => ({ path: 'src/a.ts', line: 10, body: 'handle the error', ...over });

/* ------------------------------------------------------------- matching */

test('match: same file, nearby line, same topic (paths normalized)', () => {
  const res = matchComments([bot()], [human({ path: 'src\\a.ts', line: 12 })]);
  assert.equal(res.matches.length, 1);
  assert.equal(res.matches[0].distance, 2);
  assert.equal(res.matches[0].topicMatch, true);
  assert.deepEqual(res.unmatchedBot, []);
  assert.deepEqual(res.unmatchedHuman, []);
});

test('match: adjacency is a hard boundary; different files never match', () => {
  assert.equal(matchComments([bot()], [human({ line: 13 })]).matches.length, 1); // distance 3
  assert.equal(matchComments([bot()], [human({ line: 14 })]).matches.length, 0); // distance 4
  assert.equal(matchComments([bot()], [human({ path: 'src/b.ts' })]).matches.length, 0);
});

test('match: text similarity can stand in for a topic mismatch', () => {
  const b = bot({
    id: 'rl:ts-any-cast:types:src/a.ts:10',
    topic: 'types',
    concern: 'use strict equality instead of loose comparison',
  });
  const h = human({ body: 'bug: strict equality comparison needed' }); // topic: correctness
  const res = matchComments([b], [h]);
  assert.equal(res.matches.length, 1);
  assert.equal(res.matches[0].topicMatch, false);
  assert.ok(res.matches[0].textSimilarity >= 0.5);
});

test('match: one-to-one and topic match beats a closer non-topic comment', () => {
  const b1 = bot({ id: 'rl:g:correctness:src/a.ts:10', topic: 'correctness', line: 10 });
  const b2 = bot({ id: 'rl:g:types:src/a.ts:11', topic: 'types', line: 11 });
  const h = human({ line: 10, body: 'the type narrowing here is wrong' }); // topic: types
  const res = matchComments([b1, b2], [h]);
  assert.deepEqual(res.matches.map((m) => m.botId), [b2.id]);
  assert.deepEqual(res.unmatchedBot, [b1.id]);
  assert.deepEqual(res.unmatchedHuman, []);

  // deterministic: identical result on a second run
  assert.deepEqual(matchComments([b1, b2], [h]), res);
});

/* ------------------------------------------------------------ corpus run */

function auditCorpus() {
  return {
    repo: 'acme/widget',
    prs: [
      {
        id: 1,
        diff: load('sample.diff'),
        comments: [
          { path: 'src/handler.ts', line: 16, body: 'Empty catch block swallows the error - please rethrow it.' },
          { path: 'src/util.ts', line: 22, body: 'Bug: == in added code should be ===, use strict equality.' },
          { path: 'src/other.ts', line: 5, body: 'This needs a test.' },
        ],
      },
      {
        id: 2,
        diff: load('clean.diff'),
        comments: [
          { path: 'src/x.ts', line: 1, body: 'Missing test coverage here.' },
        ],
      },
    ],
  };
}

test('audit: per-PR and aggregate precision/recall/noise on a fixed corpus', () => {
  const report = runAudit({ corpus: auditCorpus(), profile: profile(), now: NOW });

  assert.equal(report.repo, 'acme/widget');
  assert.equal(report.generatedAt, '2026-10-20T12:00:00.000Z');
  const [pr1, pr2] = report.prs;
  // PR 1: 3 bot comments, 3 human comments, 2 overlap
  assert.deepEqual(
    [pr1.botComments, pr1.humanComments, pr1.matched, pr1.precision, pr1.recall, pr1.noiseRatio],
    [3, 3, 2, 0.667, 0.667, 0.333],
  );
  // PR 2: silent bot -> precision/noise n/a, recall 0 (a human comment was missed)
  assert.deepEqual(
    [pr2.botComments, pr2.humanComments, pr2.matched, pr2.precision, pr2.recall, pr2.noiseRatio],
    [0, 1, 0, null, 0, null],
  );
  assert.deepEqual(
    [report.totals.botComments, report.totals.humanComments, report.totals.matched,
      report.totals.precision, report.totals.recall, report.totals.noiseRatio],
    [3, 4, 2, 0.667, 0.5, 0.333],
  );
  assert.deepEqual(report.gates, []);
  assert.equal(report.pass, true);
});

test('audit: gates fail the run when precision/recall drop below thresholds', () => {
  const corpus = auditCorpus();
  const pass = runAudit({ corpus, profile: profile(), now: NOW, minPrecision: 0.6, minRecall: 0.5 });
  assert.equal(pass.pass, true);
  assert.deepEqual(pass.gates.map((g) => [g.metric, g.min, g.actual, g.pass]), [
    ['precision', 0.6, 0.667, true],
    ['recall', 0.5, 0.5, true],
  ]);

  const fail = runAudit({ corpus, profile: profile(), now: NOW, minPrecision: 0.7, minRecall: 0.6 });
  assert.equal(fail.pass, false);
  assert.deepEqual(fail.gates.map((g) => g.pass), [false, false]);
});

test('audit: null denominators are n/a and gates pass vacuously', () => {
  const report = runAudit({
    corpus: { prs: [{ id: 7, diff: load('clean.diff'), comments: [] }] },
    profile: profile(),
    now: NOW,
    minPrecision: 0.99,
    minRecall: 0.99,
  });
  assert.equal(report.totals.precision, null);
  assert.equal(report.totals.recall, null);
  assert.equal(report.totals.noiseRatio, null);
  assert.equal(report.pass, true);
  assert.match(renderAudit(report), /precision n\/a/);
});

test('audit: deterministic report for identical inputs', () => {
  const a = runAudit({ corpus: auditCorpus(), profile: profile(), now: NOW });
  const b = runAudit({ corpus: auditCorpus(), profile: profile(), now: NOW });
  assert.deepEqual(a, b);
});

test('audit: renderAudit shows per-PR lines, totals and gate outcomes', () => {
  const report = runAudit({
    corpus: auditCorpus(), profile: profile(), now: NOW, minPrecision: 0.7,
  });
  const text = renderAudit(report);
  assert.match(text, /^audit · acme\/widget · 2 PRs/);
  assert.match(text, /PR 1: bot 3 · human 3 · matched 2/);
  assert.match(text, /totals: bot 3 · human 4 · matched 2 · precision 0\.667 · recall 0\.500 · noise 0\.333/);
  assert.match(text, /gate precision >= 0\.7: 0\.667 ✗ FAIL/);
});

/* ---------------------------------------------------------- validation */

test('validateAuditCorpus: rejects shapes that would crash mid-run', () => {
  const cases = [
    [[], /expected a JSON object/],
    [{}, /prs must be a non-empty array/],
    [{ prs: [] }, /prs must be a non-empty array/],
    [{ repo: 5, prs: [{ diff: 'x', comments: [] }] }, /repo must be a string/],
    [{ prs: [{}] }, /prs\[0\]\.diff must be a non-empty string/],
    [{ prs: [{ diff: '   ' }] }, /prs\[0\]\.diff must be a non-empty string/],
    [{ prs: [{ diff: 'x' }] }, /prs\[0\]\.comments must be an array/],
    [{ prs: [{ diff: 'x', comments: [{}] }] }, /comments\[0\]\.path must be a non-empty string/],
    [{ prs: [{ diff: 'x', comments: [{ path: 'a', line: 0 }] }] }, /line must be a positive integer/],
    [{ prs: [{ diff: 'x', comments: [{ path: 'a', line: 1, body: 5 }] }] }, /body must be a string/],
  ];
  for (const [value, re] of cases) {
    assert.throws(
      () => validateAuditCorpus(value, 'audit corpus'),
      (e) => e instanceof AuditError && re.test(e.message),
      `expected ${JSON.stringify(value)} to be rejected`,
    );
  }
});

/* ----------------------------------------------------------------- cli */

function io() {
  const cap = { stdout: '', stderr: '' };
  return {
    cap,
    deps: {
      stdout: (s) => { cap.stdout += s; },
      stderr: (s) => { cap.stderr += s; },
      now: NOW,
    },
  };
}

async function run(argv, deps = io().deps) {
  return { code: await main(argv, deps), ...deps };
}

function workdir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'reviewlab-audit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('cli audit: md by default, json on request, exit 0 without gates', async (t) => {
  const dir = workdir(t);
  const corpusPath = join(dir, 'corpus.json');
  writeFileSync(corpusPath, JSON.stringify(auditCorpus()));
  const base = ['audit', '--corpus', corpusPath, '--profile', PROFILE];

  const md = io();
  assert.equal(await main(base, md.deps), 0, md.cap.stderr);
  assert.match(md.cap.stdout, /audit · acme\/widget/);

  const json = io();
  assert.equal(await main([...base, '--format', 'json'], json.deps), 0, json.cap.stderr);
  const report = JSON.parse(json.cap.stdout);
  assert.equal(report.totals.precision, 0.667);
  assert.equal(report.repo, 'acme/widget');
});

test('cli audit: a failed gate exits 1; usage and corpus errors exit 2', async (t) => {
  const dir = workdir(t);
  const good = join(dir, 'good.json');
  writeFileSync(good, JSON.stringify(auditCorpus()));
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, JSON.stringify({ prs: [{ diff: 'x', comments: [{}] }] }));

  const failed = io();
  assert.equal(
    await main(['audit', '--corpus', good, '--profile', PROFILE, '--min-precision', '0.7'], failed.deps),
    1,
  );
  assert.match(failed.cap.stdout, /✗ FAIL/);

  const missing = io();
  assert.equal(await main(['audit', '--profile', PROFILE], missing.deps), 2);
  assert.match(missing.cap.stderr, /audit needs --corpus/);

  const invalid = io();
  assert.equal(await main(['audit', '--corpus', bad, '--profile', PROFILE], invalid.deps), 2);
  assert.match(invalid.cap.stderr, /invalid audit corpus: prs\[0\]\.comments\[0\]\.path/);
  assert.doesNotMatch(invalid.cap.stderr, /\n\s+at /, 'no stack trace for a user-owned file');

  for (const argv of [
    ['audit', '--corpus', good, '--profile', PROFILE, '--format', 'yaml'],
    ['audit', '--corpus', good, '--profile', PROFILE, '--min-precision', '2'],
    ['audit', '--corpus', good, '--profile', PROFILE, '--adjacency', 'abc'],
    ['audit', '--corpus', good, '--profile', PROFILE, '--unknown'],
  ]) {
    const env = io();
    assert.equal(await main(argv, env.deps), 2, `expected usage error for ${argv.join(' ')}`);
  }
});
