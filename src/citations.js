/**
 * citations.js — citation enforcement (SPEC §4 step 6 / invariant #2).
 *
 * A candidate's evidence entries are `path:line` pointers (and optionally
 * convention ids like `.ctx/conventions.md#errors`). At least one `path:line`
 * must *resolve*:
 *   - the path is present in the parsed diff, AND
 *   - the line exists in that file's diff snapshot (added or context line),
 *   - or, when a file snapshot map {path -> source text} is provided,
 *     the file exists and the line is within its bounds.
 * Convention ids resolve against profile.repoConventions when present.
 * Anything that does not resolve means the comment is dropped.
 */

import { lineInDiff, normPath } from './diff.js';

/** Parse `path:line` (line = positive integer). Returns null if not a pointer. */
export function parsePointer(ptr) {
  const s = String(ptr ?? '').trim();
  const m = /^(.*):(\d+)$/.exec(s);
  if (!m) return null;
  const file = m[1];
  const line = Number(m[2]);
  if (!file || !Number.isInteger(line) || line < 1) return null;
  return { file: normPath(file), line };
}

/**
 * Does a single evidence entry resolve?
 * @returns {{ok: boolean, reason?: string}}
 */
export function resolvesEvidence(entry, { diffIndex, fileSnapshots, profile } = {}) {
  const e = String(entry ?? '').trim();
  if (!e) return { ok: false, reason: 'empty' };

  const ptr = parsePointer(e);
  if (ptr) {
    if (fileSnapshots && Object.prototype.hasOwnProperty.call(fileSnapshots, ptr.file)) {
      const src = fileSnapshots[ptr.file];
      const lines = String(src).split(/\r?\n/);
      if (ptr.line <= lines.length) return { ok: true, via: 'snapshot' };
      return { ok: false, reason: `line out of range: ${ptr.file}:${ptr.line} (file has ${lines.length} lines)` };
    }
    if (!diffIndex) return { ok: false, reason: 'no diff to verify against' };
    if (!diffIndex.byPath.has(ptr.file)) {
      return { ok: false, reason: `path not in diff: ${ptr.file}` };
    }
    if (!lineInDiff(diffIndex, ptr.file, ptr.line)) {
      return { ok: false, reason: `line not in diff snapshot: ${ptr.file}:${ptr.line}` };
    }
    return { ok: true, via: 'diff' };
  }

  // convention-style evidence, e.g. .ctx/conventions.md#errors
  const conv = profile?.repoConventions ?? [];
  if (conv.includes(e)) return { ok: true, via: 'convention' };
  return { ok: false, reason: `unresolvable evidence: ${e}` };
}

/**
 * A candidate passes citation enforcement only if it has at least one
 * resolving `path:line` pointer. Convention refs alone are not enough —
 * every shipped comment must point at concrete code.
 */
export function verifyCitation(candidate, ctx) {
  const evidence = Array.isArray(candidate.evidence) ? candidate.evidence : [];
  const pointers = evidence.map((e) => ({ e, p: parsePointer(e) })).filter((x) => x.p);
  if (pointers.length === 0) {
    return { ok: false, reason: 'no file:line evidence pointer' };
  }
  let lastFail = null;
  for (const { e } of pointers) {
    const r = resolvesEvidence(e, ctx);
    if (r.ok) return { ok: true, via: r.via };
    lastFail = r.reason;
  }
  return { ok: false, reason: lastFail ?? 'evidence does not resolve' };
}
