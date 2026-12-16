/**
 * run.js — the v0 run pipeline (SPEC §4, no LLM):
 *   1 ingest     parse unified diff (untrusted data)
 *   2 scope      hunks -> changed units; generated/lockfile paths skipped
 *   3 candidates deterministic heuristic generators (candidates.js)
 *   4 policy     applyPolicy (policy.js) — the product
 *   5 citations  verified inside the filter (citations.js)
 *   6 assemble   draft review + checked-and-clean (emit.js)
 *
 * Deterministic: same diff + profile + overlay + fixed clock => identical
 * markdown and JSON, byte for byte.
 */

import { parseDiff } from './diff.js';
import { generateCandidates } from './candidates.js';
import { applyPolicy } from './policy.js';
import { assembleReview } from './emit.js';

/**
 * @param {object} args
 *   diffText (string, required), profile (object, required),
 *   overlay (object|null), now (injected clock), config (policy config),
 *   fileSnapshots ({path -> source}) optional citation backstop
 * @returns {{ diffIndex, candidates, kept, suppressed, funnel, review, inspectedTopics }}
 */
export function runPipeline(args) {
  const {
    diffText, profile, overlay = null, now, config = {}, fileSnapshots,
  } = args;

  const diffIndex = parseDiff(diffText);
  const { candidates, inspectedTopics, generatedTopics } = generateCandidates(diffIndex, config);
  const policy = applyPolicy(candidates, {
    diffIndex,
    profile,
    overlay,
    config,
    fileSnapshots,
  });

  const warnings = [...(profile?.warnings ?? [])];
  if (policy.capInfo?.clamped) {
    const { delta, effective, ceiling } = policy.capInfo;
    const ceil = Number.isFinite(ceiling) ? `, ceiling p90 ${ceiling}` : '';
    warnings.push(`hard-cap delta ${delta > 0 ? '+' : ''}${delta} clamped to ${effective} (floor 1${ceil})`);
  }
  if (overlay && overlay.notes && overlay.notes.length > 0) {
    warnings.push(`${overlay.notes.length} overlay note(s) available (v1 applies them at generation)`);
  }

  const review = assembleReview({
    kept: policy.kept,
    suppressed: policy.suppressed,
    funnel: policy.funnel,
    hardCap: policy.hardCap, // effective cap (--hard-cap override or profile default)
    inspectedTopics,
    generatedTopics,
    profile,
    diffStats: diffIndex.stats,
    warnings,
    now,
    dryRun: true, // v0 never posts; see README "v0 status"
  });

  return {
    diffIndex,
    candidates,
    inspectedTopics,
    generatedTopics,
    kept: policy.kept,
    suppressed: policy.suppressed,
    reasons: policy.reasons,
    funnel: policy.funnel,
    hardCap: policy.hardCap,
    capInfo: policy.capInfo,
    review,
  };
}
