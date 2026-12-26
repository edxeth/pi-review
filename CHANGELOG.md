# Changelog

Changes since this project branched from [Earendil Works' pi-review](https://github.com/earendil-works/pi-review/tree/f1de050504936046c0f85b21fec0e0a93ef394eb).

## [Unreleased]

### Breaking Changes

- `/review pr` and `/review commit` now prepare a separate worktree instead of reviewing in the current session. Run the command Pi shows you in another terminal. Neither PR checkout flag switches your working branch.
- Pi now reads `REVIEW_GUIDELINES.md` from the committed repository root at the base revision, or the reviewed commit if there is no base. Commit your guidelines there to use them.
- Piped CLI output now defaults to compact JSON. Pass `--json` if your launcher needs the full argument list and working directory.
- The bundled CLI moved to `skills/review/scripts/pi-review.mjs`. Update scripts that use the old path. The `pi-review` command name hasn't changed.

### Added

- Investigate GitHub issues with `/review issue 42`. Use `/end-review` to draft a reply or plan a fix without posting anything.
- Request a [live reproduction](docs/setup.md#reproduce-an-issue) with `--reproduce`. Choose a local Docker image and approve each command before it runs.
- Recheck earlier findings and review new changes with `/review pr 17 --follow-up`. Use `--since SHA` for a specific range or `--full` for a fresh review.
- Choose one reviewer [profile](docs/reference.md#profiles) per job. Save a name, description, instructions, model, and thinking level.
- Set global preferences with `/review settings`. Override individual fields in a trusted checkout with `/review settings project` ([#1](https://github.com/edxeth/pi-review/pull/1)).
- Use the [CLI](docs/cli.md) to list targets, preview or prepare jobs, check status, and retrieve results. Use `--limit` and `--offset` to page through long lists.
- Coordinate reviews with `/skill:review`. Reviewers can work independently while you keep your current tab focused.
- [Triage issues and external pull requests](docs/reference.md#triage) with `/skill:review triage`. Preview labels, replies, briefs, and closures before approving changes. Adapted from [Matt Pocock's triage skill](https://github.com/mattpocock/skills/tree/688f28b1fffc493a91d0d92f4a41ec1a8a853194/skills/engineering/triage).

### Changed

- `/skill:review` now asks for full reports only for the selected backlog items, not the entire queue. Use `/skill:review triage all` for a recommendation on every matching item.
- When you request separate jobs for named targets, the coordinator can prepare them directly instead of previewing the same jobs first. Tracker changes still require your approval of an exact preview.
- Global preferences now live in `$PI_CODING_AGENT_DIR/pi-review.json`. Pi reads the previous settings file until you save the new one. New installations keep private job data under `~/.local/state/pi-review/`.
- Use `--instructions` for one-off guidance. The original `--extra` spelling still works.

### Fixed

- Triage now tells the coordinator to look up labels without calling a write action and to recheck comments even for label-only changes.
- Review summaries now include changes to feature flags and configuration defaults. When you choose to fix findings in the current session, Pi uses the review that just ended rather than looking for an earlier summary.
- Folder reviews no longer ask for a matching diff. Reviewer profiles and one-off instructions now consistently guide what to examine without overriding the review rules.
- Some Node versions hid text between a terminal color code and a later bell character. Reproduction reports now keep that text.
- Starting a completed job again or opening a new Pi session could overwrite its result. Completed reviews now keep their original result.
- Isolated reviews could report on committed files while missing local edits. Pi now refuses local targets in isolated worktrees and directs you to a trusted checkout.
