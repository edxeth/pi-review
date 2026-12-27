# pi-review

Keep the Pi extension, the bundled CLI, and the explicit review skill usable without a terminal manager.

- Keep code shared with the CLI in JavaScript modules such as `src/settings.mjs`. Update the matching declarations in `src/settings.d.mts` when the settings interface changes. Node runs the CLI without a TypeScript loader.
- Use the Git runner in `src/targets/git.mjs` for target operations. It disables hooks and ignores Git variables that could redirect a command to another checkout. Check checkout filters before creating a worktree.
- Resolve project settings in the trusted source checkout. A review target must never choose the model provider that receives its own code. See `test/direct.test.mjs`.
- Give every review Pi's normal startup and tools (owner's decision, 2026-12-27). Do not add tool restrictions, isolation flags or tools for the model. Sandboxing is the user's responsibility.
- Let a saved review conversation always reopen. A terminal title or exit code does not prove that Pi accepted a review. Exercise lifecycle changes through `test/managed.test.mjs`.
- Use temporary agent directories and a clean environment for process tests. Do not start a login shell to find a test double. Shell startup can put the real Pi executable ahead of the double on `PATH`.

## Checks

Install with `bun install`. Run `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run fallow` and `bun run test` before handoff. Pi runs this code with Node, so run `bun run test:node` too when you change `src/` or the CLI. CI runs it on Node 22.19 and 24. Fix a new fallow finding in the code. Do not save it into `fallow-baselines/`, which holds only the findings that existed when fallow was added. Install `gh` to run the tracker tests. They use a local socket, not GitHub.

For package changes, run `bun pm pack --dry-run` and check that the CLI and skill are present. Test discovery in a clean Pi installation. A duplicate extension can turn a slash command into an ordinary model prompt.
