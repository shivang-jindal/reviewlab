/**
 * emit.js — draft review assembly (SPEC §4 step 7 + §5 emitted format).
 *
 * Deterministic: everything is derived from (kept, suppressed, profile,
 * inspectedTopics, clock). The clock is injected. Output passes through the
 * sanitizer (SPEC §8.3) on the way out.
 */

import { sanitizeMarkdown, sanitizeText } from './sanitize.js';
import { cmpStr, isoFrom } from './util.js';

export const HEADER =
  'AI-generated draft review — not a substitute for human approval';

const SEV_RANK = { high: 0, medium: 1, low: 2 };

function sortComments(comments) {
  return [...comments].sort(
    (a, b) =>
      (SEV_RANK[a.severity] ?? 9) - (SEV_RANK[b.severity] ?? 9) ||
      cmpStr(a.file, b.file) ||
      a.line - b.line ||
      cmpStr(a.id, b.id),
  );
}

/**
 * @param {object} args
 *   kept, suppressed, funnel   — from applyPolicy
 *   inspectedTopics            — topics the generators actually inspected
 *   profile                    — style profile in use
 *   diffStats                  — {files, addedLines, removedLines}
 *   warnings                   — extra warnings (corpus size, etc.)
 *   now                        — injected clock (function or Date)
 *   dryRun                     — always true in v0 (posting deferred)
 * @returns {{ markdown: string, json: object }}
 */
export function assembleReview(args) {
  const {
    kept, suppressed = [], funnel, hardCap = null, inspectedTopics = [], generatedTopics = [],
    profile, diffStats = {}, warnings = [], now, dryRun = true,
  } = args;

  const comments = sortComments(kept).map((c) => ({
    id: c.id,
    severity: c.severity,
    confidence: c.confidence,
    topic: c.topic,
    file: c.file,
    line: c.line,
    concern: sanitizeText(c.concern),
    evidence: (c.evidence ?? []).map((e) => sanitizeText(e)),
    ...(c.suggestion ? { suggestion: sanitizeText(c.suggestion) } : {}),
  }));

  // "Checked and clean": inspected areas with NO findings at all — an area
  // whose finding was policy-suppressed is not claimed clean (the funnel
  // shows it as a drop instead).
  const withFindings = new Set(generatedTopics);
  const clean = [...new Set(inspectedTopics)]
    .filter((t) => !withFindings.has(t))
    .sort()
    .map((topic) => ({ topic, note: 'inspected, no findings' }));

  const subject = profile?.subject?.id ?? '@unknown';
  const blindSpots = [...new Set((profile?.blindSpots ?? []).map(String))].sort(cmpStr);
  const generatedAt = isoFrom(now);

  const lines = [];
  lines.push(`> **${HEADER}**`);
  lines.push('');
  lines.push(
    `draft · ${dryRun ? 'dry-run (posting deferred in v0)' : 'ready to post'} · ` +
    `${comments.length} comment${comments.length === 1 ? '' : 's'} · profile \`${subject}\` · ` +
    `suppressed ${funnel.suppressed} of ${funnel.candidates} candidates`,
  );
  if (warnings && warnings.length > 0) {
    for (const w of warnings) lines.push(`warning: ${sanitizeText(w)}`);
  }
  if (diffStats.files !== undefined) {
    lines.push(
      `scope: ${diffStats.files} file${diffStats.files === 1 ? '' : 's'} changed, ` +
      `${diffStats.addedLines ?? 0} added / ${diffStats.removedLines ?? 0} removed lines`,
    );
  }
  if (blindSpots.length > 0) {
    // SPEC §2: a profile knows its owner's blind spots, so every run says
    // which ones it is deliberately covering.
    lines.push(
      `blind spots: ${blindSpots.map((b) => `\`${sanitizeText(b)}\``).join(', ')} ` +
      '— rarely the point of your comments; kept in scope on purpose',
    );
  }
  lines.push('');

  for (const c of comments) {
    lines.push('---');
    lines.push('');
    lines.push(`**[${c.severity}]** · ${c.concern}`);
    lines.push(`evidence: ${c.evidence.map((e) => `\`${e}\``).join(' + ')}`);
    if (c.suggestion) {
      lines.push('suggestion:');
      lines.push('```diff');
      lines.push(c.suggestion);
      lines.push('```');
    }
    lines.push('feedback: 👍 if useful · 👎 if noise — tunes this profile');
    lines.push(`id: \`${c.id}\``);
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push('### Checked and clean');
  if (clean.length === 0) {
    lines.push('- (every inspected area produced a finding)');
  } else {
    for (const cl of clean) lines.push(`- \`${cl.topic}\` — ${cl.note}`);
  }
  lines.push('');

  const markdown = sanitizeMarkdown(lines.join('\n'));

  const json = {
    version: 1,
    kind: 'draft-review',
    generatedAt,
    dryRun: Boolean(dryRun),
    header: HEADER,
    profile: {
      subject,
      builtAt: profile?.corpus?.builtAt ?? null,
      // the EFFECTIVE cap the policy actually applied (--hard-cap override or
      // profile default) — the old `funnel.emitted >= 0` ternary was always
      // true (emitted is a count) and reported only the raw profile value
      hardCap: hardCap ?? null,
      fallback: Boolean(profile?.fallback),
    },
    funnel: { ...funnel },
    blindSpots: blindSpots.map((b) => sanitizeText(b)),
    suppressed: suppressed.map((s) => ({
      id: s.id,
      reason: s.reason,
      detail: sanitizeText(s.detail ?? ''),
    })),
    comments,
    clean,
    warnings: [...warnings].map((w) => sanitizeText(w)),
  };

  return { markdown, json };
}

