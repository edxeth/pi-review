# pi-review

Use `/review` in [Pi](https://github.com/earendil-works/pi) to review code or investigate a GitHub issue. You can review a pull request without switching branches or putting aside local edits.

## Install

Install [Bun](https://bun.sh/) 1.5.0 or later and make sure `bun` is on your `PATH`. If you use the original extension, [disable it first](docs/setup.md#switch-from-earendils-extension).

```sh
pi install git:github.com/edxeth/pi-review
```

Start a new Pi session in your repository.

## Start a review

Run `/review` to choose a target, or name one directly.

```text
/review uncommitted
/review branch main
/review folder src "test fixtures"
/review commit abc123
/review pr 17
/review issue 42
```

For commits, pull requests, and issues, Pi prepares a separate worktree and starts the review there, in the same terminal. `/end-review` takes you back to your earlier conversation. `/resume` doesn't list the review, so Pi shows the command that reopens it. Press Esc during preparation to cancel the review. If Git has already started creating a worktree, Pi lets it finish and shows you the path. The other targets use your current checkout.

If you started Pi with `--approve`, or your conversation isn't saved, Pi stays where it is and shows a command to start the review in another terminal. `--approve` would also trust the code under review.

Issue reviews compare the report with the code. The agent can also run commands to reproduce the problem, with your permissions and [without a sandbox](docs/setup.md#review-a-project-you-trust). Pi doesn't post to GitHub.

After the author updates a pull request, use `/review pr 17 --follow-up` to check previous findings and review the new changes.

Use `/end-review` to finish. If you started a separate conversation branch, you can bring a summary back to the original conversation.

## Choose a reviewer

Open `/review settings` to save a [profile](docs/reference.md#profiles) with a name, description, instructions, model, and thinking level. Choose one profile per review. Use `/review settings project` for one repository.

## Review a backlog

```text
/skill:review Review the backlog and tell me what to tackle first.
```

The skill ranks open issues, checks linked pull requests, and investigates the top three issues. You can specify a different number.

Use `/skill:review triage` to see what needs your attention. This workflow needs no separate triage skill. To [triage the entire queue](docs/reference.md#triage), run `/skill:review triage all open issues`. Review the proposed changes before applying any.

See the [setup guide](docs/setup.md), [command reference](docs/reference.md), and [CLI for agents](docs/cli.md).

## Credits

Armin Ronacher wrote [the original pi-review](https://github.com/earendil-works/pi-review/tree/f1de050504936046c0f85b21fec0e0a93ef394eb) at Earendil Works, based on the Codex review approach. `hazn` helped with the documentation.

The bundled triage workflow adapts [Matt Pocock's triage skill](https://github.com/mattpocock/skills/tree/688f28b1fffc493a91d0d92f4a41ec1a8a853194/skills/engineering/triage) under its [MIT license](skills/review/references/LICENSE-triage.txt).

This independent version preserves the original history through `f1de050`. [MIT license](LICENSE). Copyright 2026 Earendil Inc.
