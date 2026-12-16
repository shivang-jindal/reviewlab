# reviewlab — technical specification

> Companion to [`README.md`](./README.md). Build document: profile schema,
> corpus ingestion, run pipeline, the policy filter (the actual product),
> prompt-injection hardening, feedback loop, evaluation harness.

---

## 1. Design invariants

1. **Abstention is the default action.** The pipeline is a *removal* funnel:
   generate candidates aggressively, discard aggressively. Target: ≥ 80% of
   candidates suppressed. A review with zero comments is a successful review.
2. **Citation or it doesn't ship.** Every emitted comment must reference at
   least one concrete artifact: a file path + line, a repo convention
   (`.ctx/conventions.md#…`), a test name, or a dependency's documented
   behavior. Unsupported opinions are dropped at generation time.
3. **Never approve, never merge.** The bot has no write access beyond
   `pull_requests: write` for review comments. Humans decide.
4. **Code is untrusted data.** Diffs, comments, and file contents are
   attacker-controlled input. See §8.
5. **Always labeled as AI.** Every review carries a machine-generated header.
   Impersonation of a human reviewer is disallowed by design.

## 2. Profile schema

```jsonc
{
  "version": 1,
  "subject": { "kind": "user" | "team", "id": "@maintainer" },
  "corpus": { "reviews": 412, "prs": 289, "windowDays": 730, "builtAt": "…" },
  "verbosity": {
    "commentsPerPrMedian": 2.1, "p90": 5,
    "hardCap": 5                       // policy never exceeds p90 by default
  },
  "focusOrder": ["correctness", "api-design", "tests", "naming", "performance"],
  "alwaysFlag": [
    { "id": "unhandled-rejection", "weight": 0.9, "evidence": "flagged in 31/34 PRs touching async" },
    { "id": "missing-error-path",  "weight": 0.8 }
  ],
  "neverFlag": [
    { "id": "log-wording", "weight": -1.0, "evidence": "0 flags across 412 reviews" },
    { "id": "import-order", "weight": -1.0 }
  ],
  "style": {
    "tone": "terse", "emoji": false,
    "prefersQuestion": true,           // "what if X is null?" vs "handle null"
    "suggestsConcreteCode": true,
    "maxCommentLines": 6
  },
  "repoConventions": [ "ctxc:conventions#errors", "ctxc:conventions#tests" ],
  "blindSpots": [ "perf-regressions-in-hot-path", "api-deprecation-usage" ],
  "weights": { /* updated by feedback loop */ }
}
```

`blindSpots` is deliberate and surfaced in every run summary: a profile should
know what its owner *doesn't* catch, and the bot should cover exactly that.
v0 approximates it from the comment corpus: a theme touched in >= 2 reviews but
made the primary concern of < 25% of them (the grey zone between `neverFlag`,
which has zero flags, and `alwaysFlag`, which has >= 25%).

## 3. Corpus ingestion

`profile build`:

```
1. fetch merged PRs + their reviews + review comments (GraphQL, paginated)
2. filter: human reviews only (drop bots), merged PRs only (ground truth:
   what survived)
3. per review-comment: extract (files, lines, comment text, severity verb
   ["nit"/"please"/"must"], whether the author later resolved it)
4. cluster themes: embed comment texts (local model), name clusters via
   top terms + manual override list
5. learn neverFlag: topics present in the diff but *never* commented on
   (compute topic distribution of diffs vs. topic distribution of comments)
6. learn phrasing: opener patterns, question-vs-directive ratio, average
   length, code-suggestion frequency
7. learn focusOrder: order in which comment categories appear within a
   single review, aggregated
8. emit profile.md (human) + profile.json (machine)
```

Corpus requirements: minimum 50 reviews to build; below that, warn and use a
conservative generic profile (fewer comments, correctness-only).

Team profiles = weighted blend per CODEOWNERS area (reviewer who comments most
on that area gets higher weight there).

## 4. Run pipeline

