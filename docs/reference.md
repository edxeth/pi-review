# Review commands and settings

## Targets

| Pi command | What Pi reviews |
| --- | --- |
| `/review` | Opens the target selector. The selector also lets you set or remove instructions for this session. |
| `/review uncommitted` | Staged, unstaged, and untracked changes in this checkout. |
| `/review branch BASE` | The diff between the merge base and `HEAD`. Pi uses the base ref you name. |
| `/review folder PATH ...` | The current files, not a diff. Quote paths that contain spaces. |
| `/review commit SHA` | One commit against its first parent, or the empty tree for a root commit. |
| `/review pr NUMBER` | The submitted head against its merge base with the target branch. |
| `/review issue NUMBER` | The report, discussion, and linked context against the repository's default branch. |

Issues and pull requests also accept a GitHub URL. Use `--repo OWNER/REPO` to resolve an ambiguous repository.

Pi prepares a separate worktree for a commit, pull request, or issue. Both `--checkout` and `--no-checkout` on a pull request leave the caller's branch alone. The review starts in that worktree, normally in the same terminal, with Pi's normal tools, so it can also run tests and edit files, for example to reproduce a bug. A review of uncommitted changes or a folder works directly in your checkout. Nothing in Pi restricts a review of someone else's code: a command it runs has your permissions.

Worktrees have short names, such as `~/.local/state/pi-review/worktrees/my-app/pr-17`. A second review of the same pull request gets `pr-17-2`. Use the CLI option `--worktree-root` to choose another folder.

An issue doesn't need a patch. For a bug, the agent reproduces the reported behavior however it judges best, traces the cause, and says what it did not run. For a suggestion, it assesses the need and alternatives.

Pi names dedicated review sessions after their target, for example `Reviewing PR #423` or `Investigating issue #42`. This includes sessions the CLI starts. A review inside your existing chat leaves its name alone.

When the CLI or a command that pi-review shows starts Pi, Pi works in the worktree but its process runs in the private folder of the job. `/export` without a path then saves there. Pi names the file.

## End a review

Use `/end-review` to choose what happens next. The choices depend on how you started:

- **`/review` for a pull request, commit or issue, from an earlier conversation:** **Back to my chat with the findings** or **without the findings** reopens that conversation, which keeps its own model. **Fix the findings in the review's folder** stays in the review's worktree and asks for a model. Pi doesn't push the fixes. Use `/end-review` again afterwards to go back. If you reopened the review, close the earlier conversation in any other terminal first. Pi doesn't keep two terminals in step.
- **`/review` for a branch, uncommitted changes or a folder:** You go back to the point before the review, with or without the findings, or **Back to my chat and fix the findings** asks for a model and starts on them there. The model that you choose gets your earlier chat too, and stays selected. If you reviewed in the current session, choose **Fix the findings**, which also asks for a model, or **Finish without fixing**.
- **From the CLI, or without a saved conversation:** There is nothing to go back to. **Fix the findings** starts at once. **Tell Pi what to fix** waits for your message. Both keep the report, set the investigation aside and ask for a model. Nothing goes to the coordinator, which collects the report itself. Press Esc to stay in the review.

If you continue in the dedicated session, its name follows your choice, for example `Fixing findings for PR #423`, `Planning fix for issue #42` or `Follow-up on PR #423` while Pi waits for instructions. A scoped CLI fix also updates the name. Rename or clear it yourself and pi-review leaves it alone, even after you reopen the session.

When you take the findings along without starting a fix, Pi puts `Act on the review findings` in an empty editor. Change it as you like. Pi sends nothing until you press Enter.

When Pi asks for a model and thinking level, it shows its own pickers, starting on the ones that the review used. If you have scoped models, the list starts with those. In a review's worktree that you trust, only `--models` and `enabledModels` in your own Pi settings count, because the reviewed change could name others. Press Tab to see all models. If Pi refuses the model, you stay in the review and can choose another. The choice applies to this conversation only.

