/**
 * feedback.js — overlay store + feedback loop (SPEC §7).
 *
 * Everything lives in `.reviewlab/overlay.json` in the repo: reviewable,
 * versioned, portable. v0 commands:
 *   reviewlab feedback <comment-id> --up|--down|--nit
 *   reviewlab note "<convention text>"
 *   reviewlab cap more|less|reset
 *
 * Comment ids are self-describing (`rl:<generator>:<topic>:<file>:<line>`),
 * so a verdict maps to a topic without extra state.
 *
 * Weight updates are bounded EMA steps (SPEC §7): up +0.15 (cap +1),
 * down -0.15 (floor -1), nit -0.5 (floor -1). A topic at weight <= -1 is
 * dropped by the policy filter immediately; after 3 nits a topic is also
 * appended to the neverFlag overlay (SPEC §7 `/rl nit` semantics).
 * `/rl more` / `/rl less` map to `reviewlab cap more|less`: they adjust the
 * stored capDelta by ±1, which the policy filter applies to the effective
 * hard cap (floor 1, ceiling p90) unless --hard-cap overrides it.
 */

import fs from 'node:fs';
import path from 'node:path';
import { clamp } from './util.js';

export const UP_STEP = 0.15;
export const DOWN_STEP = -0.15;
export const NIT_STEP = -0.5;
export const NIT_NEVER_FLAG_AFTER = 3;
export const WEIGHT_MIN = -1;
export const WEIGHT_MAX = 1;

export const DEFAULT_OVERLAY_PATH = path.join('.reviewlab', 'overlay.json');

/** The overlay is user-owned repo data: corrupt shapes get a clear error. */
export class OverlayError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OverlayError';
  }
}

export function emptyOverlay() {
  return {
    version: 1,
    comments: [],
    weights: {},
    neverFlag: [],
    notes: [],
    capDelta: 0,
  };
}

/** Parse `rl:<generator>:<topic>:<file>:<line>` ids. Returns null if invalid. */
export function parseCommentId(id) {
  const s = String(id ?? '');
  if (!s.startsWith('rl:')) return null;
  const rest = s.slice(3);
  const first = rest.indexOf(':');
  if (first === -1) return null;
  const generator = rest.slice(0, first);
  const afterGen = rest.slice(first + 1);
  const second = afterGen.indexOf(':');
  if (second === -1) return null;
  const topic = afterGen.slice(0, second);
  const fileLine = afterGen.slice(second + 1);
  const lastColon = fileLine.lastIndexOf(':');
  if (lastColon <= 0) return null;
  const file = fileLine.slice(0, lastColon);
  const line = Number(fileLine.slice(lastColon + 1));
  if (!generator || !topic || !file || !Number.isInteger(line) || line < 1) return null;
  return { generator, topic, file, line };
}

/**
 * Validate the fields the pipeline actually dereferences. A hand-edited or
 * half-written overlay must fail loudly here instead of crashing later (e.g.
 * `neverFlag.map is not a function`) or poisoning weights with NaN.
 */
export function validateOverlay(parsed, overlayPath = DEFAULT_OVERLAY_PATH) {
  const bad = (msg) => {
    throw new OverlayError(`invalid overlay ${overlayPath}: ${msg}`);
  };
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    bad('expected a JSON object');
  }
  if (parsed.version !== undefined && parsed.version !== 1) {
    bad(`unsupported version ${JSON.stringify(parsed.version)} (expected 1)`);
  }
  for (const key of ['comments', 'neverFlag', 'notes']) {
    if (parsed[key] !== undefined && !Array.isArray(parsed[key])) bad(`${key} must be an array`);
  }
  if (parsed.weights !== undefined) {
    if (parsed.weights === null || typeof parsed.weights !== 'object' || Array.isArray(parsed.weights)) {
      bad('weights must be an object');
    }
    for (const [topic, w] of Object.entries(parsed.weights)) {
      if (!Number.isFinite(w)) bad(`weights.${topic} must be a finite number`);
    }
  }
  if (parsed.capDelta !== undefined) {
    if (!Number.isFinite(parsed.capDelta)) bad('capDelta must be a number');
    if (!Number.isInteger(parsed.capDelta)) {
      bad(`capDelta must be an integer (got ${JSON.stringify(parsed.capDelta)})`);
    }
  }
  return parsed;
}