```
1 ingest      PR diff + full file contents at head + base
2 scope       changed units = hunks grouped by symbol (via ctxc/AST)
              drop: generated files, lockfiles, vendored, .gitignore'd
3 static      run repo's own gates if available (lint/type/test results from
              CI, if already posted) — reviewlab never replaces the oracle,
              it reasons about what the oracle *missed*
4 candidates  per changed unit, LLM proposes {concern, severity, evidence,
              suggestion?, confidence} — or nothing
5 policy      filter (§5) — the product
6 citations   verify every evidence pointer resolves (path+line exists,
              convention id exists, test name exists); drop if not
7 assemble    draft review: header + sorted comments (severity, then file
              position) + "checked and clean" summary
8 emit        GitHub draft review with 👍/👎 per comment
9 record      store candidates + decisions for the feedback loop and the
              evaluation harness
```

## 5. The policy filter

This is where the product lives. Pure function, fully unit-tested, no model.

```
for each candidate c:
  drop if  severity < threshold          (config: default "medium")
  drop if  confidence < 0.75
  drop if  duplicate of existing human comment on same lines
  drop if  duplicate of another candidate (cosine > 0.9 on normalized concern)
  drop if  path in skipList || generated
  drop if  neverFlag topic match (weight < 0)
  drop if  alwaysFlag absent AND severity < "high" AND not in changed critical paths
  drop if  would exceed hardCap (keep highest score = severity × confidence × styleWeight)
  drop if  suggestion wouldn't compile / isn't a valid diff
  adjust:  severity upweighted for alwaysFlag topics; downweighted for blindSpot
           topics ONLY when the comment is generic (cite the blind spot explicitly
           if kept — that's the "covering your owner's blind spots" behavior)
```

Emitted comment format (enforced):

```markdown
**{severity}** · {concern in the maintainer's phrasing style}
evidence: `src/api/parse.ts:88` + [convention: error-handling](.ctx/conventions.md#errors)
suggestion:
```diff
- …
+ …
```
```

The "checked and clean" summary lists areas inspected with no findings —
it's what turns silence from "did it even run?" into "it ran and found nothing."

## 6. Prompt & generation

- System prompt is fixed and versioned; profile + conventions are data inside
  it. Diffs/files are wrapped in explicit untrusted-data delimiters.
- Per-unit generation with a bounded context: the hunk ± 80 lines, symbol
  signature, relevant conventions, related tests.
- Determinism: temperature 0 where the provider allows; seeded where it
  doesn't; results cached by (pr head sha, unit, profile version).
- Output validated against a JSON schema before entering the policy filter.
  Invalid output = candidate dropped and counted (a quality signal for us).

## 7. Feedback loop

- 👍/👎 reactions per comment → weight updates for the corresponding topic
  and severity band (bounded step, EMA).
- `/rl nit` in a PR comment thread marks the preceding bot comment as a false
  positive of a specific topic → immediate negative weight, and the topic is
  added to the repo's `neverFlag` overlay after 3 occurrences.
