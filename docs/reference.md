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

Pi prepares a separate worktree for a commit, pull request, or issue. Both `--checkout` and `--no-checkout` on a pull request leave the caller's branch alone. The isolated session reads pinned Git objects with `review_source`. It cannot run the application, install dependencies, or see uncommitted edits. Use a trusted development checkout for local changes.

An issue doesn't need a patch. For a bug, the agent traces the reported behavior and describes how to reproduce it. For a suggestion, it assesses the need and alternatives. A static diagnosis isn't a live reproduction.

## Guidance and results

Use `--extra "check retry behavior"` for one review. Pi reads committed `REVIEW_GUIDELINES.md` at the repository root from the base revision, or the reviewed commit if there is no base. Uncommitted edits to the guidelines do not apply.

In an existing conversation, **Empty branch** separates the review from earlier messages. **Current session** keeps the conversation. These are conversation choices, not Git branches.

`/end-review` restores the previous model and thinking level. You can return with a summary from a separate conversation branch. Pi offers local fixes only in an eligible checkout. A change to the files, branch, or revision blocks the handoff.

`/skill:review` runs only when invoked. It can rank a backlog, plan reviews, or coordinate investigations. An advice request doesn't start new jobs. A request to review the backlog includes linked pull requests and investigates three issues unless you specify another scope.

## Settings

| Command | File |
| --- | --- |
| `/review settings` | `$PI_CODING_AGENT_DIR/pi-review.json`. The default is `~/.pi/agent/pi-review.json`. |
| `/review settings project` | `.pi/pi-review.json` in the current Git checkout's root. |

Both files use the same format. For example, this file sets a default thinking level, a model for pull requests, and a profile:

```json
{
	"version": 1,
	"defaults": { "thinking": "medium" },
	"targets": {
		"pr": { "model": "openai/gpt-6.3-astra", "thinking": "high" }
	},
	"profiles": { "quick": { "thinking": "low" } }
}
```

Target names are `issue`, `pr`, `branch`, `commit`, `folder`, and `uncommitted`. Use a model ID from `/model`. Thinking levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. Each model supports a subset.

Project settings replace matching fields. A project can change the thinking level for `pr` without changing its model. A project default does not replace a global setting for a specific target.

Pi resolves each field in this order:

1. `--model PROVIDER/MODEL` or `--thinking LEVEL`.
2. The profile named by `--profile NAME`.
3. The target's settings.
4. The review defaults.
5. The current session or Pi's defaults for a standalone launch.

Pi rejects an unavailable model. If the selected model doesn't support a thinking level inherited from a lower priority, Pi adjusts it. An incompatible explicit choice stops the review.

Earlier installations read `pi-review/settings.json` in the agent directory until the new file exists. Saving writes the new file. The old file stays in place.
