# pi-review

Keep the Pi extension, the bundled CLI, and the explicit review skill usable without a terminal manager.

- Keep code shared with the CLI in JavaScript modules such as `src/settings.mjs`. Update the matching declarations in `src/settings.d.mts` when the settings interface changes.
- Use the Git runner in `src/targets/git.mjs` for target operations. It disables hooks and ignores Git variables that could redirect a command to another checkout. Check checkout filters before creating a worktree.
- Resolve project settings in the trusted source checkout. A review target must never choose the model provider that receives its own code. See `test/direct.test.mjs`.
- Give every review Pi's normal startup and tools (owner's decision, 2026-12-27), except for the extensions that the user excluded in the review settings (owner's decision, 2026-12-31). Do not add other tool restrictions, isolation flags or tools for the model. Sandboxing is the user's responsibility.
- Pass only the user's own extensions to a review with `--extension`, never one of a project: that option skips Pi's project trust. See `test/extensions.test.mjs`.
- Let a saved review conversation always reopen. A terminal title or exit code does not prove that Pi accepted a review. Exercise lifecycle changes through `test/managed.test.mjs`.
- Treat `agent_settled` after a `toolUse` reply as a pause, not as the end of a review or fix (`isPause` in `src/extension/report.ts`). The reviewer can be waiting for a background helper.
- When a request to an open reviewer gets a new field, record support for it in `recordSession` (`src/jobs/sessions.mjs`), and refuse the request for a session without that record. An open reviewer keeps running the version that it started with and ignores the field.
- Keep the fix rules in `skills/review/SKILL.md` under "After the report" (owner's decision, 2026-12-30): the reviewer fixes its own findings, a new reviewer checks the fix, the coordinator stops after two failed fixes, and only the user names another model.
- Set `HOME` to a temporary directory before you run `skills/review/scripts/review.mjs` by hand. It writes jobs and worktrees below `~/.local/state/pi-review` (`src/jobs/state.mjs`), also with another `PI_CODING_AGENT_DIR`.
- Use temporary agent directories and a clean environment for process tests. Do not start a login shell to find a test double. Shell startup can put the real Pi executable ahead of the double on `PATH`.

## Checks

Install with `bun install`. Run `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run fallow` and `bun run test` before handoff. Fix a new fallow finding in the code. Do not save it into `fallow-baselines/`, which holds only the findings that existed when fallow was added. Install `gh` to run the tracker tests. They use a local socket, not GitHub.

Run single test files with `bun run test test/fix.test.mjs`. Plain `bun test` puts several files in one process, and `test/direct.test.mjs` then fails with `EACCES` on `gh.sock`.

For package changes, run `bun pm pack --dry-run` and check that the CLI and skill are present. Test discovery in a clean Pi installation. A duplicate extension can turn a slash command into an ordinary model prompt.
