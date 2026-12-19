// cli.test.js — flag/value handling and overlay file robustness.
//
// Covers the two CLI contracts that used to be silently wrong:
//   - `--skip` is documented as repeatable but parseArgs kept only the last one
//   - `--min-reviews NaN` bypassed the corpus minimum (NaN comparisons are false)
// plus overlay.json validation: it is user-owned repo data, so a corrupt or
// wrong-shaped file must fail with a clear message, never a stack trace or a
// later crash inside the policy filter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { main } from '../src/cli.js';
import { adjustCap, emptyOverlay, OverlayError, readOverlay, validateOverlay } from '../src/feedback.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const PROFILE = join(FIXTURES, 'profile.json');
const SAMPLE_DIFF = join(FIXTURES, 'sample.diff');
const NOW = '2026-10-20T12:00:00.000Z';

function io() {
  const cap = { stdout: '', stderr: '' };
  return {
    cap,
    deps: {
      stdout: (s) => { cap.stdout += s; },
      stderr: (s) => { cap.stderr += s; },
      now: () => new Date(NOW),
    },
  };
}

async function run(argv, extraDeps = {}) {
  const env = io();
  const code = await main(argv, { ...env.deps, ...extraDeps });
  return { code, ...env.cap };
}

function workdir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'reviewlab-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const runArgs = (...extra) => ['run', '--diff', SAMPLE_DIFF, '--profile', PROFILE, ...extra];

function skippedDetails(stdout) {
  return JSON.parse(stdout).suppressed
    .filter((s) => s.reason === 'skipped-path')
    .map((s) => s.detail);
}

/* ---------------------------------------------------------------- --skip */

test('--skip is repeatable: every occurrence narrows the scope', async () => {
  const repeated = await run(runArgs('--min-severity', 'low', '--skip', 'src', '--skip', 'docs', '--format', 'json'));
  assert.equal(repeated.code, 0, repeated.stderr);
  const details = skippedDetails(repeated.stdout);
  assert.ok(details.some((d) => d.startsWith('src/')), `src/ not skipped: ${details}`);
  assert.ok(details.some((d) => d.startsWith('docs/')), `docs/ not skipped: ${details}`);

  const single = await run(runArgs('--min-severity', 'low', '--skip', 'src', '--format', 'json'));
  const singleDetails = skippedDetails(single.stdout);
  assert.ok(singleDetails.length > 0);
  assert.ok(singleDetails.every((d) => d.startsWith('src/')), `only src/ should be skipped: ${singleDetails}`);
});

test('--skip comma form and --skip=value form match the repeated form', async () => {
  const repeated = await run(runArgs('--min-severity', 'low', '--skip', 'src', '--skip', 'docs', '--format', 'json'));
  const comma = await run(runArgs('--min-severity', 'low', '--skip', 'src,docs', '--format', 'json'));
  const eq = await run(runArgs('--min-severity', 'low', '--skip=src', '--skip=docs', '--format', 'json'));
  const suppressed = (r) => JSON.parse(r.stdout).suppressed;
  assert.deepEqual(suppressed(comma), suppressed(repeated));
  assert.deepEqual(suppressed(eq), suppressed(repeated));
});

/* --------------------------------------------------------- --min-reviews */

test('profile build rejects a non-integer --min-reviews instead of bypassing the fallback', async (t) => {
  const dir = workdir(t);
  for (const bad of ['abc', '0', '-3', '1.5']) {
    const r = await run([
      'profile', 'build', '--reviews', join(FIXTURES, 'reviews-small.json'),
      '--out', join(dir, 'p.json'), '--min-reviews', bad,
    ]);
    assert.equal(r.code, 2, `--min-reviews ${bad} must be a usage error`);
    assert.match(r.stderr, /invalid --min-reviews/);
  }
});

test('profile build honors a valid --min-reviews override', async (t) => {
  const dir = workdir(t);
  const out = join(dir, 'p.json');
  const r = await run([
    'profile', 'build', '--reviews', join(FIXTURES, 'reviews-small.json'),
    '--out', out, '--min-reviews', '1',
  ]);
  assert.equal(r.code, 0, r.stderr);
  const profile = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(profile.fallback, false, '9 reviews with min 1 must build a learned profile');
});