**Fix the findings** covers P0 to P2. Pi lists P3 findings without fixing them.

The findings are the reviewer's report as written. If you continued the conversation after the report, or if there is no report yet, Pi asks the model for a new summary instead. Press Esc to cancel it and stay in the review. If the review is incomplete, cut off or out of date, Pi adds a warning to the findings.

For an issue, the choices speak of the report and the proposal, and you can also draft a reply or plan a local fix. A draft stays in the conversation. Pi does not post it, open a pull request, change files, or close the issue.

## Follow-up reviews

A normal PR review covers the whole proposed change. Pick one of these modes to change how Pi uses previous work:

| Command | Scope |
| --- | --- |
| `/review pr 17 --follow-up` | Check each previous finding against the new code and review changes since the last compatible report. |
| `/review pr 17 --since abc1234` | Review the changes since the named commit without using a previous report. |
| `/review pr 17 --full` | Start a new full review instead of reusing an existing result. |

A follow-up uses one local report for the same repository and PR. It picks the most recently prepared completed review, excluding partial `--since` reviews. It does not combine findings across profiles or second opinions. Check `previousId` to see which report it used.

If the history no longer supports a reliable comparison, use `--full`. A partial fix can leave a finding open even when its original line has moved.

## Guidance and results

Use `--instructions "check retry behavior"` for one review. The previous `--extra` flag is an alias. Don't pass both. Pi reads committed `REVIEW_GUIDELINES.md` at the repository root from the base revision, or the reviewed commit if there is no base. Uncommitted edits to the guidelines do not apply.

In an existing conversation, **Empty branch** separates the review from earlier messages. **Current session** keeps the conversation. These are conversation choices, not Git branches.

When `/end-review` returns to an earlier conversation, it restores the previous model and thinking level. You can return with a summary from a separate conversation branch.

`/skill:review` runs only when invoked. It can rank a backlog, plan reviews, or coordinate investigations. An advice request doesn't start new jobs. A request to review the backlog includes linked pull requests and investigates three issues unless you specify another scope.

## Triage

Use the bundled review skill in your normal Pi session. No separate triage skill or setup command is required.

| Request | What to expect |
| --- | --- |
| `/skill:review triage` | List untriaged items, items under evaluation, and reports with new replies. |
| `/skill:review triage the backlog` | Rank the queue and investigate the top three distinct items. |
| `/skill:review triage all open issues` | Propose an outcome for each open issue. Report any uncovered items. |
| `/skill:review triage #42` | Check the report, earlier decisions, and available evidence. |
| `/skill:review triage move #42 to ready-for-agent` | Preview the requested transition. Offer a brief if one is missing. |

The coordinator uses the project's tracker conventions or proposes a mapping. It can draft questions, prepare an implementation brief, or record a rejected enhancement. External pull requests enter the queue only when requested or configured.

No label, comment, closure, or local file edit is approved by starting triage. Check the preview and approve the changes you want. The coordinator uses your session's available tools, and can run project or submitted code to check a report without asking you. [Sandboxing is up to you](setup.md#review-a-project-you-trust). If it cannot write, it hands back the proposed changes. These are instructions for the agent, not a permission system for third-party tools. See [the workflow](../skills/review/references/triage.md).

## Settings

| Command | File |
| --- | --- |
| `/review settings` | `$PI_CODING_AGENT_DIR/pi-review.json`. The default is `~/.pi/agent/pi-review.json`. |
| `/review settings project` | `.pi/pi-review.json` in the current Git checkout's root. |

Both files use the same format.

## Profiles

A profile selects **one** reviewer. Its name and description help you choose. Its instructions tell the reviewer what to focus on without changing the action or granting permissions.

For example, with this configuration, `/review pr 17 --profile reliability` reviews a diff for retry errors. `/review issue 42 --profile reliability` investigates a report with the same focus.

