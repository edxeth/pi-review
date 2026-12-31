# CLI reference

Pi installs the extension and the explicit skill. It does not add a command to `PATH`. From the repository you want to review, run `/path/to/pi-review/skills/review/scripts/review.mjs` directly. Don’t prefix it with `bun`: the executable tells Bun to ignore the repository’s runtime settings. The examples below use the `pi-review` binary name. See [how to install the CLI](setup.md#install-the-cli-on-path).

## Discovery

```sh
pi-review list issue --compact --limit 30
pi-review list pr --drafts --json
pi-review list branch --compact
pi-review list commit --offset 20 --limit 10
pi-review settings --project-settings
pi-review history pr 17 --json
```

`list` omits drafts unless you pass `--drafts`. Its response reports `omittedDrafts`. A page with more entries has `truncated: true` and `nextOffset`. Pass that value to `--offset`. The default commit limit is 200. Pagination limits the output, not the number of GitHub requests.

## Review requests

```sh
pi-review pr 12 14 --dry-run --compact
pi-review issue 42 --prepare --json
pi-review pr 17 --follow-up --prepare --json
pi-review pr 17 --since abc1234 --dry-run --compact
pi-review pr 17 --full --profile reliability --prepare --json
pi-review branch feature --base origin/main --prepare --json
pi-review commit HEAD --prepare
pi-review folder src "test fixtures" --dry-run
pi-review uncommitted --prepare
```

The PR modes are mutually exclusive. `--since` accepts one PR and at least seven hexadecimal commit digits. If a dry run reports `blockers`, the comparison is not yet verified. Preparation can fetch missing objects. Do not treat a successful preview as a review.

The CLI takes a **source** branch and requires `--base`. In contrast, `/review branch BASE` in Pi compares the current branch to the base.

| Option | Effect |
| --- | --- |
| `--cwd DIR` | Starts in the supplied directory. |
| `--repo HOST/OWNER/REPO` | Selects the GitHub repository. The host defaults to `github.com`. |
| `--worktree-root DIR` | Places new worktrees in a folder per repository under this absolute path. |
| `--all` | Selects all open issues or all open pull requests. Add `--drafts` to include draft pull requests. |
| `--project-settings` | Reads the starting checkout's project overrides. Use this only for trusted projects. |
| `--model`, `--thinking`, `--profile`, `--instructions` | Apply [review settings and guidance](reference.md) to this request. The old `--extra` spelling is still accepted. |
| `--follow-up` | Recheck previous findings and inspect the new changes on a pull request. |
| `--since SHA` | Compare a pull request with a specific earlier commit. |
| `--full` | Request a new review of the entire pull request. |
| `--dry-run` | Resolves metadata without creating jobs or worktrees. A remote comparison can have unresolved fields. |
| `--prepare` | Prepares the checkout and job without starting Pi. |
| `--retry` | Retries an unfinished job. If the review left changed files in its worktree, the retry gets a new job and worktree, and the old one stays. |
| `--second-opinion` | Requests an independent review without resetting a completed job. |

## Jobs

```sh
pi-review status JOB_FILE --json
pi-review result JOB_FILE --json
pi-review resume JOB_FILE
pi-review resume JOB_FILE --retry --prepare --json
pi-review reopen JOB_FILE
pi-review end JOB_FILE
pi-review clean JOB_FILE
```

A job file identifies one review. A prepared job hasn't started. `resume` starts a prepared job in an interactive terminal. Without a terminal, use `--prepare`.

For automatic placement, use `resume JOB_FILE --launch` or `reopen JOB_FILE --launch`. In a Herdr space this opens a new background tab. The reviewer keeps running if the coordinator exits. If a repeat launch returns `ALREADY_OPEN`, check the terminal it names. For a retry, close the previous failed review there before launching the prepared retry. Outside Herdr, Pi runs in the current interactive terminal. With piped input or output or `--json`, the terminal fallback returns the launch description and `terminalStarted: "no"` instead. A tab is not proof of acceptance: check `status` before reporting startup. If placement fails, check the returned terminal or tab before retrying.

Only `accepted`, `active`, `waiting`, or `completed` confirms that Pi accepted the job. A stopped job reports `failed`, `cancelled`, or `interrupted`. Check the status before a retry.

`resume JOB_FILE --retry` needs unchanged files, because a job belongs to its worktree. If it reports `checkout-changed`, run the original review command with `--retry` instead.

`result` returns the visible answer for a completed job, not the transcript. Match the job ID, attempt, and revision before combining results. The freshness value describes the check at completion.

### Request a scoped fix

```sh
pi-review fix JOB_FILE --scope "Fix only the README link. Leave the other findings alone."
pi-review fix JOB_FILE --result
pi-review fix JOB_FILE --result --id ID
```

The fix uses the model and thinking level of the review. To use another one for this fix only, add your choice:

```sh
pi-review fix JOB_FILE --scope "Fix finding 1. Commit the fix." --model openai/gpt-6.3-astra --thinking high
```

That provider gets the report and the code. If Pi can't use the model, or the model doesn't support the thinking level, the fix is refused and nothing is replaced. Without `--thinking`, the level of the review applies, adjusted to what the named model supports. The outcome shows the `choice` that you made and the `model` and `thinking` that were used. A reviewer that is still open in an earlier version of pi-review can't take a choice. End and reopen it first.

`pi-review settings` lists the models that you scoped in Pi as `scopedModels`. The review skill uses that list to find the model that you name. pi-review can't tell whether you or an agent chose a model.

Use a completed review with its reviewer still open. If you closed it, `reopen` the saved conversation first. A request returns a separate fix ID. Acceptance is not completion. Read the outcome by ID, or omit the ID for the latest request. `result JOB_FILE` still returns the original report.

While `phase` is `requested` or `active`, the fix is in progress. `waiting` means Pi has a dialog open. Final phases are `completed`, `refused`, `cancelled`, `failed` and `interrupted`. Only `completed` has an answer. The outcome lists new `commits` and changed `files` when available. It includes changes by anyone during the fix and excludes ignored files.

The reviewer starts from the report and your scope in the same worktree, not the full investigation. A scope is an instruction, not a sandbox. Review the actual local changes, tests and remaining findings before publishing. A failed or interrupted turn may have left edits. If delivery is uncertain, check the latest request before trying again.

If the reviewer reports intervening edits, inspect them before using `--accept-changes`. If you continued the conversation, account for those decisions in the scope before using `--accept-messages`. Neither option overrides a busy session, a draft or a different checkout.

### Wait for any review

```sh
pi-review wait JOB_A JOB_B --timeout 30
pi-review wait JOB_A JOB_B --after CURSOR
pi-review wait JOB_A --fix FIX_ID
```

`wait` reports new questions and finished jobs without waiting for every reviewer. It returns `events`, `pending`, a `cursor` and a reason: `attention`, `timeout` or `finished` (all outcomes already reported). Pass the cursor back with `--after` to skip events you've seen. `pending` lists unfinished work, including a reviewer that still needs an answer. Timeouts use whole seconds, from 0 (check once) to 86400. The default is 60. Use `--fix` with one job to wait for a particular fix instead of its original review.

A notification isn't the report. Read `result JOB_FILE` or `fix JOB_FILE --result --id FIX_ID` and check the revision and actual changes. A waiting reviewer may need a person in its terminal. The CLI cannot answer a trust prompt.

### Optional notifications

In Pi, each update names the target and shows what happened. **Report ready** means the reviewer finished, not that the change passed review. **Fix finished** means the fix turn ended, not that the changes are verified. Use Pi's expand shortcut (normally Ctrl+O) to see the review and fix IDs. Older conversations without saved names show numbered reviews instead.

From a coordinating Pi session, `wait JOB_A JOB_B --notify` asks pi-review to notify that session when a job needs attention. If it returns `notifies: false`, use ordinary `wait` instead. Registration doesn't prove startup. `unaccepted` lists jobs still in `prepared` or `launched`. They can stop before Pi accepts them without generating a notification. Check their status before relying on notifications.

When a user takes over, `wait JOB_A --release` stops your notifications for that job without closing the reviewer. Other coordinators keep theirs. A plain shell can't release another session's subscription. If `end` refuses, have each watching coordinator release its own subscription first. Use `wait` or `status` to catch up if your session ends.

### Who controls the reviewer?

You can run a reviewer yourself and use the original chat just to discuss findings. You can also ask the coordinator to manage some reviews and leave others to you. You don't need a terminal manager. To hand a review back later, give the coordinator the job file and say what you want it to do next.

For example, “Take over the review of #17 and check the report. Leave #18 open for me.” The coordinator can read #17's saved result without starting another review. It won't take control of #18.

### After a review is completed

Completing a report leaves Pi open and the worktree on disk. A coordinator normally closes reviewers it launched and still manages after collecting their reports. If you approved fixes, it keeps them open until those are finished and checked. You can [leave review mode](reference.md#end-a-review) without closing Pi.

When you approve fixes, the coordinator asks the reviewer that wrote the report to make them, in the same worktree. A new reviewer then checks the fix of a blocking finding, and every risky fix. It looks only at the earlier findings and at what the fix changed. If it finds something that blocks, it makes the next fix, and another new reviewer checks that one. Nobody approves their own work.

The coordinator fixes every blocking finding and chooses the solution itself when several work. It tells you what it chose. It leaves a finding to you if it depends on what the product should do, or if the fix is hard to undo. It can reject a finding only with evidence, and never one about money, access or data.

Findings that don't block never start another round. After two failed fixes of one target, the coordinator stops and brings it to you with a recommendation. If you are away, it sets that target aside and continues with the others. You can ask for another agent, model or limit at any time.

Report the fix separately with the job ID, reviewed revision, changes, checks and anything still open.

These commands never change the review's status or result:

- `reopen` opens the saved conversation again, without a new review. Use `--prepare` to get the [launch instructions](#start-pi-from-your-own-script) instead. It also works for a review that stopped early.
- `end` asks the Pi that shows the review to quit, and waits until it has. It refuses with `session-busy` while Pi is working, runs a command that you started with `!`, has a question open or holds an unsent message. It also refuses when you started the review with `/review`, because that would close your own Pi. `wasOpen` tells whether there was anything to close.
- `clean` removes the review's worktree and reports `removed` and `keptBranch`. The branch, report and conversation stay.

Before running `clean`, close every terminal open in the worktree or in the folder of the job file, and stop its services. The process check can't clear service records kept by another tool. If your project or terminal app manages the worktree or its services, [follow its cleanup procedure](setup.md#remove-a-finished-worktree).

`clean` refuses in these cases:

| Code | Reason |
| --- | --- |
| `invalid-transition` | The review isn't completed. |
| `job-active` | Pi still has the review or another conversation in the worktree open. |
| `job-owner-unknown` | A process that can't be checked from here, such as one in another container, opened the review. |
| `checkout-in-use` | A process, such as a shell or a development server, still runs in the worktree or in the folder of the job file, where Pi starts. Or another worktree of the repository lies inside it. Processes of other users are not seen. |
| `checkout-changed` | There are changed or untracked files. |
| `unpublished-commits` | There are new commits that are on no remote branch. |
| `checkout-moved` | The worktree is on another branch. |
| `checkout-missing` | The worktree is already gone, or Git no longer lists it. |
| `own-checkout` | The review used your own checkout. |

`clean` deletes everything that Git ignores without a warning, as `git worktree remove` does. That includes a separate repository that was cloned into an ignored folder. If Git can't delete some files, such as a read-only cache, `clean` reports `worktree-incomplete`. The worktree is then gone from Git. What is left there was committed or ignored, and you delete it yourself. Git refuses to remove a locked worktree or one with submodules. `clean` then reports `worktree-failed`.

A review that is still open in an earlier version of pi-review can't be ended from outside. Close it in its terminal.

## Output

If your settings [exclude extensions](reference.md#exclude-extensions), `selection.excludedExtensions` names them, and `launch.argv` has `--no-extensions` and one `--extension` for each one that stays. The CLI starts `pi` once to find them. If that fails, it reports `extensions-unknown`. With a compiled Pi binary, it knows only the built-in extensions of Pi 1.12.

Piped output defaults to compact JSON. Use `--launch` for automatic placement and duplicate protection in Herdr. Only use the launch arguments directly if you supply your own host. Use `--compact` for short lists and summaries. Use `--json` to get full launch instructions.

For a selected profile, the item includes `profile.id` and `profile.name`. The item does not repeat the profile instructions. `settings --compact` omits those instructions too. With an explicit review mode, check `mode`, the starting revision in `from`, and the earlier job in `previousId` when present.

JSON responses use schema 1. Check each element of `items` in a batch. A failed item has an error code and message. Exit code 0 means the requested stage succeeded. Exit code 1 means at least one operation failed. Exit code 2 means invalid arguments.

### Start Pi from your own script

Pass `launch.executable`, `launch.argv`, and `launch.cwd` directly to a process launcher. Do not join arguments into a shell command, and do not start Pi in another folder:

- `launch.cwd` is the private folder of the job, not the code under review. When Pi runs under Bun, Bun runs the `bunfig.toml` and reads the `.env` of the folder that it starts in, before Pi can ask whether you trust that code.
- `launch.argv` names a session with `--session`. It makes Pi work in the worktree, or in your checkout for a review of local files. Pi's trust question is about that folder too.
- `checkout`, beside `launch`, is the folder with the code. New reviews, `resume` and `reopen` all report it.
- `launch.executable` is the absolute path of `pi`. A relative entry in `PATH`, such as `./node_modules/.bin`, is never used, because it can lead into the code under review. If no absolute entry has `pi`, it is only the name.

Each attempt has its own session. After `--retry`, use the launch instructions that it returns, not earlier ones. Once the review has begun, the same instructions open its conversation, and they refuse while another Pi still has it open.

## Private state

New installations keep job records, sessions, results, and default worktrees under `~/.local/state/pi-review/`, separate from preferences. Existing registries with jobs or tracked worktrees stay in place to preserve their paths. Keep this data private.