/* -------------------------------------------------------------- overlays */

test('readOverlay: a missing file is the empty overlay (fresh repo)', () => {
  assert.deepEqual(readOverlay(join(tmpdir(), 'reviewlab-does-not-exist.json')), emptyOverlay());
});

test('readOverlay: corrupt JSON is an OverlayError naming the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reviewlab-ov-'));
  try {
    const p = join(dir, 'overlay.json');
    writeFileSync(p, '{ not json');
    assert.throws(
      () => readOverlay(p),
      (e) => e instanceof OverlayError && /invalid overlay .*not valid JSON/.test(e.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readOverlay: valid partial overlay is merged over the defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reviewlab-ov-'));
  try {
    const p = join(dir, 'overlay.json');
    writeFileSync(p, JSON.stringify({ weights: { logging: -0.4 }, neverFlag: ['logging'] }));
    const ov = readOverlay(p);
    assert.deepEqual(ov.weights, { logging: -0.4 });
    assert.deepEqual(ov.neverFlag, ['logging']);
    assert.deepEqual(ov.comments, []);
    assert.equal(ov.version, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validateOverlay: rejects shapes the pipeline would crash on', () => {
  const cases = [
    [[], /expected a JSON object/],
    [{ version: 2 }, /unsupported version 2/],
    [{ comments: {} }, /comments must be an array/],
    [{ neverFlag: 'errors' }, /neverFlag must be an array/],
    [{ notes: {} }, /notes must be an array/],
    [{ weights: [] }, /weights must be an object/],
    [{ weights: { logging: 'high' } }, /weights\.logging must be a finite number/],
    [{ capDelta: 'more' }, /capDelta must be a number/],
    [{ capDelta: 1.5 }, /capDelta must be an integer/],
  ];
  for (const [value, re] of cases) {
    assert.throws(
      () => validateOverlay(value, 'ov.json'),
      (e) => e instanceof OverlayError && re.test(e.message),
      `expected ${JSON.stringify(value)} to be rejected`,
    );
  }
});

test('cli: corrupt overlay is a clean exit-2 error for run and feedback', async (t) => {
  const dir = workdir(t);
  const p = join(dir, 'overlay.json');
  writeFileSync(p, '{ not json');

  const runEnv = io();
  assert.equal(await main(runArgs('--overlay', p), runEnv.deps), 2);
  assert.match(runEnv.cap.stderr, /invalid overlay .*not valid JSON/);
  assert.doesNotMatch(runEnv.cap.stderr, /\n\s+at /, 'no stack trace for a user-owned file');

  const fbEnv = io();
  assert.equal(
    await main(['feedback', 'rl:console-debug:logging:a.js:1', '--up', '--overlay', p], fbEnv.deps),
    2,
  );
  assert.match(fbEnv.cap.stderr, /invalid overlay .*not valid JSON/);
});

test('cli: wrong-shaped overlay is rejected before policy runs', async (t) => {
  const dir = workdir(t);
  const p = join(dir, 'overlay.json');
  writeFileSync(p, JSON.stringify({ neverFlag: 'logging' }));
  const env = io();
  assert.equal(await main(runArgs('--overlay', p), env.deps), 2);
  assert.match(env.cap.stderr, /neverFlag must be an array/);
});

test('cli: feedback updates a valid overlay and rejects extra positionals', async (t) => {
  const dir = workdir(t);
  const p = join(dir, 'overlay.json');

  const extra = await run(['feedback', 'rl:console-debug:logging:a.js:1', '--up', 'junk', '--overlay', p]);
  assert.equal(extra.code, 2);
  assert.match(extra.stderr, /unexpected extra argument: junk/);

  const ok = await run(['feedback', 'rl:console-debug:logging:a.js:1', '--up', '--overlay', p]);
  assert.equal(ok.code, 0, ok.stderr);
  const overlay = JSON.parse(readFileSync(p, 'utf8'));
  assert.equal(overlay.weights.logging, 0.15);
  assert.equal(overlay.comments.length, 1);
  assert.equal(overlay.comments[0].verdict, 'up');
});

/* --------------------------------------------------------------- /rl cap */

test('adjustCap: more/less/reset move the stored delta; invalid direction throws', () => {
  const ov = emptyOverlay();
  assert.deepEqual(adjustCap(ov, 'more'), { direction: 'more', capDelta: 1 });
  assert.deepEqual(adjustCap(ov, 'more'), { direction: 'more', capDelta: 2 });
  assert.deepEqual(adjustCap(ov, 'less'), { direction: 'less', capDelta: 1 });
  assert.deepEqual(adjustCap(ov, 'reset'), { direction: 'reset', capDelta: 0 });
  assert.throws(() => adjustCap(ov, 'sideways'), /invalid cap direction/);
});

test('cli: cap more/less/reset persists capDelta in the overlay', async (t) => {
  const dir = workdir(t);
  const p = join(dir, 'overlay.json');

  const more = await run(['cap', 'more', '--overlay', p]);
  assert.equal(more.code, 0, more.stderr);
  assert.match(more.stdout, /hard-cap delta: \+1 \(more\)/);
  assert.equal(JSON.parse(readFileSync(p, 'utf8')).capDelta, 1);

  await run(['cap', 'more', '--overlay', p]);
  const less = await run(['cap', 'less', '--overlay', p]);
  assert.match(less.stdout, /hard-cap delta: \+1 \(less\)/); // 2 - 1
  assert.equal(JSON.parse(readFileSync(p, 'utf8')).capDelta, 1);

  const reset = await run(['cap', 'reset', '--overlay', p]);
  assert.match(reset.stdout, /hard-cap delta: 0 \(reset\)/);
  assert.equal(JSON.parse(readFileSync(p, 'utf8')).capDelta, 0);
});

test('cli: cap rejects a missing/invalid direction and extra positionals', async (t) => {
  const dir = workdir(t);
  const p = join(dir, 'overlay.json');
  const missing = await run(['cap', '--overlay', p]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /cap needs a direction/);

  const invalid = await run(['cap', 'sideways', '--overlay', p]);
  assert.equal(invalid.code, 2);
  assert.match(invalid.stderr, /invalid cap direction: sideways/);

  const extra = await run(['cap', 'more', 'junk', '--overlay', p]);
  assert.equal(extra.code, 2);
  assert.match(extra.stderr, /unexpected extra argument: junk/);
});

test('cli: run applies capDelta (floor 1 / ceiling p90) and --hard-cap still wins', async (t) => {
  const dir = workdir(t);
  const p = join(dir, 'overlay.json');

  writeFileSync(p, JSON.stringify({ capDelta: -1 }));
  const less = JSON.parse((await run(runArgs('--overlay', p, '--format', 'json'))).stdout);
  assert.equal(less.profile.hardCap, 2); // 3 - 1
  assert.equal(less.comments.length, 2);

  writeFileSync(p, JSON.stringify({ capDelta: 1 }));
  const more = JSON.parse((await run(runArgs('--overlay', p, '--format', 'json'))).stdout);
  assert.equal(more.profile.hardCap, 3); // p90 ceiling
  assert.ok(
    more.warnings.some((w) => /hard-cap delta \+1 clamped to 3/.test(w)),
    `expected clamp warning, got ${JSON.stringify(more.warnings)}`,
  );

  const override = JSON.parse((await run(runArgs('--overlay', p, '--hard-cap', '1', '--format', 'json'))).stdout);
  assert.equal(override.profile.hardCap, 1);
});

test('profile show prints a built profile summary, or its JSON', async () => {
  const shown = await run(['profile', 'show', PROFILE]);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /^profile show .*profile\.json/);
  assert.match(shown.stdout, /learning from \d+ merged reviews/);
  assert.match(shown.stdout, /hardCap \d+/);
  assert.match(shown.stdout, /wrote .*profile\.json/);

  const asJson = await run(['profile', 'show', PROFILE, '--json']);
  assert.equal(asJson.code, 0);
  assert.equal(JSON.parse(asJson.stdout).version, 1);

  const missing = await run(['profile', 'show', join(tmpdir(), 'definitely-missing.json')]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /cannot read profile file/);
});