export function readOverlay(overlayPath) {
  let raw;
  try {
    raw = fs.readFileSync(overlayPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return emptyOverlay();
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new OverlayError(`invalid overlay ${overlayPath}: not valid JSON (${err.message})`);
  }
  validateOverlay(parsed, overlayPath);
  return { ...emptyOverlay(), ...parsed };
}

export function writeOverlay(overlayPath, overlay) {
  fs.mkdirSync(path.dirname(overlayPath), { recursive: true });
  fs.writeFileSync(overlayPath, `${JSON.stringify(overlay, null, 2)}\n`, 'utf8');
  return overlayPath;
}

function bumpWeight(overlay, topic, step) {
  const cur = overlay.weights[topic] ?? 0;
  const next = clamp(round3(cur + step), WEIGHT_MIN, WEIGHT_MAX);
  overlay.weights[topic] = next;
  return next;
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

/**
 * Apply a verdict to a comment id.
 * @returns {{ topic, weight, verdict, neverFlagged, nitCount, id }}
 */
export function recordVerdict(overlay, commentId, verdict, opts = {}) {
  const parsed = parseCommentId(commentId);
  if (!parsed) throw new Error(`invalid comment id: ${commentId}`);
  if (!['up', 'down', 'nit'].includes(verdict)) {
    throw new Error(`invalid verdict: ${verdict}`);
  }
  const now = opts.now;
  const at = new Date(typeof now === 'function' ? now() : (now ?? new Date())).toISOString();

  const step = verdict === 'up' ? UP_STEP : verdict === 'down' ? DOWN_STEP : NIT_STEP;
  const weight = bumpWeight(overlay, parsed.topic, step);

  const entry = {
    id: commentId,
    generator: parsed.generator,
    topic: parsed.topic,
    verdict,
    weight,
    at,
  };
  overlay.comments.push(entry);

  let nitCount = 0;
  if (verdict === 'nit') {
    nitCount = overlay.comments.filter((c) => c.topic === parsed.topic && c.verdict === 'nit').length;
    if (nitCount >= NIT_NEVER_FLAG_AFTER) {
      const already = overlay.neverFlag.some((e) =>
        (typeof e === 'string' ? e : e.topic) === parsed.topic);
      if (!already) {
        overlay.neverFlag.push({ topic: parsed.topic, nits: nitCount, addedAt: at });
      }
    }
  }

  return {
    ...parsed,
    verdict,
    weight,
    nitCount,
    neverFlagged: overlay.neverFlag.some((e) =>
      (typeof e === 'string' ? e : e.topic) === parsed.topic),
  };
}

export const CAP_DIRECTIONS = ['more', 'less', 'reset'];

/**
 * Adjust the stored hard-cap delta (`/rl more` / `/rl less`).
 * The delta is applied at run time against the profile's hardCap, clamped to
 * [1, p90] by the policy filter (which has the profile; this store does not).
 * @returns {{ direction: string, capDelta: number }}
 */
export function adjustCap(overlay, direction) {
  if (!CAP_DIRECTIONS.includes(direction)) {
    throw new Error(`invalid cap direction: ${direction} (expected more|less|reset)`);
  }
  const cur = Number.isFinite(overlay.capDelta) ? overlay.capDelta : 0;
  const next = direction === 'reset' ? 0 : direction === 'more' ? cur + 1 : cur - 1;
  overlay.capDelta = next;
  return { direction, capDelta: next };
}

/** Append a repo convention note (`/rl note <text>` semantics). */
export function addNote(overlay, text, opts = {}) {
  const t = String(text ?? '').trim();
  if (!t) throw new Error('note text is empty');
  const now = opts.now;
  const at = new Date(typeof now === 'function' ? now() : (now ?? new Date())).toISOString();
  const note = { text: t, at };
  overlay.notes.push(note);
  return note;
}
