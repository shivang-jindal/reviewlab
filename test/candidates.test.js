/**
 * candidates.test.js — one fixture diff per heuristic; exact expected
 * candidates; non-added lines are never flagged; determinism.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseDiff } from '../src/diff.js';
import { generateCandidates } from '../src/candidates.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const load = (name) => readFileSync(join(FIXTURES, name), 'utf8');
const gen = (name) => generateCandidates(parseDiff(load(name))).candidates;

test('console-debug: only the ADDED console.log is flagged', () => {
  // fixture also has a removed console.log and a console.log in a comment
  // (context line) — neither may be flagged.
  const cands = gen('gen-console.diff');
  assert.equal(cands.length, 1);
  const { suggestion, ...rest } = cands[0];
  assert.equal(suggestion, undefined);
  assert.deepEqual(rest, {
    id: 'rl:console-debug:logging:src/app.js:2',
    generator: 'console-debug',
    topic: 'logging',
    file: 'src/app.js',
    line: 2,
    severity: 'medium',
    confidence: 0.9,
    concern: 'Leftover `console.*` call in added code — use the project logger or drop it.',
    evidence: ['src/app.js:2'],
  });
});

test('todo-fixme: uppercase markers only', () => {
  const cands = gen('gen-todo.diff');
  assert.equal(cands.length, 1);
  const c = cands[0];
  assert.equal(c.generator, 'todo-fixme');
  assert.equal(c.topic, 'todo');
  assert.equal(c.file, 'src/feat.js');
  assert.equal(c.line, 11);
  assert.equal(c.severity, 'low');
  assert.equal(c.confidence, 0.88);
});

test('empty-catch: same-line, block, and two-line forms; non-empty catch ignored', () => {
  const cands = gen('gen-catch.diff');
  assert.deepEqual(cands.map((c) => c.line), [8, 10, 12]);
  for (const c of cands) {
    assert.equal(c.generator, 'empty-catch');
    assert.equal(c.topic, 'error-handling');
    assert.equal(c.severity, 'high');
    assert.equal(c.confidence, 0.9);
    assert.ok(c.suggestion.split('\n').every((l) => l.startsWith('+') || l.startsWith('-')));
  }
});

test('non-strict-eq: === / != null / >= masked; Python == untouched', () => {
  const cands = gen('gen-strict.diff');
  assert.equal(cands.length, 1);
  assert.equal(cands[0].generator, 'non-strict-eq');
  assert.equal(cands[0].topic, 'correctness');
  assert.equal(cands[0].file, 'src/cmp.js');
  assert.equal(cands[0].line, 2);
  assert.equal(cands[0].severity, 'medium');
  assert.equal(cands[0].confidence, 0.8);
});

test('ts-any-cast: `as any` and `: any` in .ts; generated .d.ts skipped', () => {
  const cands = gen('gen-any.diff');
  assert.deepEqual(cands.map((c) => [c.file, c.line]), [['src/cast.ts', 2], ['src/cast.ts', 5]]);
  for (const c of cands) {
    assert.equal(c.generator, 'ts-any-cast');
    assert.equal(c.topic, 'types');
    assert.equal(c.severity, 'medium');
    assert.equal(c.confidence, 0.85);
  }
});

test('missing-await: conservative — only un-awaited, un-caught assignments', () => {
  // fixture: assigned w/o await (flag), awaited (no), .catch (no), void (no),
  // bare fetch() call (no)
  const cands = gen('gen-await.diff');
  assert.equal(cands.length, 1);
  assert.equal(cands[0].generator, 'missing-await');
  assert.equal(cands[0].topic, 'async');
  assert.equal(cands[0].file, 'src/net.js');
  assert.equal(cands[0].line, 2);
  assert.equal(cands[0].severity, 'high');
  assert.equal(cands[0].confidence, 0.78);
});

test('long-line: >120 added chars, exact 120 untouched, generated files skipped', () => {
  const cands = gen('gen-longline.diff');
  assert.equal(cands.length, 1);
  assert.equal(cands[0].generator, 'long-line');
  assert.equal(cands[0].topic, 'style');
  assert.equal(cands[0].file, 'src/long.js');
  assert.equal(cands[0].line, 1);
  assert.equal(cands[0].severity, 'low');
});

test('function-length: >60 lines flagged once; small skipped; hunk gap aborts', () => {
  const cands = gen('gen-function.diff');
  assert.equal(cands.length, 1);
  assert.equal(cands[0].generator, 'function-length');
  assert.equal(cands[0].topic, 'refactor');
  assert.equal(cands[0].file, 'src/fns.js');
  assert.equal(cands[0].line, 2);
  assert.match(cands[0].concern, /67 lines/);
  assert.equal(cands[0].severity, 'low');
});

test('dep-lockfile: manifests without lockfile change; suppressed when lockfile updated', () => {
  const cands = gen('gen-dep.diff');
  assert.deepEqual(
    cands.map((c) => [c.file, c.line]),
    [['go.mod', 3], ['package.json', 3], ['requirements.txt', 2]],
  );
  for (const c of cands) {
    assert.equal(c.generator, 'dep-lockfile');
    assert.equal(c.topic, 'dependencies');
    assert.equal(c.severity, 'medium');
    assert.equal(c.confidence, 0.9);
  }

  const withLock = `${load('gen-dep.diff')}${
    'diff --git a/package-lock.json b/package-lock.json\n' +
    '--- a/package-lock.json\n' +
    '+++ b/package-lock.json\n' +
    '@@ -1,1 +1,2 @@\n' +
    ' {"lockfileVersion":3}\n' +
    '+{"x":1}\n'
  }`;
  assert.deepEqual(generateCandidates(parseDiff(withLock)).candidates, []);
});

test('scope: generated/lockfile/vendored paths produce no candidates at all', () => {
  const diff = [
    'diff --git a/dist/bundle.js b/dist/bundle.js',
    '--- a/dist/bundle.js',
    '+++ b/dist/bundle.js',
    '@@ -1,1 +1,3 @@',
    ' const a = 1;',
    '+console.log("x");',
    '+const y = a == 1;',
    'diff --git a/yarn.lock b/yarn.lock',
    '--- a/yarn.lock',
    '+++ b/yarn.lock',
    '@@ -1,1 +1,2 @@',
    ' left-pad@1.3.0:',
    '+  version "1.3.0"',
    '',
  ].join('\n');
  assert.deepEqual(generateCandidates(parseDiff(diff)).candidates, []);
});

test('non-added lines (removed/context) are never flagged', () => {
  const diff = [
    'diff --git a/src/x.js b/src/x.js',
    '--- a/src/x.js',
    '+++ b/src/x.js',
    '@@ -1,4 +1,3 @@',
    ' function f() {',
    '-  debugger;',
    '-  const q = a == b;',
    ' }',
    '',
  ].join('\n');
  assert.deepEqual(generateCandidates(parseDiff(diff)).candidates, []);
});

test('candidate generation is deterministic and ordered by file/line', () => {
  const a = gen('sample.diff');
  const b = gen('sample.diff');
  assert.deepEqual(a, b);
  assert.deepEqual(a.map((c) => c.id), [
    'rl:todo-fixme:todo:docs/guide.md:6',
    'rl:long-line:style:docs/guide.md:7',
    'rl:dep-lockfile:dependencies:package.json:12',
    'rl:non-strict-eq:correctness:src/handler.ts:11',
    'rl:console-debug:logging:src/handler.ts:12',
    'rl:missing-await:async:src/handler.ts:15',
    'rl:empty-catch:error-handling:src/handler.ts:16',
    'rl:ts-any-cast:types:src/util.ts:21',
    'rl:non-strict-eq:correctness:src/util.ts:22',
    'rl:non-strict-eq:correctness:src/util.ts:23',
  ]);
});

test('inspect topics cover every generator even when nothing fires', () => {
  const res = generateCandidates(parseDiff(load('clean.diff')));
  assert.deepEqual(res.candidates, []);
  assert.deepEqual(res.generatedTopics, []);
  assert.deepEqual(res.inspectedTopics, [
    'async', 'correctness', 'dependencies', 'error-handling', 'logging',
    'refactor', 'style', 'todo', 'types',
  ]);
});
