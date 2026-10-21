/**
 * util.js — small pure helpers shared across the pipeline.
 */

export const SEVERITIES = ['low', 'medium', 'high'];

export function severityValue(sev) {
  const i = SEVERITIES.indexOf(sev);
  return i === -1 ? 0 : i + 1; // low=1, medium=2, high=3
}

export function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

/** Standard median; averages the two middle values for even counts. */
export function median(nums) {
  if (!nums || nums.length === 0) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Nearest-rank percentile (1-indexed, ceil(p*n)-th smallest). */
export function percentileNearestRank(nums, p) {
  if (!nums || nums.length === 0) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(p * s.length));
  return s[Math.min(rank, s.length) - 1];
}

/** Round to `digits` decimals, stabilizing JSON output. */
export function round(n, digits = 2) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

const LOCKFILE_NAMES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json',
  'bun.lockb', 'bun.lock', 'Cargo.lock', 'go.sum', 'Gemfile.lock',
  'poetry.lock', 'Pipfile.lock', 'composer.lock', 'flake.lock', 'gradle.lockfile',
]);
const LOCKFILE_SUFFIXES = ['.lock'];

export function isLockfilePath(p) {
  const base = p.split('/').pop();
  if (LOCKFILE_NAMES.has(base)) return true;
  return LOCKFILE_SUFFIXES.some((sfx) => base.endsWith(sfx));
}

const GENERATED_PATTERNS = [
  /(^|\/)dist\//, /(^|\/)build\//, /(^|\/)out\//, /(^|\/)vendor\//,
  /(^|\/)node_modules\//, /(^|\/)__generated__\//, /(^|\/)coverage\//,
  /\.generated\./, /_generated\./, /\.min\.(js|css)$/, /\.map$/,
  /\.bundle\.js$/, /\.d\.ts$/, /\.pb\.go$/, /_pb2(\.py)?$/, /\.snap$/,
  /(^|\/)package-lock\.json$/, /(^|\/)vendor\//,
];

export function isGeneratedPath(p) {
  return GENERATED_PATTERNS.some((re) => re.test(p));
}

/** Skip-list: generated, lockfiles, vendored, minified, plus user patterns. */
export function isSkippedPath(p, extra = []) {
  if (isGeneratedPath(p) || isLockfilePath(p)) return true;
  return extra.some((pat) => {
    if (pat instanceof RegExp) return pat.test(p);
    return p.startsWith(String(pat)) || p.includes(String(pat));
  });
}

/**
 * Bag-of-tokens cosine similarity between two concern strings
 * (lowercased, non-alnum stripped, stopwords dropped by caller convention —
 * we drop them here via the shared stopword set injected to avoid a cycle).
 */
export function cosineFromTokens(tokensA, tokensB) {
  if (tokensA.length === 0 || tokensB.length === 0) return 0;
  const count = (toks) => {
    const m = new Map();
    for (const t of toks) m.set(t, (m.get(t) ?? 0) + 1);
    return m;
  };
  const a = count(tokensA);
  const b = count(tokensB);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const v of a.values()) na += v * v;
  for (const v of b.values()) nb += v * v;
  for (const [k, v] of a) {
    const w = b.get(k);
    if (w) dot += v * w;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Fixed ISO timestamp from an injected clock (or real Date fallback). */
export function isoFrom(now) {
  const d = typeof now === 'function' ? now() : (now ?? new Date());
  return new Date(d).toISOString();
}

/** Locale-independent string comparison (determinism across machines). */
export function cmpStr(x, y) {
  return x < y ? -1 : x > y ? 1 : 0;
}
