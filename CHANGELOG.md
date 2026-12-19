# Changelog

All notable changes to `reviewlab` are documented here. Format: Keep a Changelog; versioning: SemVer.

## [Unreleased]

### Added

- `reviewlab profile show <file> [--json]`: print a built profile's summary (corpus, verbosity, focus order, flags, blind spots, style) without rebuilding it, or the raw JSON for tooling. `profile build` and `profile show` share one summary renderer.
- `reviewlab cap more|less|reset` (`/rl more` / `/rl less`): the stored `capDelta` is now applied by the policy filter to the effective hard cap, clamped to [1, p90]. An explicit `--hard-cap` still wins, and a clamped delta is surfaced as a warning instead of being silently ignored.
- Blind spots in the profile: themes the maintainer touches repeatedly but rarely makes the point of a comment (the grey zone between never-flag and always-flag) are classified at build time and named in every run summary, so the bot deliberately covers them.
- `reviewlab audit`: evaluation harness that replays the pipeline over historical PR diffs (JSON corpus, blinded to the human comments) and reports precision, recall and noise ratio per PR and aggregate, with `--min-precision` / `--min-recall` gates (exit 1 on failure) and `--format json`.

### Fixed

- The unified-diff parser lost file status: `new file mode` / `deleted file mode` / `rename` headers only affected files pushed afterwards, so an added file was reported as `modified`. The current file's status is updated, and a test covers added/deleted/renamed.
- Hunk parsing ignored the header's line counts, so the empty string after the final newline (and any stray marker) became a phantom context line - inflating the per-file line map and review units by one line. Lines are now consumed only while the hunk's old/new counts allow.
- A fractional `capDelta` in the overlay is rejected on read (it must be an integer) instead of producing a half-comment cap.
- `--skip` is documented as repeatable but only the last occurrence survived parsing. Repeated flags (and `--skip=a --skip=b`) now accumulate, and comma-separated values still work.
- `profile build --min-reviews` accepted `abc`/`0`/`1.5`: `Number(...)` produced `NaN`, and `reviews < NaN` is false, so a tiny corpus silently produced a "learned" profile. Invalid values are now usage errors.
- A corrupt or wrong-shaped `.reviewlab/overlay.json` crashed later inside the policy filter (or printed a stack trace). `readOverlay` now validates the fields the pipeline dereferences and reports `invalid overlay <path>: ...` with exit 2.
- `feedback <id> --up extra` silently ignored the extra positional; it is now rejected like every other command.

## [0.1.0] - 2026-12-04

### Added

- Initial public release: AI first-pass code review that sounds like you — abstention-first, citation-enforced, self-hosted.
- 34 tests covering the CLI, core logic, invalid input and cross-platform paths.
- CI matrix (Node 20/22/24), CONTRIBUTING.md, SECURITY.md with a direct security contact.
- Zero runtime dependencies; Node >= 20; Apache-2.0 licensed.