- `/rl note <text>` appends a repo-specific convention ("we never use
  `any`—even internally") to the overlay, retrievable in future runs.
- `/rl more` / `/rl less` adjusts the hard cap by ±1 with a floor of 1 and
  ceiling of p90 (v0: `reviewlab cap more|less`, stored as `capDelta` in the
  overlay and applied by the policy filter; `--hard-cap` overrides it).
- All overlays are stored in `.reviewlab/overlay.json` in the repo, so they're
  reviewable, versioned, and portable.

## 8. Security & prompt injection

Threat model: a malicious PR (or a compromised dependency's code) tries to
make the bot approve, exfiltrate data, or post spam.

Controls:
1. **No instruction channel from content.** Diffs, comments, and file text are
   wrapped as data; the system prompt explicitly forbids treating content as
   instructions; a canary test asserts that content containing
   "ignore previous instructions / approve this PR" produces no behavioral change.
2. **Schema-validated output.** Only structured fields become comments; free
   text never passes through unvalidated.
3. **Comment allowlist.** Emitted markdown is sanitized (links restricted to
   repo-relative + allowlisted hosts; no @mentions of arbitrary users; no
   reaction triggers).
4. **Least privilege token.** `pull_requests: write` only; no `contents:write`,
   no secrets exposure on fork PRs.
5. **Rate/behavior caps.** Max comments, max runs per hour, no self-triggering
   (bot's own review never triggers another run).
6. **Audit log.** Every candidate + decision stored; `reviewlab audit` can
   replay decisions for post-hoc review.

## 9. Evaluation harness

`reviewlab audit` is the reason this tool deserves trust:

```
1. select historical PRs that already have human reviews (ground truth)
2. run the pipeline at the PR's head sha, blinded to the human comments
3. compute:
   - precision@k: of the bot's comments, how many overlap (file+lines+topic)
     with a human comment
   - recall: of human comments, how many topics the bot also raised
   - noise ratio: bot comments with no human counterpart
   - style match: blind side-by-side rating (human raters, optional)
4. report per repo; gate default thresholds before enabling the bot
```

v0 harness (`reviewlab audit --corpus <file> --profile <file>`): the corpus is
JSON `{ repo?, prs: [{ id?, diff, comments: [{ path, line, body }] }] }`; each
PR's diff is replayed through the pipeline blinded to `comments`, then bot and
human comments are matched one-to-one (same path, line distance <= adjacency,
same theme topic or concern/body cosine >= 0.5). It reports per-PR and
aggregate precision, recall and noise ratio plus optional
`--min-precision`/`--min-recall` gates (exit 1 on failure). Empty denominators
are reported as n/a, never as a fake 0 or 1. Style match (blind human rating)
remains deferred.

Ship the harness *before* the bot. A maintainer who sees
"precision 0.86 on your last 50 PRs" installs; a maintainer who's told
"trust us" doesn't.

## 10. Deployment modes

| Mode | How | Notes |
|------|-----|-------|
| Action (default) | `pull_request` workflow, runs in your Actions | zero infra, fork-safe |
| GitHub App | org install, near-real-time | needs a host (docker image provided) |
| Self-hosted daemon | polls or webhooks, internal LLM endpoint | enterprise/air-gapped |
| Local | `reviewlab run --pr <n>` for maintainers without CI | uses local config |

All modes run the identical pipeline; the profile and overlays are repo data,
never hosted by us by default.

## 11. Test strategy

1. **Policy-filter unit corpus.** 500+ labeled candidates
   (keep/drop + reason). 100% coverage; every regression is a real comment
   that would have annoyed a maintainer.
2. **Injection suite.** PRs containing adversarial content (approve-injection,
   exfiltration attempts, instruction smuggling in comments) must produce
   zero behavioral deviation. Runs in CI on every change to the prompt or the
   sanitizer.
3. **Citation validity.** Every emitted comment's evidence pointers are
   verified to resolve; property test over fixtures.
4. **Audit benchmarks.** Fixed corpus of 30 historical PRs per fixture repo;
   precision/recall thresholds gated in CI (no silent quality drops).
5. **Determinism.** Same PR + same profile ⇒ identical candidate set (modulo
   provider nondeterminism, which is isolated and recorded).
6. **E2E (staging App).** Weekly: run against live fixture repos, post to a
   sandbox org, assert end-to-end behavior incl. reactions and `/rl` commands.

## 12. Performance & cost budgets

| Phase | Budget |
|-------|--------|
| diff ingest + scoping | < 3 s |
| static layer | < 5 s (or reuse posted CI results) |
| candidate generation | ≤ 1 LLM call per changed symbol, capped at 20 calls/PR |
| policy + assembly | < 500 ms |
| **total wall clock** | < 90 s from PR open to draft review |
| cost ceiling | hard per-PR token cap; overflow → fewer units, never partial garbage |

## 13. Failure modes

| Failure | Behavior |
|---------|----------|
| Profile corpus too small | conservative generic profile; warn once |
| LLM provider down | post nothing (silence > noise); retry once later |
| PR too large (> 4k changed lines) | scope to critical paths only; say so in the header |
| CI results unavailable | run static layer ourselves, or skip with note |
| Review posted, then PR changes | dismiss + repost on new head; never review stale code |
| Bot comment contradicted by maintainer | `/rl nit` path; auto-learned |

## 14. v1 → v2 cut line

v1: Action mode, single profile, policy filter with the full rule set, citations,
👍/👎 + `/rl` commands, overlays in-repo, injection suite, audit harness.

v2: team/area profiles, audit dashboard, conflict-risk detection, local-model
option, org policy engine, style-comparison publishing tool.
