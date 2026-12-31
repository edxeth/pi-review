# Set up pi-review

Use Pi 1.12 or later and Bun 1.5.0 or later on Linux or macOS. Use Git 2.40 or later for repositories with Git filters. Other repositories require Git 2.31 or later. On Linux, reviews of pull requests, issues, branches and commits in their own worktree also need `flock` from util-linux, which most distributions include. With the `flock` of BusyBox, a lock error looks like a busy repository until the wait ends after 30 minutes.

## Switch from Earendil's extension

1. Back up your Pi settings and any local changes to the old extension. Pi can delete the managed clone when you uninstall a package.
2. Remove the old package registration from Pi's settings. Keep the clone if it contains work you need.
3. [Install pi-review](../README.md#install) and start a new session. Check that Pi lists one `/review` command. Numbered variants indicate duplicate registrations.

To switch back, disable the new registration and restore the old one.

## Install the CLI on PATH

The skill can use its bundled CLI without a separate installation. For a standalone command, run:

```sh
git clone https://github.com/edxeth/pi-review.git
cd pi-review
bun link
```

Keep the clone and put the directory printed by `bun pm bin -g` on your `PATH`.

## Connect GitHub

For issues and pull requests, install [GitHub CLI](https://cli.github.com/) 2.48 or later. Run `gh auth login` and check the account with `gh auth status`. Local reviews don't need a GitHub account.

If the repository has multiple remotes, add `--repo OWNER/REPO` to the review command or use `gh repo set-default`.

## Review a project you trust

Before you start, check which provider will receive the review material. A worktree separates files but does not sandbox a process. A review uses Pi's normal tools, can run commands from the project or an issue report without asking you, and loads the `AGENTS.md` of the reviewed change. Pi's own [project trust](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md) setting decides whether extensions and settings in that change load too. With `defaultProjectTrust` set to `always`, they load without a question. pi-review starts Pi in a private folder, so a `bunfig.toml` or `.env` in the change has no effect on Pi itself. Don't start Pi in the worktree yourself: under Bun, both take effect before Pi asks for trust. If settings in the change choose a default model, pi-review uses the review's model or the default in your own Pi settings instead. If you have neither, the review does not start.

Sandboxing is up to you. To limit what a review can reach, run Pi itself in a container or virtual machine.

1. Open `/review settings project` in your development checkout.
2. Choose a target and change its model or thinking level.
3. Select **Save**. Check the changes in `.pi/pi-review.json` before sharing the file.

If Pi asks whether to use project settings, check the file first. Decline to keep global settings for this review.

## Reopen a review

If you have the job file, run `pi-review reopen JOB_FILE`. When you quit a review, Pi also shows the command that resumes it. If the review [excludes extensions](reference.md#exclude-extensions), use `pi-review reopen` instead, because Pi's command loads all of them. `/resume` doesn't list reviews. If you left a review with `/resume`, use the command shown when the review started. If the target and settings haven't changed, you can also run the same `/review` command again in your repository and choose **Keep existing review** to see it. If you started the review with a launch command, you can also run that command again. It opens the saved conversation and doesn't review again. A launch command from an earlier version starts Pi in the worktree, so don't use it again: use `pi-review reopen`.

A saved conversation also opens after you change or commit files. Pi warns you if the pull request, issue, branch or local files that you reviewed have changed since, or if the worktree is on another branch. It doesn't warn about changed files in a review's worktree, because fixes change them.

## Remove a finished worktree

To reopen the review later, you need its worktree again. `pi-review reopen` then shows how to restore it from the branch.

Save your work, including any ignored files you need. End the review with `pi-review end JOB_FILE` or close the review session yourself. Close every terminal open in the worktree or in the folder of the job file, and stop its services. If your project manages those services, use its cleanup command so it can also remove their records.

Run `git worktree list` to check the path. From another checkout, use the first option that applies:

1. If your project or terminal app manages the worktree, use its removal command.
2. Otherwise, if the review is completed and you have the job file, run `pi-review clean JOB_FILE`. It [checks for work you could lose](cli.md#after-a-review-is-completed), but deletes ignored files.
3. If neither applies, run `git worktree remove PATH`.

If removal fails, resolve the reported problem. Don't force removal or switch tools to bypass a refusal.

Neither `pi-review clean` nor `git worktree remove` deletes the branch or private refs:

1. If you no longer need the local branch, use `git branch -d BRANCH`.
2. List the job's private refs with `git for-each-ref refs/pi-review/JOB_ID/`. Remove individual refs with `git update-ref -d REF_NAME EXPECTED_OID` only after you retire the job.

Git does not remove private job records or conversations when you remove a worktree.
