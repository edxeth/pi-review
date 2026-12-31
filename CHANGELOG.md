# Changelog

Changes since this project branched from [Earendil Works' pi-review](https://github.com/earendil-works/pi-review/tree/f1de050504936046c0f85b21fec0e0a93ef394eb).

## [0.3.0] - 2026-12-31

### New Features

- **Reviews without selected extensions**: Leave out Pi extensions that reviews don't need, for all reviews or per profile. See [Exclude extensions](https://github.com/edxeth/pi-review/blob/v0.3.0/docs/reference.md#exclude-extensions).
- **A model for each fix**: Choose the model and thinking level when you ask for a fix, in Pi or with `pi-review fix`. See [Request a scoped fix](https://github.com/edxeth/pi-review/blob/v0.3.0/docs/cli.md#request-a-scoped-fix).
- **Reviewers fix their own findings**: With `/skill:review`, the reviewer makes the fixes you approve, and a new reviewer checks the blocking and risky ones. See [After a review is completed](https://github.com/edxeth/pi-review/blob/v0.3.0/docs/cli.md#after-a-review-is-completed).
- **Named review sessions**: Pi names dedicated sessions after their target, such as **Reviewing PR #423**. See [End a review](https://github.com/edxeth/pi-review/blob/v0.3.0/docs/reference.md#end-a-review).

### Breaking Changes

- **For scripts that read `launch.cwd`:** it is now the private folder of the job, not the code under review. Read `checkout` for that, which `resume` and `reopen` now report too. Scripts that pass `launch.executable`, `launch.argv` and `launch.cwd` on unchanged keep working. `launch.executable` is now an absolute path. `launch.argv` names a session with `--session`, so `--continue` has no effect there, and each `--retry` returns a new one. See [Start Pi from your own script](docs/cli.md#start-pi-from-your-own-script).

### Added

- Exclude Pi extensions from reviews under **Extensions** in `/review settings`, for all reviews or per profile. `/review` then opens a second Pi in the same terminal, with limits such as `--no-approve` and `--tools` that you started Pi with, and brings the findings back to your chat. Without exclusions, nothing changes. See [Exclude extensions](docs/reference.md#exclude-extensions).
- Choose the model for one fix with [`pi-review fix JOB_FILE --scope TEXT --model PROVIDER/MODEL --thinking LEVEL`](docs/cli.md#request-a-scoped-fix). Without them, the fix still uses those of the review. A model that Pi can't use refuses the fix. A reviewer that is still open in an earlier version must be ended and reopened first.
- `pi-review settings` lists the models that you scoped in Pi as `scopedModels`.
- Pi names dedicated review sessions after their target, such as **Reviewing PR #423**. Starting a fix with `/end-review` or `pi-review fix` changes the name to **Fixing findings for PR #423**. Reviews in existing chats leave their names alone. If you rename a session or clear its name, pi-review respects that choice. See [End a review](docs/reference.md#end-a-review).

### Changed

- `/skill:review` now lets the reviewer fix its own findings, also risky ones, instead of starting a separate agent. A new reviewer checks fixes of blocking findings and risky fixes, and looks only at the fix and the earlier findings. When several fixes work, the coordinator chooses the smallest one and tells you. It leaves you decisions about what the product should do and changes that are hard to undo. After two failed fixes, it stops and asks you. See [After a review is completed](docs/cli.md#after-a-review-is-completed).
- **Back to my chat and fix the findings** and **Fix the findings** in the current session ask for a model, starting on the one of the review. Before, they silently used the model of your chat.
- Reviews now define what blocks a change. P3 findings never do. A finding names every place where the same fault occurs.
- `/end-review` and `pi-review fix` follow the same rules for a fix: check the finding first, add a test that fails without the fix where that makes sense, and finish all checks before answering. `/end-review` lists P3 findings instead of fixing quick ones.
- The line above the editor now says what is open, such as **Reviewing PR #462** or **Investigating issue #42**. Reviews of a branch, local changes or a folder name their target there instead of **Code review**. After an investigation, the line says **Issue worktree**. The line no longer repeats the repository name, which Pi shows below the editor.
- A review of the current branch now shows the name of the branch instead of `HEAD`.

### Fixed

- Reviews that the CLI starts, resumes or reopens no longer run code of the reviewed commit before Pi asks whether to trust it. The same goes for the commands that pi-review shows and for `--launch`, also in Herdr. Before, Pi started in the worktree. If it ran under Bun, a `bunfig.toml` there could run any code and an `.env` could redirect requests to a model. With a relative entry such as `./node_modules/.bin` in `PATH`, the commit could also supply its own `pi`. Now Pi starts in a private folder and works in the worktree from there, and `pi` comes from absolute `PATH` entries only. Don't run launch commands from earlier versions again. Use `pi-review reopen JOB_FILE`.
- A review in progress can't be opened a second time with its launch command. `pi-review clean` also refuses while a reopened review waits for your answer about trust.
- A review or a fix in which the agent waits for a background helper no longer ends as `failed` at that moment. It stays `active` until the agent gives its final answer.
- The review line above the editor now has the same left padding as Pi's other text panels, and one space on each side of its dots.

## [0.2.1] - 2026-12-28

### Changed

- `/end-review` asks which model and thinking level should continue when you stay in the review's worktree. Before, it silently switched to Pi's default. If Pi refuses the model, you stay in the review and can choose another.
- The choices of `/end-review` now say where you go and whether the findings come along, such as **Back to my chat with the findings** instead of **Return and summarize**. See [End a review](docs/reference.md#end-a-review).
- A review without an earlier conversation, such as one from the CLI, no longer offers to return without the findings. That led to an empty conversation. The choices there are **Fix the findings** and **Tell Pi what to fix**.
- `/review settings` and `/end-review` use Pi's own model and thinking pickers. They start with your scoped models, and Tab shows all. In a review's worktree that you trust, only `--models` and your own Pi settings decide which models come first, not those of the reviewed change. To unset a value in the settings, use **Clear model** or **Clear thinking**.
- Pi no longer warns about routine events: a base branch that moved, unpushed commits, an ignored path that you named, or files that changed because you fixed the findings. `pi-review result` still reports `stale` when the base branch moved.
- If a pull request, issue or branch changed during its review, the warning now says so in plain words instead of `Review freshness: stale`.
- The command that reopens a review now appears in the start message instead of in a separate warning.

## [0.2.0] - 2026-12-28

### New Features

- **Reviews in the same terminal**: Start a pull request, commit or issue review with `/review`, then return to your earlier conversation with `/end-review`. See [Start a review](https://github.com/edxeth/pi-review/blob/v0.2.0/README.md#start-a-review).
- **Scoped fixes**: Ask the reviewer to fix only what you choose with `pi-review fix`, and read the outcome separately from the report. See [Request a scoped fix](https://github.com/edxeth/pi-review/blob/v0.2.0/docs/cli.md#request-a-scoped-fix).
- **Finished reviews**: Close, reopen or clean up a review with `pi-review end`, `reopen` and `clean`. See [After a review is completed](https://github.com/edxeth/pi-review/blob/v0.2.0/docs/cli.md#after-a-review-is-completed).
- **Review updates**: Hear when any review needs attention with `pi-review wait`, or get notified in Pi. See [Wait for any review](https://github.com/edxeth/pi-review/blob/v0.2.0/docs/cli.md#wait-for-any-review).

### Breaking Changes

- pi-review now requires Bun 1.5.0 or later on your `PATH`. Run the bundled CLI directly, without a `node` or `bun` prefix. Pi itself still controls how it loads extensions ([#28](https://github.com/edxeth/pi-review/pull/28)).
- Reviews of pull requests, commits, branches and issues now use Pi's normal tools and startup in their own worktree. The read-only `review_source` tool is gone. A review can run commands with your permissions, also on code from a fork, and it loads the project's `AGENTS.md`. See [Review a project you trust](docs/setup.md#review-a-project-you-trust).
- `--reproduce` is gone from `/review` and the CLI, together with its Docker runs and their approval screen. `/end-review` no longer offers to prepare a reproduction session. An issue review now reproduces the problem however the agent judges best, with your permissions and without asking you. Run Pi in a container or virtual machine if you want a sandbox. A review that you prepared with `--reproduce` still opens, as a normal issue review.
- Reviewers are no longer told not to edit files, so they can write a test or change code to check a problem. A review of uncommitted changes or a folder works directly in your checkout. Reviewers are still told not to commit, push or write to the tracker until you ask.
- pi-review no longer adds tools for the model. `review_reproduce` and `review_queue` are gone. `/skill:review` shows the first ranking of a backlog as a message.
- `--dry-run` no longer reports `isolated`.

### Added

- Request a [scoped local fix](docs/cli.md#request-a-scoped-fix) with `pi-review fix JOB_FILE --scope TEXT`. If the reviewer is closed, reopen it first. `pi-review fix JOB_FILE --result` shows the fix outcome. `pi-review result JOB_FILE` still shows the original report ([#14](https://github.com/edxeth/pi-review/issues/14)).
- `pi-review end` closes a completed, idle CLI reviewer and `pi-review reopen` opens the saved conversation without repeating the review ([#8](https://github.com/edxeth/pi-review/issues/8)). `pi-review clean` checks for local changes and unpublished commits before removing the worktree, but deletes ignored files. [Close terminals and stop services first](docs/setup.md#remove-a-finished-worktree) ([#16](https://github.com/edxeth/pi-review/issues/16)).
- Use `pi-review wait` to hear about the next review that needs attention. Coordinators in Pi can opt into notifications without copying a second report into the conversation ([#20](https://github.com/edxeth/pi-review/issues/20)).

### Changed

- Pi now shows [review and fix updates](docs/cli.md#optional-notifications) by target and status. Expand an update to see its IDs. Returned reports, progress indicators and review pickers use the terminal theme.
- `/review` now starts a pull request, commit or issue review in the same terminal. Before, it only showed a command to run in another terminal. Return to your earlier conversation with `/end-review`. Pi still shows the command instead if you started it with `--approve` or if your conversation isn't saved.
- `/review` shows what it is doing while it reads a pull request, issue or commit, and Esc cancels it. It also starts sooner, because Pi no longer repeats checks it has just made.
- `/end-review` hands over the reviewer's report as written, without waiting for the model. Pi writes a new summary only if you continued the conversation after the report. It shows progress, and Esc cancels it.
- After a pull request, commit or issue review, `/end-review` reopens the conversation in which you ran `/review`. Fixes are made in the review's own conversation, in its worktree.
- New worktrees have short paths: `<root>/<repository>/pr-17`. The default root is `~/.local/state/pi-review/worktrees`. Their branches are named `review-pr-17` instead of `pi-review-pr-17-<hash>`.
- `/skill:review` now explains what a review job does, what the CLI returns and how to follow a job to its result. Pi no longer has to read the CLI help first ([#6](https://github.com/edxeth/pi-review/issues/6)).
- In Herdr, `/skill:review` opens each reviewer in a background tab in the coordinator's space without moving focus. The reviewer keeps running if the coordinator exits. The CLI's `resume JOB_FILE --launch` and `reopen JOB_FILE --launch` also use this path and guard against duplicate launches ([#30](https://github.com/edxeth/pi-review/pull/30)).
- You can [take over one reviewer](docs/cli.md#who-controls-the-reviewer) and leave others with `/skill:review`. The skill closes reviewers it launched and still manages after collecting their reports or finishing an immediate, approved fix. It leaves shared sessions open while others need them and removes worktrees only on request ([#22](https://github.com/edxeth/pi-review/issues/22)).
- Managing reviews doesn't authorize changes. If you request fixes, `/skill:review` uses the reviewer for small, clear fixes and a fresh implementer for large, uncertain or high-risk work. High-risk fixes need independent review before merging. Permission to fix doesn't include publishing or merging.
- A saved review conversation always reopens, also after you change or commit files. `/new` in a review terminal starts an ordinary session instead of closing Pi.

### Fixed

- `pi-review resume` on a completed review now names `result` and `reopen` instead of suggesting only a separate review.
- **Return and summarize** puts `Act on the review findings` in the empty editor again, as the original extension does.
- Cancelling `/review` or `/end-review` says so.
- `/end-review` now lets you fix findings even after files change. For PRs and commits, choose **Fix the findings here** if you started from a saved conversation, or **Return and fix findings** in a CLI review.
- For issues, `/end-review` now offers **Implement the proposal here** or **Return and implement proposal**, depending on how you started. Both work in the review's worktree ([#5](https://github.com/edxeth/pi-review/pull/5)).
- You can review uncommitted changes and folders inside a review worktree.
- You can retry a review that left files in its worktree. The retry gets a new worktree and keeps the old one.
- Pi no longer lets a reviewed change choose the review model. If a same-terminal review fails to start, Pi stays on a trusted model or closes ([#9](https://github.com/edxeth/pi-review/issues/9)). Wait for the session switch to finish before sending a message. If pi-review doesn't load in the new session, a message sent during the switch can still reach the project's model.
- Reviews that you prepare at the same time in one repository no longer fail because Git reads a worktree that is only partly created. pi-review now creates worktrees and fetches in a repository one at a time, also across terminals. If the URL of the remote changes while a review waits, the review stops instead of fetching from the other repository. This does not cover Git commands that you run yourself, or a Git command that goes on after its pi-review process was killed. On Linux it needs the `flock` program from util-linux ([#23](https://github.com/edxeth/pi-review/issues/23)).
- If a pull request has several merge bases, the error now shows a command that previews a branch comparison. Before, it asked for a base commit that the `pr` command doesn't accept ([#19](https://github.com/edxeth/pi-review/pull/19) by [@jianguo1115](https://github.com/jianguo1115)).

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
- Request a [live reproduction](https://github.com/edxeth/pi-review/blob/v0.1.0/docs/setup.md#reproduce-an-issue) with `--reproduce`. Choose a local Docker image and approve each command before it runs.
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
