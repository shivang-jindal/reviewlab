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
    kept, suppressed = [], funnel, inspectedTopics = [], generatedTopics = [],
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
      hardCap: funnel.emitted >= 0 ? (profile?.verbosity?.hardCap ?? null) : null,
      fallback: Boolean(profile?.fallback),
    },
    funnel: { ...funnel },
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
      lines.push(`      reason: ${s.reason}${s.detail ? ` · ${s.detail}` : ''}`);
    }
  }
  return lines.join('\n');
}
