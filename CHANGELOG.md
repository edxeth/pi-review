# Changelog

Changes since this project branched from [Earendil Works' pi-review](https://github.com/earendil-works/pi-review/tree/f1de050504936046c0f85b21fec0e0a93ef394eb).

## [0.1.0] - 2026-12-27

### New Features

- **Issue investigations**: Check a GitHub issue against the code with `/review issue 42`, and approve each command if you want a live reproduction. See [Reproduce an issue](https://github.com/edxeth/pi-review/blob/v0.1.0/docs/setup.md#reproduce-an-issue).
- **Pull request follow-ups**: Recheck earlier findings and review only what changed with `/review pr 17 --follow-up`. See [Follow-up reviews](https://github.com/edxeth/pi-review/blob/v0.1.0/docs/reference.md#follow-up-reviews).
- **Reviewer profiles**: Save a reviewer's instructions, model and thinking level, and choose one per review. See [Profiles](https://github.com/edxeth/pi-review/blob/v0.1.0/docs/reference.md#profiles).
- **Backlog review and triage**: Rank open issues and preview tracker changes before you approve them with `/skill:review`. See [Triage](https://github.com/edxeth/pi-review/blob/v0.1.0/docs/reference.md#triage).

### Breaking Changes

- pi-review now requires Pi 1.12, Node.js 22.19, and Git 2.31 or later. Repositories with Git filters need Git 2.40. Update these first, then follow the steps to [switch from Earendil's extension](docs/setup.md#switch-from-earendils-extension).
- `/review pr` and `/review commit` now prepare a separate worktree instead of reviewing in the current session. Run the command Pi shows you in another terminal. Reviewing a pull request no longer switches your working branch.
- Pi now reads `REVIEW_GUIDELINES.md` from the committed repository root at the base revision, or the reviewed commit if there is no base. Commit your guidelines there to use them.

### Added

- Investigate GitHub issues with `/review issue 42`. Use `/end-review` to draft a reply or plan a fix without posting anything.
- Request a [live reproduction](docs/setup.md#reproduce-an-issue) with `--reproduce`. Choose a local Docker image and approve each command before it runs.
- Recheck earlier findings and review new changes with `/review pr 17 --follow-up`. Use `--since SHA` for a specific range or `--full` for a fresh review.
- Choose one reviewer [profile](docs/reference.md#profiles) per job. Save a name, description, instructions, model, and thinking level.
- Set global preferences with `/review settings`, saved in `$PI_CODING_AGENT_DIR/pi-review.json`. Override individual fields in a trusted checkout with `/review settings project` ([#1](https://github.com/edxeth/pi-review/pull/1)).
- Use the [CLI](docs/cli.md) to list targets, preview or prepare jobs, check status, and retrieve results. Use `--limit` and `--offset` to page through long lists. Piped output is compact JSON. Pass `--json` for full launch instructions.
- Coordinate reviews with `/skill:review`. Reviewers can work independently while you keep your current tab focused.
- [Triage issues and external pull requests](docs/reference.md#triage) with `/skill:review triage`. Preview labels, replies, briefs, and closures before approving changes. Adapted from [Matt Pocock's triage skill](https://github.com/mattpocock/skills/tree/688f28b1fffc493a91d0d92f4a41ec1a8a853194/skills/engineering/triage).

### Changed

- Use `--instructions` for one-off guidance. The original `--extra` spelling still works. This guidance now steers what to examine without overriding the review rules.

### Fixed

- Review summaries now include changes to feature flags and configuration defaults. When you choose to fix findings in the current session, Pi uses the review that just ended rather than looking for an earlier summary.
- Folder reviews no longer ask for a matching diff.
