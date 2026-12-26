# pi-review

Review a change, investigate a GitHub issue, or prepare several independent reviews in [Pi](https://github.com/earendil-works/pi). You can inspect a pull request while leaving your current branch, index and local edits in place.

This is an independently maintained derivative of [Earendil Works' pi-review](https://github.com/earendil-works/pi-review/tree/f1de050504936046c0f85b21fec0e0a93ef394eb), not an official release from Earendil. See [Credits](#credits).

## Install

Use Pi 1.12 or later, Node.js 22.19 or later, and Git on Linux or macOS. GitHub operations also need the [GitHub CLI](https://cli.github.com/) signed in for the repository. Use Git 2.40+ and gh 2.48+ for the full feature set. Local reviews don't need a GitHub account or a terminal manager.

```sh
pi install git:github.com/edxeth/pi-review
```

Open a new Pi session in your repository. Use `/review` to open the selector or start with one of these:

```text
/review uncommitted
/review branch origin/main
/review commit abc123
/review folder "my folder" src
/review issue 42
/review pr 17 --no-checkout
/review pr https://github.com/owner/project/pull/17
/review uncommitted --extra "Check whether retries can lose a saved draft"
```

**Switching from the original extension:** load only one copy. Back up your Pi settings and any edits in the original installation. Remove only the original package registration from Pi's settings before enabling this package. Removing a package with Pi can delete its managed clone. Keep the clone if it contains work you need. Restart Pi. If you see numbered variants of `/review`, check for another installation or project command. To roll back, disable the new registration and restore the old one.

## Pick the right review

- **Uncommitted** looks at staged, unstaged and untracked changes in the current checkout. A separate clean checkout would miss them.
- **Branch** in Pi takes the base. `/review branch origin/main` reviews the current HEAD against its merge base with the local `origin/main` ref. Fetch first if you need newer remote-tracking refs. For the CLI, specify both the source and the base.
- **Commit** compares a single commit against its first parent, or the empty tree for a root commit.
- **Folder** reviews a snapshot, not just changed lines. Quote paths containing spaces.
- **PR** pins the actual head and base, then compares the merge base with the head. This reviews the submitted changes, not a speculative resolution of merge conflicts. Supply `--repo OWNER/REPO` if there's more than one possible repository.
- **Issue** reads the report, comments and linked context. It asks for independent evidence, reproduction limits, a diagnosis or unmet need, and a proposed next step. It does not mark, assign or close the issue. A report that could not be reproduced is not necessarily invalid.

Put trusted project guidance in a committed `REVIEW_GUIDELINES.md` at the repository root. Reviews read it from the pinned base (the current commit for a local snapshot), not an uncommitted file or proposed PR edit. The PR flags `--checkout` and `--no-checkout` both preserve your working branch: checkout happens in an isolated worktree, never over the caller.

PRs, issues and individual commits always use an isolated job. For local changes or a folder, use a trusted development checkout. Running these two modes in an isolated worktree would hide your edits from the pinned reader, so the launcher refuses them. To review a change you made in an isolated worktree, commit it on its own branch and review that commit.

For isolated reviews, Pi prepares a worktree and displays a launch command. Use it in another terminal. No branch switch in your existing checkout is needed. A prepared job is not a running review. The job starts Pi in a neutral directory and gives it read-only access to the pinned Git content through `review_source`. This is static review, not a test run.

For a direct review in an existing conversation, choose **Empty branch** for separate review context or **Current session** to include the conversation. Use `/end-review` to return. You can summarize a review branch or, when the destination still matches, request local fixes. If the branch or files changed, check the findings against the new state first. Isolated review sessions do not automatically hand changes to a different checkout.

## Model and thinking settings

Use `/review settings` to select defaults, per-target choices and named profiles. Use a provider-qualified model ID available in your Pi installation. A profile is a set of choices for **one** review, not an instruction to start extra agents.

```text
/review branch main --profile thorough
/review uncommitted --thinking high
```

Each field resolves separately: command override, selected profile, target, global review defaults, then the calling Pi session or the standalone Pi defaults. If a model cannot use an explicitly requested thinking level, the review stops. When a lower-priority thinking setting is inherited, Pi can adjust it to a supported level. Direct reviews restore the original model and thinking when you return.

Model and thinking changes affect the review session, not Pi's global defaults. To reopen an isolated review, append `--session /path/to/saved-session.jsonl` to the full launch command, or append `--continue` for the latest session in its private directory. The launch command alone starts a new review, not a resume. A completed job cannot run again. Choose a second opinion for a new assessment. A bare Pi resume can omit required isolation flags.

The settings file is `pi-review/settings.json` inside Pi's agent directory. Example:

```json
{
  "version": 1,
  "defaults": { "thinking": "medium" },
  "targets": { "issue": { "thinking": "high" } },
  "profiles": { "thorough": { "thinking": "high" } }
}
```

## Plan or coordinate

The bundled skill is explicit only. It is not automatically selected just because you mention a review.

```text
/skill:review What should I work on next? Don't launch anything.
/skill:review Review the backlog and tell me what to tackle first.
/skill:review Start reviews of PRs 12 and 14; I'll take over.
```

Backlog review ranks open issues, considers linked PRs and investigates the top three by default. Advice requests are metadata-only. The skill uses available tools and works sequentially when there is no authorized parallel host. Its ranking and conclusions are model judgments. Check coverage and evidence before acting. Tracker triage and delivery are separate workflows.

## CLI

Pi package installation alone does not put a binary on PATH. With a checkout of this repository, run `node /path/to/pi-review/skills/review/pi-review.mjs --help`. To install the CLI on PATH separately:

```sh
git clone https://github.com/edxeth/pi-review.git
cd pi-review
npm install -g .
```

```sh
pi-review list issue --json
pi-review list pr --drafts --json
pi-review branch feature --base origin/main --dry-run --json
pi-review pr 12 14 --prepare --json
pi-review commit HEAD --prepare
pi-review issue 42
pi-review status /path/to/job.json --json
pi-review result /path/to/job.json --json
pi-review resume /path/to/job.json
```

`--dry-run` reads metadata without preparing a new worktree. `--prepare` returns the launch details without starting Pi. Use `--all` deliberately for open issues or PRs (draft PRs require `--drafts`). Use `--worktree-root PATH` to choose where new checkouts live. Keep the worktree until you are finished with follow-up work. An interactive terminal runs jobs sequentially. A host can use the JSON launch descriptions to create a terminal per job. Pass the executable, cwd and arguments directly, never via shell evaluation.

JSON responses use schema 1. A batch contains an `items` array with per-target outcomes. Exit status 0 means the requested stage succeeded, 1 indicates a failure or partial failure, and 2 means invalid invocation. A launch is not confirmed until the extension acknowledges it. Reuse an existing review rather than starting it twice. Request `--second-opinion` deliberately for a separate job. Inspect an interrupted job before using `--retry`.

## Workspace cleanup

If a checkout needs an external Git filter (for example Git LFS), or does not come out clean, preparation can stop rather than run project code or discard changes. Inspect the reported checkout and its status before retrying.

Use `git worktree list` to identify a finished job's checkout. Close its session and preserve any edits and commits first. From another checkout use `git worktree remove /path/to/checkout` without force. Delete the corresponding local branch with `git branch -d pi-review-…` only if you no longer need it. Private revision pins are listed by `git for-each-ref refs/pi-review/JOB_ID/`. After retiring that job, an individual pin can be removed with `git update-ref -d REF_NAME EXPECTED_OID`. Removing a worktree can prevent reopening that review. The private job directory retains its results and session files.

## Trust and privacy

Worktrees isolate files, **not processes**. Use trusted Git and Pi installations, trusted global extensions and a repository whose local Git configuration you trust. Project settings, hooks and instructions from a proposed change must not decide how that change is judged. Do not start a normal unrestricted Pi session inside an untrusted worktree. Use the job launch command and its isolation flags, including when reopening a session.

The `result` command reads the visible final answer for the matching completed job and attempt. It is not a transcript. Recheck freshness before acting on older findings. Job data can contain private code references, issue descriptions, local paths and review instructions. Keep it private. When you start a review, the model provider can receive review material. Only use models and tools approved for that repository. Do not run reporter-supplied scripts or install dependencies without inspecting them. This package is not a sandbox or an access control system.

## Development

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

## Credits

The original review extension, based on the Codex review approach, was written by Armin Ronacher at Earendil Works, with a documentation contribution from hazn. This repository preserves the original history through `f1de050` and the [MIT license](LICENSE), copyright 2026 Earendil Inc.

The separate investigation and wrap-up workflow draws on [Pi's issue prompt](https://github.com/earendil-works/pi/blob/main/.pi/prompts/is.md), [Pi's wrap-up prompt](https://github.com/earendil-works/pi/blob/main/.pi/prompts/wr.md), [Armin Ronacher's account](https://lucumr.pocoo.org/2026/5/24/pi-oss/) and [Mario Zechner's description of agent-assisted triage](https://x.com/badlogicgames/status/2112791360763785472).
