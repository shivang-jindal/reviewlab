/**
 * feedback.js — overlay store + feedback loop (SPEC §7).
 *
 * Everything lives in `.reviewlab/overlay.json` in the repo: reviewable,
 * versioned, portable. v0 commands:
 *   reviewlab feedback <comment-id> --up|--down|--nit
 *   reviewlab note "<convention text>"
 *
 * Comment ids are self-describing (`rl:<generator>:<topic>:<file>:<line>`),
 * so a verdict maps to a topic without extra state.
 *
 * Weight updates are bounded EMA steps (SPEC §7): up +0.15 (cap +1),
 * down -0.15 (floor -1), nit -0.5 (floor -1). A topic at weight <= -1 is
 * dropped by the policy filter immediately; after 3 nits a topic is also
 * appended to the neverFlag overlay (SPEC §7 `/rl nit` semantics).
 * `/rl more` / `/rl less` (hard-cap delta) are documented for v1.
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

export function readOverlay(overlayPath) {
  try {
    const raw = fs.readFileSync(overlayPath, 'utf8');
    const parsed = JSON.parse(raw);
    return { ...emptyOverlay(), ...parsed };
  } catch (err) {
    if (err && err.code === 'ENOENT') return emptyOverlay();
    throw err;
  }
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
