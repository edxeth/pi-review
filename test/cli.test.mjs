import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync, existsSync } from "node:fs";

function cli(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-review cli "));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "repo");
	mkdirSync(cwd);
	symlinkSync(fileURLToPath(new URL("../skills/review/", import.meta.url)), join(root, "skill"), "dir");
	const agent = join(root, "agent");
	const git = (...args) =>
		execFileSync(
			"git",
			[
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.invalid",
				"-c",
				"commit.gpgsign=false",
				"-c",
				"core.hooksPath=/dev/null",
				...args,
			],
			{ cwd, encoding: "utf8" },
		).trim();
	git("init", "-q", "-b", "main");
	writeFileSync(join(cwd, "example"), "1");
	git("add", ".");
	git("commit", "-qm", "Initial");
	const base = git("rev-parse", "HEAD");
	git("switch", "-q", "-c", "feature");
	writeFileSync(join(cwd, "example"), "2");
	git("commit", "-qam", "Second");
	const head = git("rev-parse", "HEAD");
	git("switch", "-q", "main");
	const run = (...args) => {
		const { stdout, status, stderr } = spawnSync(
			process.execPath,
			[join(root, "skill", "pi-review.mjs"), "--json", ...args],
			{ cwd, encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: agent } },
		);
		assert.ok(stdout, stderr);
		const data = JSON.parse(stdout);
		assert.equal(data.schema, 1);
		return { status, ...data };
	};
	return { root, cwd, git, base, head, run };
}

test("symlinked CLI dry run compares the requested source with its explicit base without touching files or refs", (t) => {
	const { git, base, head, run, root } = cli(t);
	const refs = git("show-ref");
	const { items, status } = run("branch", "feature", "--base", "main", "--dry-run");
	assert.equal(status, 0, JSON.stringify(items));
	assert.equal(items[0].head, head);
	assert.equal(items[0].base, base);
	assert.equal(items[0].mergeBase, base);
	assert.equal(git("show-ref"), refs);
	assert.equal(git("branch", "--show-current"), "main");
	assert.equal(existsSync(join(root, "agent")), false);
});
test("a failed revision does not discard another prepared job or duplicate it on retry", (t) => {
	const { git, root, run, head, base } = cli(t);
	const args = ["commit", "not-present", head, "--prepare", "--worktree-root", join(root, "trees")];
	const { items, status } = run(...args);
	assert.equal(status, 1);
	assert.equal(items[0].phase, "failed");
	assert.equal(items[1].decision, "new", JSON.stringify(items[1]));
	assert.equal(items[1].head, head);
	assert.equal(git("rev-parse", "HEAD"), base);
	const launch = items[1].launch;
	assert.notEqual(launch.cwd, items[1].checkout);
	assert.ok(launch.argv.includes("--no-approve") && launch.argv.includes("--no-context-files"));
	assert.equal(launch.argv[launch.argv.indexOf("--review-job") + 1], items[1].jobFile);
	const again = run(...args).items[1];
	assert.equal(again.decision, "existing");
	assert.equal(again.id, items[1].id);
	assert.equal(run("status", again.jobFile).status.phase, "prepared");
});
test("invalid invocations return a structured error without opening a session", (t) => {
	const { run } = cli(t);
	const res = run("branch", "feature", "--dry-run");
	assert.equal(res.status, 2);
	assert.equal(res.error.code, "USAGE");
});

test("failed jobs retain their identity and can be retried by file", (t) => {
	const { run, head, root, cwd } = cli(t);
	const args = ["commit", head, "--prepare", "--worktree-root", join(root, "trees")];
	const first = run(...args).items[0];
	const jobsUrl = new URL("../lib/jobs.mjs", import.meta.url).href;
	execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import {writeStatus} from ${JSON.stringify(jobsUrl)}; await writeStatus({id: ${JSON.stringify(first.id)}}, "failed", {message:"model unavailable"});`,
		],
		{ cwd, env: { ...process.env, PI_CODING_AGENT_DIR: join(root, "agent") } },
	);
	const second = run(...args);
	assert.equal(second.status, 1);
	assert.equal(second.items[0].jobFile, first.jobFile);
	assert.equal(second.items[0].error.message, "model unavailable");
	assert.equal(run("resume", first.jobFile, "--prepare", "--retry").id, first.id);
	assert.equal(run("status", first.jobFile).status.phase, "prepared");
});
