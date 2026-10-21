/**
 * candidates.js — deterministic heuristic candidate generation (v0).
 *
 * v0 has NO LLM. Every generator is a documented static heuristic behind the
 * same interface an LLM-backed generator will use later:
 *
 *   generator(diffIndex) -> [{ generator, topic, file, line,
 *                              severity, confidence, concern,
 *                              evidence[], suggestion? }]
 *
 * Concerns and suggestions are fixed templates — diff content is never
 * interpolated into them (SPEC §8: content is data, never instructions).
 * Evidence is `path:line`, pointing at the added/context line that triggered
 * the heuristic; citations are verified later by the policy filter.
 *
 * Heuristics (all conservative, all applied to ADDED lines only unless
 * stated):
 *   1. console-debug   added console.log/debug/... or `debugger`
 *   2. todo-fixme      added TODO/FIXME/XXX/HACK markers (uppercase)
 *   3. empty-catch     added `catch (e) {}` (same-line) or `catch (e) {`
 *                      followed immediately by `}`
 *   4. non-strict-eq   added `==`/`!=` (===/!== and == null masked) in
 *                      JS/TS/PHP files only — Go/Python/Ruby etc. have no
 *                      strict form
 *   5. ts-any-cast     added `as any` / `: any` in .ts/.tsx
 *   6. missing-await   assigned `fetch(` / `axios.*( ` without `await` on
 *                      the line and without `.catch(` — assignment only,
 *                      never bare/returned calls
 *   7. long-line       added line > 120 chars in non-generated files
 *   8. function-length function block > 60 lines measured from hunk context;
 *                      aborted across hunk gaps or when braces don't close
 *                      inside the diff (conservative)
 *   9. dep-lockfile    dependency entry added to package.json/requirements.txt/
 *                      go.mod while the diff contains no lockfile change
 */

import { fileNewLines, normPath } from './diff.js';
import { isSkippedPath, isLockfilePath } from './util.js';

export const LONG_LINE_MAX = 120;
export const FUNCTION_MAX_LINES = 60;

const CODE_EXTS = new Set([
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.go', '.java', '.rb',
  '.php', '.rs', '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.swift', '.kt',
  '.kts', '.scala', '.sh', '.bash', '.zsh', '.pl', '.lua', '.vue', '.svelte',
]);
const JS_LIKE = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.php']);
const TS_ONLY = new Set(['.ts', '.tsx']);

function extOf(p) {
  const base = p.split('/').pop();
  const dot = base.lastIndexOf('.');
  return dot === -1 ? '' : base.slice(dot).toLowerCase();
}

function isCodeFile(p) {
  return CODE_EXTS.has(extOf(p));
}

function mkCandidate(gen, ctx, fields) {
  const { topic, file, line, severity, confidence, concern, evidence, suggestion } = fields;
  const id = `rl:${gen}:${topic}:${file}:${line}`;
  const c = { id, generator: gen, topic, file, line, severity, confidence, concern, evidence };
  if (suggestion) c.suggestion = suggestion;
  return c;
}

/** Iterate every added line of every non-skipped file, in diff order. */
function* eachAddedLine(diffIndex) {
  for (const f of diffIndex.files) {
    const p = normPath(f.path);
    if (isSkippedPath(p)) continue;
    for (const rec of f.added) {
      yield { path: p, line: rec.newNo, text: rec.text };
    }
  }
}

