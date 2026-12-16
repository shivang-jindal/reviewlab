/**
 * emit.test.js — draft review assembly. The blind-spot section is the SPEC §2
 * promise that every run summary says which of the owner's blind spots the
 * bot is deliberately covering.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { assembleReview } from '../src/emit.js';

const NOW = () => new Date('2026-10-20T12:00:00.000Z');

function review(profileOver = {}) {
  return assembleReview({
    kept: [],
    suppressed: [],
    funnel: { candidates: 0, suppressed: 0, emitted: 0, reasons: {} },
    inspectedTopics: [],
    profile: { subject: { id: '@maintainer' }, corpus: {}, ...profileOver },
    diffStats: { files: 1, addedLines: 2, removedLines: 0 },
    now: NOW,
  });
}

test('blind spots are listed (sorted, sanitized) in the markdown summary and the json', () => {
  const res = review({ blindSpots: ['performance', 'api-design'] });
  assert.match(
    res.markdown,
    /blind spots: `api-design`, `performance` — rarely the point of your comments; kept in scope on purpose/,
  );
  assert.deepEqual(res.json.blindSpots, ['api-design', 'performance']);
});

test('no blind spots -> no line (abstention-first: silence over filler)', () => {
  const res = review({ blindSpots: [] });
  assert.doesNotMatch(res.markdown, /blind spots/);
  assert.deepEqual(res.json.blindSpots, []);
});
