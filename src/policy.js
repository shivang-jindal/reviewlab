/**
 * policy.js — the policy filter (SPEC §5). Pure function, no model.
 *
 * Rules, applied in this fixed order (every drop is logged with a reason):
 *   1. severity-below-threshold  severity < config.minSeverity (default "medium")
 *   2. low-confidence            confidence < config.minConfidence (default 0.75)
 *   3. skipped-path              generated / lockfile / vendored / skipList
 *   4. never-flag                topic in profile.neverFlag or overlay.neverFlag,
 *                                or accumulated topic weight <= -1 (nit floor)
 *   5. invalid-suggestion        suggestion present but not a valid +/- diff
 *   6. duplicate                 same file + adjacent lines (<= config.adjacency)
 *                                + cosine(token bags) > config.cosineThreshold
 *   7. citation-unresolved       no `path:line` evidence that resolves against
 *                                the diff snapshot (or file snapshot)
 *   8. hard-cap                  keep the top config.hardCap by
 *                                score = severity x confidence x styleWeight
 *                                (styleWeight = 1 + alwaysFlagWeight + overlayWeight)
 *                                Effective cap: --hard-cap if given, else
 *                                profile hardCap + overlay capDelta clamped to
 *                                [1, p90] (`/rl more` / `/rl less`).
 *
 * v1 rules intentionally NOT implemented in v0 (documented in README):
 * "alwaysFlag absent AND severity < high" drop, blindSpot generic-downweight,
 * dedupe against existing human comments, suggestion-compiles check.
 */

import { severityValue, isSkippedPath, cosineFromTokens, clamp } from './util.js';
import { contentTokens } from './themes.js';
import { verifyCitation } from './citations.js';

export const DEFAULT_POLICY = Object.freeze({
  minSeverity: 'medium',
  minConfidence: 0.75,
  adjacency: 2,
  cosineThreshold: 0.9,
  verifyCitations: true,
});

function severityRank(s) {
  const i = ['low', 'medium', 'high'].indexOf(s);
  return i === -1 ? -1 : i;
}

/** alwaysFlag weight from profile + overlay feedback weight for a topic. */
export function topicWeight(topic, profile, overlay) {
  const always = (profile?.alwaysFlag ?? []).find((e) => e.id === topic)?.weight ?? 0;
  const ov = overlay?.weights?.[topic] ?? 0;
  return clamp(always + ov, -1, 1.5);
}

function styleWeightFor(topic, profile, overlay) {
  return clamp(1 + topicWeight(topic, profile, overlay), 0.1, 3);
}

function neverFlagged(topic, profile, overlay) {
  const inProfile = (profile?.neverFlag ?? []).some((e) => e.id === topic);
  const overlayList = (overlay?.neverFlag ?? []).map((e) => (typeof e === 'string' ? e : e.topic));
  const inOverlay = overlayList.includes(topic);
  const floored = topicWeight(topic, profile, overlay) <= -1;
  if (inProfile) return 'profile.neverFlag';
  if (inOverlay) return 'overlay.neverFlag';
  if (floored) return 'weight floor (-1)';
  return null;
}

function suggestionIsValid(s) {
  const lines = String(s).split('\n').map((l) => l.trimEnd()).filter((l) => l.length > 0);
  if (lines.length === 0) return false;
  return lines.every((l) => l.startsWith('+') || l.startsWith('-'));
}

/**
 * @param {Array} candidates  from generateCandidates (or a fixed test set)
 * @param {object} ctx { diffIndex, profile, overlay, config, fileSnapshots }
 * @returns {{ kept: Array, suppressed: Array, reasons: Object, funnel: Object }}
 */
