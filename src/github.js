/**
 * github.js — GitHub REST access for real mode (opt-in: --github + --token).
 *
 * fetch is ALWAYS injected (deps.fetch); tests never touch the network.
 * v0 endpoints:
 *   GET /repos/{o}/{r}/pulls/{n}                 (merged check / meta)
 *   GET /repos/{o}/{r}/pulls/{n}/reviews         (paginated)
 *   GET /repos/{o}/{r}/pulls/{n}/comments        (paginated review comments)
 *   GET /repos/{o}/{r}/pulls/{n}  Accept: .diff  (run --pr)
 */

const API = 'https://api.github.com';
const MAX_PAGES = 10;

export class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
  }
}

function headers(token, extra) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'reviewlab-v0',
    ...(extra ?? {}),
  };
}

export async function ghGet(url, { fetch, token, extraHeaders }) {
  if (typeof fetch !== 'function') throw new GitHubError('fetch is not injected', 0);
  const res = await fetch(url, { headers: headers(token, extraHeaders), method: 'GET' });
  if (!res || res.ok === false) {
    const status = res?.status ?? 0;
    throw new GitHubError(`GET ${url} failed with status ${status}`, status);
  }
  return res;
}

async function ghJson(url, opts) {
  const res = await ghGet(url, opts);
  return res.json();
}

async function ghPaged(url, opts) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const sep = url.includes('?') ? '&' : '?';
    const items = await ghJson(`${url}${sep}per_page=100&page=${page}`, opts);
    if (!Array.isArray(items)) return all;
    all.push(...items);
    if (items.length < 100) break;
  }
  return all;
}

/** Strip bot accounts (SPEC §3 step 2). */
export function isBotUser(user) {
  if (!user) return false;
  if (user.type === 'Bot') return true;
  return /\[bot\]$/i.test(user.login ?? '');
}

/**
 * Build the review corpus shape consumed by buildProfile().
 */
export async function fetchReviewsCorpus({ fetch, token, owner, repo, pr, now }) {
  const base = `${API}/repos/${owner}/${repo}/pulls/${pr}`;
  const prMeta = await ghJson(base, { fetch, token });
  const reviews = await ghPaged(`${base}/reviews`, { fetch, token });
  const comments = await ghPaged(`${base}/comments`, { fetch, token });

  const byReview = new Map();
  for (const c of comments) {
    if (!byReview.has(c.review_id)) byReview.set(c.review_id, []);
    byReview.get(c.review_id).push({
      id: c.id,
      path: c.path ?? '(unknown)',
      line: c.line ?? c.original_line ?? null,
      body: c.body ?? '',
      user: c.user?.login ?? '',
      userType: isBotUser(c.user) ? 'Bot' : 'Human',
    });
  }

  const merged = prMeta?.merged_at != null;
  const builtReviews = reviews.map((r) => ({
    id: r.id,
    pr: Number(pr),
    user: `@${r.user?.login ?? 'unknown'}`,
    userType: isBotUser(r.user) ? 'Bot' : 'Human',
    merged,
    state: r.state ?? 'commented',
    body: r.body ?? '',
    comments: (byReview.get(r.id) ?? []),
  }));

  return {
    repo: `${owner}/${repo}`,
    reviewer: reviews.find((r) => !isBotUser(r.user))?.user?.login ?? 'maintainer',
    windowDays: 0,
    reviews: builtReviews,
    prMeta: { merged, mergedAt: prMeta?.merged_at ?? null },
    fetchedAt: typeof now === 'function' ? now() : (now ?? new Date()),
  };
}

/** Fetch a PR's unified diff (real mode `run --pr`). */
export async function fetchPrDiff({ fetch, token, owner, repo, pr }) {
  const url = `${API}/repos/${owner}/${repo}/pulls/${pr}`;
  const res = await ghGet(url, {
    fetch,
    token,
    extraHeaders: { Accept: 'application/vnd.github.v3.diff' },
  });
  const text = await res.text();
  if (typeof text !== 'string' || !text.includes('@@')) {
    throw new GitHubError(`unexpected diff response for PR #${pr}`, 0);
  }
  return text;
}
