/**
 * sanitize.js — output-side hardening (SPEC §8.3).
 *
 * Emitted markdown is allowlisted: repo-relative links (plus optionally
 * allowlisted hosts), at most 2 bare @mentions, no reaction-trigger lines,
 * no approval language outside the fixed AI header, no HTML comments.
 * All functions are pure and idempotent so they can be applied to the whole
 * rendered document as belt-and-braces.
 */

export const DEFAULT_ALLOWED_HOSTS = ['github.com', 'www.github.com'];

// Approval / endorsement language. Never emitted by reviewlab itself; any
// interpolated content carrying it gets redacted. The fixed header says
// "human approval" (noun) which this deliberately does not match.
const APPROVAL_RE = /\b(approve|approved|approving|lgtm|ship it|looks good to me|merge it now|merging now)\b/gi;

// Reaction-trigger tokens — GitHub treats a comment that is *only* one of
// these as a reaction command. Removed only when they own a whole line.
const REACTION_LINE_RE = /^\s*(\+1|-1|:\+1:|:-1:|:thumbsup:|:thumbsdown:|thumbsup|thumbsdown)\s*$/i;

// HTML comments can smuggle instructions aimed at other bots/markdown parsers.
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

// markdown link: [text](target)
const MD_LINK_RE = /\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g;

// GitHub handles: not preceded by a word char or '.' (avoids emails).
const MENTION_RE = /(^|[^A-Za-z0-9_.\-])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)(?![A-Za-z0-9-])/g;

// Any URL-ish token with a scheme (for bare URLs in prose).
const BARE_URL_RE = /(?<!\]\()(?<![A-Za-z0-9])((?:https?|javascript|data|file|ftp):\/\/[^\s)\]]+)/gi;

// Control characters except tab, newline and form feed-ish whitespace we keep:
// built via RegExp source so no literal control bytes live in this file.
const CONTROL_RE = new RegExp('[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]', 'g');

function hostOf(url) {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

function isRepoRelative(target) {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return false; // has a scheme
  if (target.startsWith('//')) return false;
  return true;
}

/**
 * Sanitize a single line of free text (concern, evidence, note).
 * Strips control chars, HTML comments, approval language, reaction-trigger
 * lines. Does not touch ordinary prose structure.
 */
export function sanitizeText(text) {
  let s = String(text ?? '');
  s = s.replace(/\r/g, '');
  s = s.replace(CONTROL_RE, ' ');
  s = s.replace(HTML_COMMENT_RE, '');
  s = s.replace(APPROVAL_RE, '[redacted]');
  const lines = s.split('\n').filter((l) => !REACTION_LINE_RE.test(l));
  return lines.join('\n').trim();
}

/**
 * Sanitize a rendered markdown document.
 *  - links: repo-relative kept; http(s) kept only for allowlisted hosts;
 *    everything else drops its target (text survives).
 *  - bare URLs: neutralized unless their host is allowlisted.
 *  - mentions: at most 2 distinct bare @handles; when over the limit all
 *    mentions lose their '@'.
 *  - approval language, reaction-trigger lines, HTML comments: removed.
 */
export function sanitizeMarkdown(md, opts = {}) {
  const allowed = new Set(
    (opts.allowedHosts ?? DEFAULT_ALLOWED_HOSTS).map((h) => h.toLowerCase()),
  );
  let s = String(md ?? '');
  s = s.replace(/\r/g, '');
  s = s.replace(CONTROL_RE, ' ');
  s = s.replace(HTML_COMMENT_RE, '');

  // markdown links
  s = s.replace(MD_LINK_RE, (whole, text, target) => {
    if (isRepoRelative(target)) return `[${text}](${target})`;
    const host = hostOf(target);
    if (host && allowed.has(host)) return `[${text}](${target})`;
    return `${text} (link removed)`;
  });

  // bare URLs in prose
  s = s.replace(BARE_URL_RE, (whole, url) => {
    const host = hostOf(url);
    if (host && allowed.has(host)) return url;
    return '[link removed]';
  });

  // mentions: count distinct, redact all if over the limit
  const found = [];
  for (const m of s.matchAll(MENTION_RE)) {
    const user = m[2];
    if (!found.includes(user)) found.push(user);
  }
  if (found.length > 2) {
    s = s.replace(MENTION_RE, (whole, pre, user) => `${pre}${user}`);
  }

  // approval language + reaction lines
  s = s.replace(APPROVAL_RE, '[redacted]');
  s = s.split('\n').filter((l) => !REACTION_LINE_RE.test(l)).join('\n');
  return s;
}

/** Convenience: does this text contain approval/endorsement language? */
export function hasApprovalLanguage(text) {
  const re = new RegExp(APPROVAL_RE.source, 'i');
  return re.test(String(text ?? ''));
}