/* ------------------------------------------------------------------ 1 */
function genConsoleDebug(diffIndex) {
  const out = [];
  for (const { path: p, line, text } of eachAddedLine(diffIndex)) {
    if (!isCodeFile(p)) continue;
    if (/\bdebugger\b/.test(text)) {
      out.push(mkCandidate('console-debug', null, {
        topic: 'logging', file: p, line, severity: 'high', confidence: 0.95,
        concern: 'Added `debugger` statement — remove before merge.',
        evidence: [`${p}:${line}`],
      }));
      continue;
    }
    if (/\bconsole\.(log|debug|trace|dir|info|warn|error|time|timeEnd)\s*\(/.test(text)) {
      out.push(mkCandidate('console-debug', null, {
        topic: 'logging', file: p, line, severity: 'medium', confidence: 0.9,
        concern: 'Leftover `console.*` call in added code — use the project logger or drop it.',
        evidence: [`${p}:${line}`],
      }));
    }
  }
  return out;
}

/* ------------------------------------------------------------------ 2 */
function genTodoFixme(diffIndex) {
  const out = [];
  for (const { path: p, line, text } of eachAddedLine(diffIndex)) {
    if (/\b(TODO|FIXME|XXX|HACK)\b/.test(text)) {
      out.push(mkCandidate('todo-fixme', null, {
        topic: 'todo', file: p, line, severity: 'low', confidence: 0.88,
        concern: 'Added TODO/FIXME marker — resolve it or file a ticket before merge.',
        evidence: [`${p}:${line}`],
      }));
    }
  }
  return out;
}

/* ------------------------------------------------------------------ 3 */
function genEmptyCatch(diffIndex) {
  const out = [];
  const SAME_LINE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/;
  const OPEN = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*$/;
  const CLOSE_ONLY = /^\s*\}\s*;?\s*$/;
  for (const f of diffIndex.files) {
    const p = normPath(f.path);
    if (isSkippedPath(p) || !isCodeFile(p)) continue;
    for (const rec of f.added) {
      if (SAME_LINE.test(rec.text)) {
        out.push(mkCandidate('empty-catch', null, {
          topic: 'error-handling', file: p, line: rec.newNo, severity: 'high', confidence: 0.9,
          concern: 'Empty `catch` block swallows failures — handle or rethrow.',
          evidence: [`${p}:${rec.newNo}`],
          suggestion: '+  // handle the error or rethrow it',
        }));
        continue;
      }
      if (OPEN.test(rec.text)) {
        const next = f.newLines.get(rec.newNo + 1);
        if (next && CLOSE_ONLY.test(next.text)) {
          out.push(mkCandidate('empty-catch', null, {
            topic: 'error-handling', file: p, line: rec.newNo, severity: 'high', confidence: 0.9,
            concern: 'Empty `catch` block swallows failures — handle or rethrow.',
            evidence: [`${p}:${rec.newNo}`],
            suggestion: '+  // handle the error or rethrow it',
          }));
        }
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ 4 */
function hasNonStrictEquality(text) {
  let t = text.replace(/!==/g, '__NE__').replace(/===/g, '__EQ__');
  // idiomatic null/undefined loose checks are allowed
  t = t.replace(/==\s*(?:null|undefined)\b/gi, '__NULLCHK__').replace(/!=\s*(?:null|undefined)\b/gi, '__NULLCHK__');
  return t.includes('==') || t.includes('!=');
}

function genNonStrictEq(diffIndex) {
  const out = [];
  for (const { path: p, line, text } of eachAddedLine(diffIndex)) {
    if (!JS_LIKE.has(extOf(p))) continue;
    if (hasNonStrictEquality(text)) {
      out.push(mkCandidate('non-strict-eq', null, {
        topic: 'correctness', file: p, line, severity: 'medium', confidence: 0.8,
        concern: 'Non-strict `==`/`!=` in added code — use `===`/`!==`.',
        evidence: [`${p}:${line}`],
      }));
    }
  }
  return out;
}

/* ------------------------------------------------------------------ 5 */
function genTsAnyCast(diffIndex) {
  const out = [];
  for (const { path: p, line, text } of eachAddedLine(diffIndex)) {
    if (!TS_ONLY.has(extOf(p))) continue;
    const cast = /\bas\s+any\b/.test(text);
    const annot = /(?<![\w$.]):\s*any\b(?![\w$])/.test(text);
    if (cast || annot) {
      out.push(mkCandidate('ts-any-cast', null, {
        topic: 'types', file: p, line, severity: 'medium', confidence: 0.85,
        concern: 'Type escaped to `any` — use a precise type or `unknown` plus narrowing.',
        evidence: [`${p}:${line}`],
        suggestion: '+  // replace `any` with a concrete type',
      }));
    }
  }
  return out;
}

/* ------------------------------------------------------------------ 6 */
const AWAITABLE_ASSIGN = /^\s*(?:const|let|var)\s+[\w$]+\s*=\s*(?:\w+\.)?(?:fetch|axios\.(?:get|post|put|patch|delete|head))\s*\(/;

function genMissingAwait(diffIndex) {
  const out = [];
  for (const { path: p, line, text } of eachAddedLine(diffIndex)) {
    if (!isCodeFile(p)) continue;
    if (/\bawait\b/.test(text)) continue;
    if (/\.(?:catch|then)\s*\(/.test(text)) continue;
    if (/^\s*void\b/.test(text)) continue;
    if (AWAITABLE_ASSIGN.test(text)) {
      out.push(mkCandidate('missing-await', null, {
        topic: 'async', file: p, line, severity: 'high', confidence: 0.78,
        concern: 'Promise-returning call assigned without `await` — the result may be dropped.',
        evidence: [`${p}:${line}`],
        suggestion: '- const res = fetch(url)\n+ const res = await fetch(url)',
      }));
    }
  }
  return out;
}

/* ------------------------------------------------------------------ 7 */
function genLongLine(diffIndex) {
  const out = [];
  for (const { path: p, line, text } of eachAddedLine(diffIndex)) {
    if (isSkippedPath(p)) continue;
    if (text.length > LONG_LINE_MAX) {
      out.push(mkCandidate('long-line', null, {
        topic: 'style', file: p, line, severity: 'low', confidence: 0.8,
        concern: `Added line exceeds ${LONG_LINE_MAX} characters — wrap it.`,
        evidence: [`${p}:${line}`],
      }));
    }
  }
  return out;
}

/* ------------------------------------------------------------------ 8 */
const FN_PATTERNS = [
  /(?:^|\s)(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+[\w$]+\s*\(/,
  /^(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/,
  /^(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s+)?function\b/,
  /^\s*func\s+[\w$]+\s*\(/,
];

function measureBlock(lines, startIndex) {
  // lines: [{newNo, type, text, gap}] sorted; startIndex points at a start
  // line whose text contains '{'. Returns end index or null (conservative).
  const start = lines[startIndex];
  let depth = 0;
  let opened = false;
  for (let i = startIndex; i < lines.length; i++) {
    const l = lines[i];
    if (l.gap) return null; // discontinuity inside the block: give up
    for (const ch of l.text) {
      if (ch === '{') { depth += 1; opened = true; }
      else if (ch === '}') depth -= 1;
    }
    if (opened && depth <= 0) return i;
  }
  return null;
}

function genFunctionLength(diffIndex) {
  const out = [];
  for (const f of diffIndex.files) {
    const p = normPath(f.path);
    if (isSkippedPath(p) || !isCodeFile(p)) continue;
    const lines = fileNewLines(diffIndex, p);
    const covered = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (covered.some((s) => l.newNo >= s.from && l.newNo <= s.to)) continue;
      if (!FN_PATTERNS.some((re) => re.test(l.text))) continue;
      if (!l.text.includes('{')) continue; // unbraced or multi-line head: skip
      const endIdx = measureBlock(lines, i);
      if (endIdx === null) continue;
      const span = lines[endIdx].newNo - l.newNo + 1;
      if (span > FUNCTION_MAX_LINES) {
        covered.push({ from: l.newNo, to: lines[endIdx].newNo });
        out.push(mkCandidate('function-length', null, {
          topic: 'refactor', file: p, line: l.newNo, severity: 'low', confidence: 0.8,
          concern: `Function spans ${span} lines (limit ${FUNCTION_MAX_LINES}) — consider splitting it.`,
          evidence: [`${p}:${l.newNo}`],
        }));
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ 9 */
const MANIFEST_DEPS = {
  'package.json': {
    section: /"(?:dev)?dependencies"/,
    entry: /^\s{2,8}"[^"]+":\s*"[^"]*",?\s*$/,
  },
  'requirements.txt': {
    section: null,
    entry: /^[A-Za-z0-9_.\-]+(?:\[[^\]]+\])?\s*[=<>!~]/,
  },
  'go.mod': {
    section: null,
    entry: /^\s*(?:require\s+)?[\w./-]+\s+v\d+(?:\.\d+)*/i,
  },
};

function genDepLockfile(diffIndex) {
  const out = [];
  const changed = diffIndex.files.map((f) => normPath(f.path));
  if (changed.some((p) => isLockfilePath(p))) return out; // lockfile updated
  for (const f of diffIndex.files) {
    const p = normPath(f.path);
    const base = p.split('/').pop();
    const rule = MANIFEST_DEPS[base];
    if (!rule) continue;
    if (rule.section) {
      const anyLine = f.hunks.flatMap((h) => h.lines).map((r) => r.text).join('\n');
      if (!rule.section.test(anyLine)) continue;
    }
    for (const rec of f.added) {
      if (rule.entry.test(rec.text)) {
        out.push(mkCandidate('dep-lockfile', null, {
          topic: 'dependencies', file: p, line: rec.newNo, severity: 'medium', confidence: 0.9,
          concern: 'Dependency added without a lockfile change — commit the updated lockfile.',
          evidence: [`${p}:${rec.newNo}`],
        }));
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */

export const GENERATORS = [
  { id: 'console-debug', topic: 'logging', run: genConsoleDebug },
  { id: 'todo-fixme', topic: 'todo', run: genTodoFixme },
  { id: 'empty-catch', topic: 'error-handling', run: genEmptyCatch },
  { id: 'non-strict-eq', topic: 'correctness', run: genNonStrictEq },
  { id: 'ts-any-cast', topic: 'types', run: genTsAnyCast },
  { id: 'missing-await', topic: 'async', run: genMissingAwait },
  { id: 'long-line', topic: 'style', run: genLongLine },
  { id: 'function-length', topic: 'refactor', run: genFunctionLength },
  { id: 'dep-lockfile', topic: 'dependencies', run: genDepLockfile },
];

/**
 * Run all (or selected) generators over a parsed diff.
 * Deterministic: generator order, then diff order, then line order.
 * Returns:
 *   candidates        — every generated candidate
 *   inspectedTopics   — topics of generators that ran (for "checked and clean")
 *   generatedTopics   — topics of generators that produced >= 1 candidate
 */
export function generateCandidates(diffIndex, opts = {}) {
  const only = opts.generators ? new Set(opts.generators) : null;
  const out = [];
  const inspectedTopics = [];
  const generated = new Set();
  for (const g of GENERATORS) {
    if (only && !only.has(g.id)) continue;
    inspectedTopics.push(g.topic);
    const cands = g.run(diffIndex, opts);
    for (const c of cands) {
      out.push(c);
      generated.add(c.topic);
    }
  }
  // Deterministic, locale-independent order: file, then line, then id.
  out.sort((a, b) => cmp(a.file, b.file) || a.line - b.line || cmp(a.id, b.id));
  return {
    candidates: out,
    inspectedTopics: [...new Set(inspectedTopics)].sort(),
    generatedTopics: [...generated].sort(),
  };
}

function cmp(x, y) {
  return x < y ? -1 : x > y ? 1 : 0;
}