/**
 * Render the review as SARIF 2.1.0 — machine-readable annotations for CI /
 * code-scanning ingestion (GitHub, VS Code, the SARIF viewers). One result
 * per emitted comment:
 *   severity high|medium|low -> level error|warning|note
 *   topic                    -> a tool rule (deduped, sorted)
 *   file+line                -> physicalLocation artifactLocation/region
 *   id / confidence / evidence / suggestion -> result properties
 * Byte-stable for identical review json: rules sorted, result order is the
 * one assembleReview guarantees (sortComments).
 * @param {object} reviewJson the assembled review json (result.review.json)
 * @returns {object} a SARIF 2.1.0 document
 */
export function renderSarif(reviewJson) {
  const LEVEL = { high: 'error', medium: 'warning', low: 'note' };
  const comments = reviewJson.comments ?? [];
  const topics = [...new Set(comments.map((c) => c.topic))].sort();
  const ruleIndex = new Map(topics.map((t, i) => [t, i]));

  const results = comments.map((c) => {
    const properties = {
      severity: c.severity,
      confidence: c.confidence,
      evidence: c.evidence ?? [],
    };
    if (c.suggestion != null) properties.suggestion = c.suggestion;
    return {
      ruleId: c.topic,
      ruleIndex: ruleIndex.get(c.topic),
      level: LEVEL[c.severity] ?? 'note',
      message: { text: c.concern },
      locations: [{
        physicalLocation: {
          artifactLocation: { uri: toUri(c.file) },
          region: { startLine: c.line },
        },
      }],
      partialFingerprints: { 'reviewlab/commentId': c.id },
      properties,
    };
  });

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'reviewlab',
          version: reviewJson.version,
          rules: topics.map((t) => ({
            id: t,
            shortDescription: { text: t },
          })),
        },
      },
      columnKind: 'utf16CodeUnits',
      results,
    }],
  };
}

/** Diff-side file path -> relative URI (forward slashes, percent-escaped).
 * encodeURI encodes '%' once itself, so no pre-escaping is needed; it does
 * NOT encode '#' or '?' — those are structural to URIs, so a file named
 * `a#b.md` would be truncated at the '#' by SARIF consumers. */
function toUri(file) {
  return encodeURI(String(file).replace(/\\/g, '/'))
    .replace(/#/g, '%23')
    .replace(/\?/g, '%3F');
}

/** Render the funnel block printed by `run --explain` / `explain`. */
export function renderFunnel(funnel, suppressed) {
  const lines = [];
  lines.push('policy funnel');
  lines.push(`  candidates: ${funnel.candidates}`);
  lines.push(`  suppressed: ${funnel.suppressed}`);
  const reasonKeys = Object.keys(funnel.reasons).sort();
  for (const r of reasonKeys) {
    lines.push(`    ${r.padEnd(26)} ${funnel.reasons[r]}`);
  }
  lines.push(`  emitted:    ${funnel.emitted}`);
  if (suppressed && suppressed.length > 0) {
    lines.push('  drops:');
    for (const s of suppressed) {
      lines.push(`    - ${s.id}`);
      // sanitize like the JSON path does — detail carries PR-sourced text
      // and this block is printed to a terminal
      lines.push(`      reason: ${s.reason}${s.detail ? ` · ${sanitizeText(s.detail)}` : ''}`);
    }
  }
  return lines.join('\n');
}
