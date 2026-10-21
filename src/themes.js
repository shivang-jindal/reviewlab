/**
 * themes.js — review theme vocabulary, stopword list, tokenizer.
 *
 * v0 is deliberately heuristic: a fixed lexicon maps tokens to named review
 * themes (the "topics" used by focusOrder / alwaysFlag / neverFlag and by the
 * policy filter's weight adjustments). No embeddings, no model.
 */

// Ordered: first theme containing a token wins. Keep order stable — it is
// part of determinism.
export const THEME_LEXICON = [
  ['error-handling', ['error', 'errors', 'err', 'catch', 'caught', 'exception', 'exceptions', 'throw', 'throws', 'thrown', 'swallow', 'swallowed', 'handle', 'handled', 'handling', 'failure', 'failures', 'fail', 'fails', 'fallback', 'retry']],
  ['correctness', ['correctness', 'bug', 'bugs', 'wrong', 'incorrect', 'null', 'undefined', 'crash', 'crashes', 'edge', 'breaks', 'broken', 'mistake', 'regression', 'deref', 'race']],
  ['async', ['await', 'awaited', 'awaiting', 'async', 'promise', 'promises', 'unhandled', 'reject', 'rejects', 'rejected', 'rejecting', 'rejection', 'rejections', 'fire-and-forget', 'sequentially', 'concurrent']],
  ['tests', ['test', 'tests', 'testing', 'coverage', 'spec', 'specs', 'assert', 'assertion', 'assertions', 'fixture', 'fixtures', 'mock', 'mocks']],
  ['naming', ['naming', 'name', 'names', 'rename', 'renamed', 'identifier', 'called']],
  ['performance', ['perf', 'performance', 'slow', 'slower', 'latency', 'cache', 'caching', 'cached', 'allocation', 'allocations', 'inefficient', 'hot-path', 'bottleneck']],
  ['api-design', ['api', 'apis', 'interface', 'interfaces', 'signature', 'parameter', 'parameters', 'param', 'params', 'argument', 'arguments', 'public', 'breaking', 'backward', 'compatibility', 'compatible', 'deprecation', 'deprecated']],
  ['logging', ['log', 'logs', 'logging', 'logger', 'console', 'print', 'prints', 'stdout', 'debug', 'debugger']],
  ['import-order', ['import', 'imports', 'ordering', 'reorder', 'require', 'requires']],
  ['comment-style', ['comment', 'comments', 'commented', 'wording', 'prose']],
  ['style', ['style', 'styles', 'format', 'formatting', 'indent', 'indentation', 'whitespace', 'semicolon', 'semicolons', 'spacing', 'prettier', 'lint', 'linting', 'tabs']],
  ['dependencies', ['dependency', 'dependencies', 'dep', 'deps', 'lockfile', 'lockfiles', 'lock', 'package', 'packages', 'version', 'versions', 'upgrade', 'upgrades']],
  ['documentation', ['doc', 'docs', 'documentation', 'readme', 'document', 'documents', 'documented', 'typo', 'typos', 'describe', 'described', 'description']],
  ['security', ['security', 'token', 'tokens', 'secret', 'secrets', 'injection', 'sanitize', 'sanitized', 'auth', 'authentication', 'credential', 'credentials', 'vulnerability', 'unsafe']],
  ['todo', ['todo', 'todos', 'fixme', 'xxx', 'hack', 'hacks']],
  ['refactor', ['refactor', 'refactoring', 'extract', 'extracted', 'split', 'splitting', 'monolith']],
  ['types', ['type', 'types', 'typed', 'any', 'generics', 'generic', 'strict', 'cast', 'casting', 'narrowing', 'overload']],
];

export const THEME_IDS = THEME_LEXICON.map(([id]) => id);

// token -> theme id (first match wins, built once).
export const TOKEN_TO_THEME = new Map();
for (const [id, tokens] of THEME_LEXICON) {
  for (const tok of tokens) {
    if (!TOKEN_TO_THEME.has(tok)) TOKEN_TO_THEME.set(tok, id);
  }
}

// English + code-filler stopwords. Deliberately excludes theme tokens
// ("null", "error", "any", ...) so lexicon mapping is never eaten by this list.
export const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'of', 'to', 'in',
  'on', 'at', 'for', 'with', 'from', 'by', 'as', 'is', 'are', 'was', 'were',
  'be', 'been', 'being', 'it', 'its', 'this', 'that', 'these', 'those', 'we',
  'you', 'i', 'he', 'she', 'they', 'them', 'their', 'our', 'your', 'my', 'me',
  'do', 'does', 'did', 'done', 'have', 'has', 'had', 'will', 'would', 'can',
  'could', 'should', 'shall', 'may', 'might', 'must', 'not', 'no', 'nor', 'so',
  'than', 'too', 'very', 'just', 'about', 'into', 'over', 'under', 'out', 'up',
  'down', 'off', 'again', 'there', 'here', 'what', 'which', 'who', 'whom',
  'when', 'where', 'why', 'how', 'all', 'each', 'every', 'both', 'few', 'more',
  'most', 'other', 'some', 'such', 'only', 'own', 'same', 's', 't', 'don', 'now',
  'also', 'get', 'got', 'make', 'made', 'like', 'really', 'need', 'needs',
  'want', 'wants', 'use', 'used', 'using', 'way', 'one', 'two', 'via', 'per',
  'e', 'g', 'ie', 'etc', 'am', 'pm', 'let', 'see', 'look', 'looks', 'still',
  'even', 'here', 'above', 'below', 'between', 'because', 'while', 'during',
  'before', 'after', 'until', 'against', 'through',
]);

/** Lowercase alphanumeric tokenizer. */
export function tokenize(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** Content tokens: tokenize + drop stopwords. */
export function contentTokens(text) {
  return tokenize(text).filter((t) => !STOPWORDS.has(t));
}

/** Map a single token to a theme id, or null. */
export function themeOfToken(token) {
  return TOKEN_TO_THEME.get(token) ?? null;
}

/**
 * Themes present in a text (set), in first-occurrence order.
 */
export function themesIn(text) {
  const out = [];
  const seen = new Set();
  for (const tok of tokenize(text)) {
    const th = TOKEN_TO_THEME.get(tok);
    if (th && !seen.has(th)) {
      seen.add(th);
      out.push(th);
    }
  }
  return out;
}

/**
 * The primary theme of a comment: theme of the FIRST theme-bearing token in
 * the text. Comments in the corpus lead with their concern, so "first theme
 * token" is a cheap, deterministic stand-in for "what this comment is about".
 */
export function primaryTheme(text) {
  for (const tok of tokenize(text)) {
    const th = TOKEN_TO_THEME.get(tok);
    if (th) return th;
  }
  return null;
}