```json
{
	"version": 1,
	"defaults": { "thinking": "medium" },
	"targets": {
		"pr": { "model": "openai/gpt-6.3-astra", "thinking": "high" }
	},
	"profiles": {
		"reliability": {
			"name": "Reliability",
			"description": "Retries and interrupted work",
			"instructions": "Check for lost data or duplicate effects after a retry.",
			"thinking": "high"
		}
	}
}
```

The profile ID is the key under `profiles`. If you omit the name, Pi shows the ID. Names and descriptions occupy one line each. Instructions can span several lines. Model and thinking settings are optional.

Target names are `issue`, `pr`, `branch`, `commit`, `folder`, and `uncommitted`. Use a model ID from `/model`. Thinking levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. Each model supports a subset.

Project settings replace matching fields. A project can change the thinking level for `pr` without changing its model. A project default does not replace a global setting for a specific target.

Pi resolves each field in this order:

1. `--model PROVIDER/MODEL` or `--thinking LEVEL`.
2. The profile named by `--profile NAME`.
3. The target's settings.
4. The review defaults.
5. The current session or Pi's defaults for a standalone launch.

Pi rejects an unavailable model. If the selected model doesn't support a thinking level inherited from a lower priority, Pi adjusts it. An incompatible explicit choice stops the review.

## Exclude extensions

Leave out Pi extensions that reviews don't need, such as one that records your sessions. Open `/review settings`, choose **All reviews** or a profile, then **Extensions**. Choose an extension to switch it off or on, go back and select **Save**. A profile shows what it inherits from **All reviews** and can exclude more or bring an extension back.

```json
{
	"version": 1,
	"defaults": { "extensions": ["-pi-langfuse", "-my-extension"] },
	"profiles": { "reliability": { "extensions": ["+pi-langfuse", "-pi-subagents"] } }
}
```

`-name` excludes an extension and `+name` brings it back. Targets take no `extensions`. Project settings replace the global ones name by name.

- An extension in Pi's `extensions` folder has the name of its file or folder, without `.ts` or `.js`. A package has the name in its `package.json`. Pi's own extensions have names such as `builtin:mcp`. Paths are refused.
- Excluding a package leaves out its extensions. Its skills, prompts and themes still load.
- If two extensions have the same name, excluding it leaves out both. The settings list shows where they are.
- A name that isn't installed stops nothing. The settings list marks it as not installed.
- You can't exclude pi-review itself.
- Without `pi-context`, reviews can use the skills and tools that `pi-context.json` holds back.

A review with exclusions loads none of the project's own extensions, also when you trust the project. If the review's model comes from an excluded extension, the review doesn't start and names the exclusions.

A running Pi can't unload extensions, so `/review` opens a second Pi in the same terminal. **Back to my chat** in `/end-review` closes it and brings the findings to your chat, which kept running. If you quit it or it crashes, your chat comes back with the command that opens the review again. A review that you open with that command no longer knows that your chat is open. Close the chat before you use **Back to my chat** there: Pi opens the chat a second time, and an open one doesn't show the findings. A review of a branch, uncommitted changes or a folder works the same way, in your own checkout. If you choose **Current session with the excluded extensions** instead, your chat keeps its extensions and the exclusions don't apply.

The second Pi keeps the limits that you started Pi with: `--no-approve`, `--tools`, `--exclude-tools`, `--no-tools`, `--no-builtin-tools`, `--no-mcp`, `--no-skills`, `--no-prompt-templates`, `--no-themes`, `--no-context-files` and `--models`. If you started Pi with `--no-extensions`, the review loads only pi-review and the installed extensions that you named with `--extension`. Other options don't apply to the review, such as `--approve`, `--skill`, `--append-system-prompt` and the options of an extension. A review that you open with a command gets none of them.

Each review keeps the exclusions that it started with. To reopen one, use the command that pi-review shows, which first changes to the private folder of the job, or `pi-review reopen JOB_FILE`. The command that Pi prints when it quits loads all extensions. pi-review then warns you.

## Earlier settings files

Earlier installations read `pi-review/settings.json` in the agent directory until the new file exists. Saving writes the new file. The old file stays in place.
