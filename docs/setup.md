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

Before you start, check which provider will receive the review material. A worktree separates files but does not sandbox a process. A review uses Pi's normal tools and loads the `AGENTS.md` of the reviewed change. Pi's own [project trust](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md) setting decides whether extensions and settings in that change load too. With `defaultProjectTrust` set to `always`, they load without a question. If settings in the change choose a default model, pi-review uses the review's model or the default in your own Pi settings instead. If you have neither, the review does not start.

1. Open `/review settings project` in your development checkout.
2. Choose a target and change its model or thinking level.
3. Select **Save**. Check the changes in `.pi/pi-review.json` before sharing the file.

If Pi asks whether to use project settings, check the file first. Decline to keep global settings for this review.

## Reproduce an issue

By default, the reviewer investigates with Pi's normal tools. Use `--reproduce` to have it run the reported case in a Docker container, where you approve each run. A suggestion or usability question does not need a test run.

This mode requires the interactive Pi terminal and a local Docker daemon. Use an image with `/bin/sh`, `cp`, and the tools your check needs. An image can contain its own credentials or other sensitive files. Only choose an image you trust.

1. Run `/review issue 42 --reproduce`.
2. Select a local Docker image you trust. Pi does not pull an image for you.
3. Check the revision, environment, and proposed command. Approve only the exact run you want. Declining a run does not approve any later attempt.
4. Compare the observed output with the reported behavior. A missing dependency, a timeout, or an unavailable environment is not proof that the report is wrong.

Each command starts with a fresh copy of the committed files. The container runs as a non-root user without host mounts or network access. The time limit is two minutes. Submodule contents and Git LFS objects are not included. The reviewer receives bounded output, which can reach the model provider. A visual bug may still need a separate check on the affected device. Issue reviews do not publish replies, open pull requests, or close issues.

## Reopen a review

When you quit a review, Pi shows the command that resumes it. `/resume` doesn't list reviews. If you left a review with `/resume`, use the command shown when the review started. If the target and settings haven't changed, you can also run the same `/review` command again in your repository and choose **Keep existing review** to see it. If you started the review with a launch command, you can also run that command again. For a completed review, Pi shows the command that opens its saved conversation, which ends in `--session FILE`. With `--continue`, Pi opens the latest conversation in the worktree, which can be another one that you started there.

A saved conversation also opens after you change or commit files. Pi then reminds you to recheck the findings.

## Remove a finished worktree

Removing a worktree can prevent you from reopening the review. Save any edits and commits first.

1. Close the review session. Run `git worktree list` and identify the checkout.
2. In another checkout, run `git worktree remove PATH`. Don't force removal if Git reports unsaved work.
3. If you no longer need the local branch, use `git branch -d BRANCH`.
4. List the job's private refs with `git for-each-ref refs/pi-review/JOB_ID/`. Remove individual refs with `git update-ref -d REF_NAME EXPECTED_OID` only after you retire the job.

Git does not remove private job records or conversations when you remove a worktree.
