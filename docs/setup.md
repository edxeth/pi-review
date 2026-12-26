# Set up pi-review

Use Pi 1.12 or later and Node.js 22.19 or later on Linux or macOS. Use Git 2.40 or later for repositories with Git filters. Other repositories require Git 2.31 or later.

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
npm install -g .
```

## Connect GitHub

For issues and pull requests, install [GitHub CLI](https://cli.github.com/) 2.48 or later. Run `gh auth login` and check the account with `gh auth status`. Local reviews don't need a GitHub account.

If the repository has multiple remotes, add `--repo OWNER/REPO` to the review command or use `gh repo set-default`.

## Review a project you trust

Before you start, check which provider will receive the review material. A worktree separates files but does not sandbox a process. Use a Git configuration and global Pi extensions you trust.

1. Open `/review settings project` in your development checkout.
2. Choose a target and change its model or thinking level.
3. Select **Save**. Check the changes in `.pi/pi-review.json` before sharing the file.

If Pi asks whether to use project settings, check the file first. Decline to keep global settings for this review.

## Reopen a review

Keep the complete launch command. Append `--continue` to open the latest conversation in the job's session directory. To choose a session, append `--session PATH` instead.

Do not start an unrestricted Pi session inside the review worktree. Without the original isolation flags, Pi can load files from the submitted change. The launch command alone cannot restart a completed job.

## Remove a finished worktree

Removing a worktree can prevent you from reopening the review. Save any edits and commits first.

1. Close the review session. Run `git worktree list` and identify the checkout.
2. In another checkout, run `git worktree remove PATH`. Don't force removal if Git reports unsaved work.
3. If you no longer need the local branch, use `git branch -d BRANCH`.
4. List the job's private refs with `git for-each-ref refs/pi-review/JOB_ID/`. Remove individual refs with `git update-ref -d REF_NAME EXPECTED_OID` only after you retire the job.

Git does not remove private job records or conversations when you remove a worktree.
