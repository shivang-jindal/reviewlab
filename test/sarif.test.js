/**
 * sarif.test.js — `--format sarif` (SPEC: machine annotations). The SARIF
 * 2.1.0 document must mirror the review json exactly (one result per
 * emitted comment, severity -> level, file+line location, topic rules),
 * stay byte-identical across runs, and keep reviewlab's exit semantics.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { main } from '../src/cli.js';
import { renderSarif } from '../src/emit.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const load = (name) => readFileSync(join(FIXTURES, name), 'utf8');
const PROFILE = join(FIXTURES, 'profile.json');
const NOW = '2026-10-20T12:00:00.000Z';
const clock = () => new Date(NOW);

function io() {
  const cap = { stdout: '', stderr: '' };
  return {
    cap,
    deps: {
      stdout: (s) => { cap.stdout += s; },
      stderr: (s) => { cap.stderr += s; },
      now: clock,
    },
  };
}

function runArgs(format, diff) {
  return ['run', '--diff', join(FIXTURES, diff), '--profile', PROFILE, '--format', format];
}

test('sarif: mirrors the review json — one result per comment', async () => {
  const a = io();
  const code = await main(runArgs('sarif', 'sample.diff'), a.deps);
  assert.equal(code, 0, a.cap.stderr);

  const b = io();
  await main(runArgs('json', 'sample.diff'), b.deps);
  const review = JSON.parse(b.cap.stdout);
  assert.ok(review.comments.length > 0, 'sanity: sample.diff emits comments');

  const sarif = JSON.parse(a.cap.stdout);
  assert.equal(sarif.version, '2.1.0');
  assert.match(sarif.$schema, /sarif-2\.1\.0\.json$/);
  assert.equal(sarif.runs.length, 1);
  const driver = sarif.runs[0].tool.driver;
  assert.equal(driver.name, 'reviewlab');
  assert.ok(driver.rules.length > 0);

  assert.equal(sarif.runs[0].results.length, review.comments.length);
  sarif.runs[0].results.forEach((r, i) => {
    const c = review.comments[i];
    assert.equal(r.ruleId, c.topic, 'result matches comment topic (same order)');
    assert.ok(r.ruleIndex >= 0 && r.ruleIndex < driver.rules.length);
    assert.equal(driver.rules[r.ruleIndex].id, c.topic);
    assert.equal(r.message.text, c.concern);
    assert.equal(r.partialFingerprints['reviewlab/commentId'], c.id);
    const loc = r.locations[0].physicalLocation;
    assert.equal(loc.artifactLocation.uri, c.file.replaceAll('\\', '/'));
    assert.equal(loc.region.startLine, c.line);
    assert.equal(r.properties.severity, c.severity);
    assert.equal(r.properties.confidence, c.confidence);
    assert.deepEqual(r.properties.evidence, c.evidence);
  });
});

test('sarif: severity maps to error/warning/note levels', async () => {
  const a = io();
  await main(runArgs('sarif', 'sample.diff'), a.deps);
  const sarif = JSON.parse(a.cap.stdout);
  const expect = { high: 'error', medium: 'warning', low: 'note' };
  for (const r of sarif.runs[0].results) {
    assert.equal(r.level, expect[r.properties.severity]);
  }
});

test('sarif: byte-identical across runs (determinism gate)', async () => {
  const a = io();
  const b = io();
  await main(runArgs('sarif', 'sample.diff'), a.deps);
  await main(runArgs('sarif', 'sample.diff'), b.deps);
  assert.equal(a.cap.stdout, b.cap.stdout);
});

test('sarif: clean diff -> empty results, exit 1 (nothing to flag)', async () => {
  const a = io();
  const code = await main(runArgs('sarif', 'clean.diff'), a.deps);
  assert.equal(code, 1);
  const sarif = JSON.parse(a.cap.stdout);
  assert.deepEqual(sarif.runs[0].results, []);
  assert.equal(sarif.runs[0].tool.driver.rules.length, 0);
});

test('sarif: invalid --format is a usage error (exit 2)', async () => {
  const a = io();
  const code = await main(runArgs('yaml', 'sample.diff'), a.deps);
  assert.equal(code, 2);
  assert.match(a.cap.stderr, /use md\|json\|sarif/);
});

test('renderSarif: level fallback, sorted unique rules, uri escaping', () => {
  const sarif = renderSarif({
    version: '0.1.0',
    comments: [
      { id: 'rl:g:t1:f.js:1', severity: 'high', confidence: 0.9, topic: 'z-topic', file: 'src\\a b.js', line: 1, concern: 'c1', evidence: [] },
      { id: 'rl:g:t2:f.js:2', severity: 'weird', confidence: 0.8, topic: 'z-topic', file: 'a%b.js', line: 2, concern: 'c2', evidence: [], suggestion: 'do this' },
      { id: 'rl:g:t3:f.js:3', severity: 'low', confidence: 0.8, topic: 'a-topic', file: 'a.js', line: 3, concern: 'c3', evidence: [] },
    ],
  });
  const run = sarif.runs[0];
  // rules deduped + sorted
  assert.deepEqual(run.tool.driver.rules.map((r) => r.id), ['a-topic', 'z-topic']);
  assert.deepEqual(run.results.map((r) => r.ruleIndex), [1, 1, 0]);
  // unknown severity falls back to note
  assert.equal(run.results[1].level, 'note');
  assert.equal(run.results[0].level, 'error');
  assert.equal(run.results[2].level, 'note');
  // windows separators -> forward slashes; '%' escaped -> valid URI
  assert.equal(run.results[0].locations[0].physicalLocation.artifactLocation.uri, 'src/a%20b.js');
  assert.equal(run.results[1].locations[0].physicalLocation.artifactLocation.uri, 'a%25b.js');
  assert.equal(run.results[1].properties.suggestion, 'do this');
});
