/**
 * policy.test.js — the policy filter (SPEC §5). Golden funnel: fixed
 * candidates in => exact kept set + per-drop reasons out. Plus hardCap
 * behavior, citation verification, purity.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseDiff } from '../src/diff.js';
import { applyPolicy, topicWeight, candidateScore } from '../src/policy.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const load = (name) => readFileSync(join(FIXTURES, name), 'utf8');
const profile = () => JSON.parse(load('profile.json'));

// Inline diff used only for citation resolution in this suite.
const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -10,3 +10,4 @@',
  ' const ten = 10;',
  '+const eleven = 11;',
  '+const twelve = 12;',
  ' const thirteen = 13;',
  'diff --git a/src/b.ts b/src/b.ts',
  '--- a/src/b.ts',
  '+++ b/src/b.ts',
  '@@ -5,3 +5,3 @@',
  ' const five = 5;',
  '+const six = 6;',
  ' const seven = 7;',
  '',
].join('\n');

function cand(id, over = {}) {
  return {
    id,
    generator: 'test',
    topic: 'correctness',
    file: 'src/a.ts',
    line: 11,
    severity: 'medium',
    confidence: 0.9,
    concern: 'Shared concern text about correctness handling',
    evidence: ['src/a.ts:11'],
    ...over,
  };
}

function goldenSet() {
  return [
    cand('k1'), // keep
    cand('k2', { severity: 'low' }), // severity-below-threshold
    cand('k3', { confidence: 0.5 }), // low-confidence
    cand('k4', { file: 'dist/bundle.js', evidence: ['dist/bundle.js:11'] }), // skipped-path
    cand('k5', { topic: 'logging', evidence: ['src/a.ts:12'] }), // never-flag (profile)
    cand('k6', { line: 12, evidence: ['src/a.ts:12'] }), // duplicate of k1
    cand('k7', { concern: 'A totally different concern about error paths', evidence: ['src/ghost.ts:99'] }), // citation-unresolved
    cand('k8', { severity: 'high', confidence: 0.8, line: 13, evidence: ['src/a.ts:13'], concern: 'Distinct concern about an unhandled rejection path' }), // keep
    cand('k9', { file: 'src/b.ts', line: 6, confidence: 0.85, evidence: ['src/b.ts:6'] }), // hard-cap
  ];
}

test('golden funnel: exact kept set + exact per-drop reasons', () => {
  const diffIndex = parseDiff(DIFF);
  const res = applyPolicy(goldenSet(), {
    diffIndex,
    profile: profile(),
    config: { hardCap: 2 },
  });

  assert.deepEqual(res.kept.map((c) => c.id), ['k1', 'k8']);
  assert.deepEqual(res.suppressed.map((s) => [s.id, s.reason]), [
    ['k2', 'severity-below-threshold'],
    ['k3', 'low-confidence'],
    ['k4', 'skipped-path'],
    ['k5', 'never-flag'],
    ['k6', 'duplicate'],
    ['k7', 'citation-unresolved'],
    ['k9', 'hard-cap'],
  ]);
  assert.deepEqual(res.funnel, {
    candidates: 9,
    suppressed: 7,
    emitted: 2,
    reasons: {
      'severity-below-threshold': 1,
      'low-confidence': 1,
      'skipped-path': 1,
      'never-flag': 1,
      duplicate: 1,
      'citation-unresolved': 1,
      'hard-cap': 1,
    },
  });
  // duplicate detail names the kept original + similarity
  assert.match(res.suppressed.find((s) => s.id === 'k6').detail, /~k1 \(cosine 1\.00\)/);
  // hard-cap detail shows the score vs cutoff
  assert.match(res.suppressed.find((s) => s.id === 'k9').detail, /cap 2/);
});

test('hardCap keeps the highest severity x confidence x styleWeight', () => {
  const diffIndex = parseDiff(DIFF);
  const cands = [
    cand('a', { severity: 'medium', confidence: 0.9 }), // 2*0.9*1.86 = 3.348 (correctness alwaysFlag)
    cand('b', { severity: 'high', confidence: 0.8, topic: 'async', line: 13, evidence: ['src/a.ts:13'], concern: 'Distinct concern about an unhandled rejection path' }), // 3*0.8*1 = 2.4
    cand('c', { severity: 'medium', confidence: 0.85, topic: 'types', file: 'src/b.ts', line: 6, evidence: ['src/b.ts:6'] }), // 1.7
  ];
  const res1 = applyPolicy(cands, { diffIndex, profile: profile(), config: { hardCap: 1 } });
  assert.deepEqual(res1.kept.map((c) => c.id), ['a']);
  assert.equal(res1.suppressed[0].reason, 'hard-cap');

  // an overlay downvote lowers the styleWeight enough to flip the ranking
  const overlay = { weights: { correctness: -0.9 }, neverFlag: [], notes: [] };
  const res2 = applyPolicy(cands, { diffIndex, profile: profile(), overlay, config: { hardCap: 1 } });
  assert.deepEqual(res2.kept.map((c) => c.id), ['b']);
});

test('confidence boundary: exactly 0.75 passes, 0.749 drops', () => {
  const diffIndex = parseDiff(DIFF);
  const res = applyPolicy([
    cand('edge', { confidence: 0.75 }),
    cand('under', { confidence: 0.749, line: 12, evidence: ['src/a.ts:12'] }),
  ], { diffIndex, profile: profile(), config: { hardCap: 10 } });
  assert.deepEqual(res.kept.map((c) => c.id), ['edge']);
  assert.deepEqual(res.suppressed.map((s) => [s.id, s.reason]), [['under', 'low-confidence']]);
});

test('severity threshold is configurable', () => {
  const diffIndex = parseDiff(DIFF);
  const cands = [cand('low1', { severity: 'low' })];
  const res = applyPolicy(cands, {
    diffIndex, profile: profile(), config: { minSeverity: 'low', hardCap: 5 },
  });
  assert.deepEqual(res.kept.map((c) => c.id), ['low1']);
});

test('citation enforcement: fake path, out-of-range line, convention-only', () => {
  const diffIndex = parseDiff(DIFF);
  const res = applyPolicy([
    cand('fakePath', { evidence: ['src/ghost.ts:10'] }),
    cand('outOfRange', { evidence: ['src/a.ts:99'], line: 12 }),
    cand('conventionOnly', { evidence: ['.ctx/conventions.md#errors'], line: 13 }),
    cand('noEvidence', { evidence: [], line: 14 }),
  ], { diffIndex, profile: profile(), config: { hardCap: 10 } });
  assert.deepEqual(res.kept, []);
  assert.deepEqual(res.suppressed.map((s) => s.reason), Array(4).fill('citation-unresolved'));
});

test('citation verification accepts a file snapshot when provided', () => {
  const cands = [
    cand('snapOk', { file: 'src/new.ts', line: 4, evidence: ['src/new.ts:4'] }),
    cand('snapBad', { file: 'src/new.ts', line: 5, evidence: ['src/new.ts:5'], topic: 'types', concern: 'Another distinct concern about naming here' }),
  ];
  const res = applyPolicy(cands, {
    profile: profile(),
    config: { hardCap: 10 },
    fileSnapshots: { 'src/new.ts': 'l1\nl2\nl3\nl4' },
  });
  assert.deepEqual(res.kept.map((c) => c.id), ['snapOk']);
  assert.equal(res.suppressed[0].reason, 'citation-unresolved');
  assert.match(res.suppressed[0].detail, /out of range/);
});

test('invalid suggestion is dropped; valid +/- diff survives', () => {
  const diffIndex = parseDiff(DIFF);
  const res = applyPolicy([
    cand('badSuggestion', { suggestion: 'just use a map lol' }),
    cand('goodSuggestion', { suggestion: '- a\n+ b', line: 12, evidence: ['src/a.ts:12'] }),
  ], { diffIndex, profile: profile(), config: { hardCap: 10 } });
  assert.deepEqual(res.kept.map((c) => c.id), ['goodSuggestion']);
  assert.equal(res.suppressed[0].reason, 'invalid-suggestion');
});

test('neverFlag sources: profile, overlay, and the -1 weight floor', () => {
  const diffIndex = parseDiff(DIFF);
  const overlay = {
    weights: { types: -1 }, // floored by repeated nits
    neverFlag: [{ topic: 'dependencies', nits: 3 }],
    notes: [],
  };
  const res = applyPolicy([
    cand('logging', { topic: 'logging' }), // profile.neverFlag
    cand('deps', { topic: 'dependencies', line: 12, evidence: ['src/a.ts:12'] }), // overlay.neverFlag
    cand('types', { topic: 'types', line: 13, evidence: ['src/a.ts:13'] }), // weight floor
  ], { diffIndex, profile: profile(), overlay, config: { hardCap: 10 } });
  assert.deepEqual(res.kept, []);
  assert.equal(res.funnel.reasons['never-flag'], 3);
  assert.match(res.suppressed.find((s) => s.id === 'types').detail, /weight floor/);
});

test('extra skip-list patterns are honored', () => {
  const diffIndex = parseDiff(DIFF);
  const res = applyPolicy([cand('skipped', { file: 'src/vendorized.ts', evidence: ['src/a.ts:11'] })], {
    diffIndex, profile: profile(), config: { hardCap: 5, skipList: ['vendorized'] },
  });
  assert.equal(res.suppressed[0].reason, 'skipped-path');
});

test('overlay capDelta adjusts the effective cap: floor 1, ceiling p90, explicit cap wins', () => {
  const base = { ...profile(), verbosity: { commentsPerPrMedian: 2, p90: 5, hardCap: 2 } };
  const cap = (overlay, config) => applyPolicy([], { profile: base, overlay, config }).hardCap;

  assert.equal(cap(null), 2); // no delta: profile hardCap as-is
  assert.equal(cap({ capDelta: 1 }), 3); // /rl more
  assert.equal(cap({ capDelta: -1 }), 1); // /rl less
  assert.equal(cap({ capDelta: -9 }), 1); // floor
  assert.equal(cap({ capDelta: 9 }), 5); // ceiling p90
  assert.equal(cap({ capDelta: 9 }, { hardCap: 4 }), 4); // --hard-cap override wins

  const clamped = applyPolicy([], { profile: base, overlay: { capDelta: 9 } });
  assert.equal(clamped.capInfo.clamped, true);
  assert.equal(clamped.capInfo.ceiling, 5);
  const plain = applyPolicy([], { profile: base });
  assert.equal(plain.capInfo.clamped, false);
});

test('policy is pure: inputs untouched, output deterministic', () => {
  const diffIndex = parseDiff(DIFF);
  const input = goldenSet();
  const snapshot = JSON.parse(JSON.stringify(input));
  const a = applyPolicy(input, { diffIndex, profile: profile(), config: { hardCap: 2 } });
  const b = applyPolicy(input, { diffIndex, profile: profile(), config: { hardCap: 2 } });
  assert.deepEqual(input, snapshot);
  assert.deepEqual(a, b);
});

test('style weight math: alwaysFlag boosts, overlay adjusts, clamps hold', () => {
  const p = profile();
  assert.equal(topicWeight('correctness', p, null), 0.86); // alwaysFlag weight
  assert.equal(topicWeight('async', p, null), 0);
  assert.equal(topicWeight('types', p, { weights: { types: -0.15 } }), -0.15);
  assert.equal(topicWeight('logging', p, null), 0); // neverFlag only gates via the drop rule
  const c = cand('x', { severity: 'high', confidence: 1, topic: 'async' });
  assert.equal(candidateScore(c, p, null), 3);
  assert.equal(candidateScore({ ...c, topic: 'correctness' }, p, null), 3 * 1.86);
});