export function applyPolicy(candidates, ctx = {}) {
  const profile = ctx.profile ?? null;
  const overlay = ctx.overlay ?? null;
  const cfg = { ...DEFAULT_POLICY, ...(ctx.config ?? {}) };
  let capInfo;
  if (cfg.hardCap == null) {
    // `--hard-cap` (already in cfg) is an explicit per-run override and wins
    // over the overlay. Otherwise /rl more|less adjusts the profile cap.
    const base = profile?.verbosity?.hardCap ?? Infinity;
    const p90 = profile?.verbosity?.p90;
    const ceiling = Number.isFinite(p90) ? Math.max(1, p90) : Infinity;
    const delta = Number.isFinite(overlay?.capDelta) ? overlay.capDelta : 0;
    const raw = base + delta;
    const effective = Number.isFinite(raw) ? clamp(raw, 1, ceiling) : raw;
    cfg.hardCap = effective;
    capInfo = { base, delta, ceiling, effective, clamped: delta !== 0 && effective !== raw, overridden: false };
  } else {
    capInfo = { base: cfg.hardCap, delta: 0, ceiling: null, effective: cfg.hardCap, clamped: false, overridden: true };
  }

  let kept = [];
  const suppressed = [];
  const reasons = {};
  const drop = (c, reason, detail) => {
    suppressed.push({ id: c.id, reason, detail });
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  };

  for (const c of candidates) {
    // 1. severity threshold
    if (severityRank(c.severity) < severityRank(cfg.minSeverity)) {
      drop(c, 'severity-below-threshold', `${c.severity} < ${cfg.minSeverity}`);
      continue;
    }
    // 2. confidence floor
    if (!(c.confidence >= cfg.minConfidence)) {
      drop(c, 'low-confidence', `${c.confidence} < ${cfg.minConfidence}`);
      continue;
    }
    // 3. skip paths
    if (isSkippedPath(c.file, cfg.skipList ?? [])) {
      drop(c, 'skipped-path', c.file);
      continue;
    }
    // 4. neverFlag / weight floor
    const nf = neverFlagged(c.topic, profile, overlay);
    if (nf) {
      drop(c, 'never-flag', `topic ${c.topic} (${nf})`);
      continue;
    }
    // 5. suggestion validity
    if (c.suggestion !== undefined && c.suggestion !== null && !suggestionIsValid(c.suggestion)) {
      drop(c, 'invalid-suggestion', 'suggestion is not a +/- diff');
      continue;
    }
    // 6. dedupe against survivors so far
    let dup = null;
    for (const k of kept) {
      if (k.file !== c.file) continue;
      if (Math.abs(k.line - c.line) > cfg.adjacency) continue;
      const sim = cosineFromTokens(contentTokens(k.concern), contentTokens(c.concern));
      if (sim > cfg.cosineThreshold) {
        dup = { id: k.id, sim };
        break;
      }
    }
    if (dup) {
      drop(c, 'duplicate', `~${dup.id} (cosine ${dup.sim.toFixed(2)})`);
      continue;
    }
    // 7. citation enforcement
    if (cfg.verifyCitations) {
      const v = verifyCitation(c, {
        diffIndex: ctx.diffIndex,
        fileSnapshots: ctx.fileSnapshots,
        profile,
      });
      if (!v.ok) {
        drop(c, 'citation-unresolved', v.reason);
        continue;
      }
    }
    kept.push(c);
  }

  // 8. hard cap: keep highest severity x confidence x styleWeight
  if (kept.length > cfg.hardCap) {
    const scored = kept.map((c, idx) => ({
      c,
      idx,
      score: severityValue(c.severity) * c.confidence * styleWeightFor(c.topic, profile, overlay),
    }));
    scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    const keepSet = scored.slice(0, cfg.hardCap);
    const dropSet = scored.slice(cfg.hardCap);
    const keepIds = new Set(keepSet.map((s) => s.c.id));
    for (const s of dropSet) {
      const cutoff = keepSet.length ? keepSet[keepSet.length - 1].score : 0;
      drop(s.c, 'hard-cap', `score ${s.score.toFixed(3)} <= cutoff ${cutoff.toFixed(3)} (cap ${cfg.hardCap})`);
    }
    kept = kept.filter((c) => keepIds.has(c.id));
  }

  const funnel = {
    candidates: candidates.length,
    suppressed: suppressed.length,
    emitted: kept.length,
    reasons: { ...reasons },
  };
  return { kept, suppressed, reasons, funnel, hardCap: cfg.hardCap, capInfo };
}

/** Score exposed for tests/debugging. */
export function candidateScore(c, profile, overlay) {
  return severityValue(c.severity) * c.confidence * styleWeightFor(c.topic, profile, overlay);
}
