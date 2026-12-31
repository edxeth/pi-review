// Ending, reopening and cleaning up completed reviews: https://github.com/edxeth/pi-review/issues/8
import assert from "node:assert/strict";
import { execFile, fork, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { appendFile, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { prepareJob, writeStatus } from "../src/jobs/jobs.mjs";
import { git, linkedWorktrees, options, setup } from "./support/jobs.mjs";

const script = fileURLToPath(new URL("../skills/review/scripts/pi-review.mjs", import.meta.url));
const reviewer = fileURLToPath(new URL("support/reviewer.mjs", import.meta.url));

/** Start the CLI. `answer` is what it prints, with its exit code. */
function cli(cwd, ...args) {
	let child;
	const answer = new Promise((resolve) => {
		child = execFile(process.execPath, [script, ...args, "--json"], { cwd }, (error, stdout) =>
			resolve({ exit: error ? error.code : 0, ...(stdout && JSON.parse(stdout)) }),
		);
	});
	return { child, answer };
}

/** A prepared review of the feature branch, with the CLI and a stand-in for Pi. */
async function review(t, request) {
	const { repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, request ?? feature, options);
	const { root } = job.checkout;
	const file = join(job.sessionDir, "2026-01-02T03-04-05-000Z_saved.jsonl");
	await writeFile(file, "");
	/** Pi's own directory is not the worktree, as after a switch between conversations. */
	async function openPi({ reopened = false, launched = true } = {}) {
		const setting = JSON.stringify({ cwd: root, reopened: reopened && job.file });
		const child = fork(reviewer, [setting, ...(launched ? ["--review-job", job.file] : [])], { cwd: dirname(repo) });
		t.after(() => child.kill("SIGKILL"));
		const exited = once(child, "exit");
		const [{ reviews }] = await once(child, "message");
		const tell = async (message) => {
			child.send(message);
			await once(child, "message");
		};
		return { child, exited, reviews, tell, isOpen: () => child.exitCode === null && child.signalCode === null };
	}
	const run = (command, ...args) => cli(repo, command, job.file, ...args).answer;
	return { repo, job, root, file, openPi, run };
}

/** A review whose report is there and whose Pi is gone. */
async function completed(t, request) {
	const s = await review(t, request);
	const pi = await s.openPi();
	await pi.tell({ finish: "The verdict" });
	assert.equal((await s.run("end")).exit, 0);
	return s;
}

test("a completed review can be ended, reopened and cleaned up, and its report stays", async (t) => {
	const { repo, job, root, file, openPi, run } = await review(t);
	const pi = await openPi();
	assert.equal(pi.reviews, 1);
	assert.equal((await run("end")).error.code, "invalid-transition", "an unfinished review is not ended");
	await pi.tell({ finish: "The verdict" });
	const status = await run("status");
	const result = await run("result");
	assert.deepEqual([status.status.phase, result.result.answer], ["completed", "The verdict"]);

	assert.equal((await run("clean")).error.code, "job-active");
	assert.equal((await run("reopen", "--prepare")).error.code, "job-active");
	const ended = await run("end");
	assert.deepEqual([ended.exit, ended.wasOpen], [0, true]);
	assert.deepEqual(await pi.exited, [0, null], "Pi has shut down by itself");
	assert.equal((await run("end")).wasOpen, false);

	// A newer conversation in the same folder is not the review.
	await writeFile(join(job.sessionDir, "2026-02-02T03-04-05-000Z_other.jsonl"), "");
	const { launch, checkout } = await run("reopen", "--prepare");
	assert.deepEqual([launch.cwd, checkout], [dirname(job.file), root]);
	assert.deepEqual(launch.argv.slice(-2), ["--session", file]);
	assert.ok(launch.argv.includes(job.file) && !launch.argv.includes("--session-dir"));
	const again = await openPi({ reopened: true });
	assert.equal(again.reviews, 0, "reopening does not review again");
	assert.equal((await run("clean")).error.code, "job-active");
	assert.equal((await run("end")).wasOpen, true);

	const cleaned = await run("clean");
	assert.deepEqual([cleaned.exit, cleaned.removed, cleaned.keptBranch], [0, root, job.checkout.branch]);
	assert.deepEqual([existsSync(root), linkedWorktrees(repo)], [false, []]);
	assert.equal(git(repo, "rev-parse", job.checkout.branch), job.checkout.head);
	assert.deepEqual([await run("status"), await run("result")], [status, result]);
	assert.equal(await readFile(file, "utf8"), "");

	const gone = await run("reopen", "--prepare");
	assert.equal(gone.error.code, "checkout-missing");
	const [, ...restore] = JSON.parse(/\[.*\]/.exec(gone.error.message)[0]);
	git(repo, ...restore);
	assert.deepEqual((await run("reopen", "--prepare")).launch, launch);
});

test("resume points from a completed review to its result and conversation", async (t) => {
	const { run } = await completed(t);
	const { exit, error } = await run("resume", "--prepare");
	assert.deepEqual([exit, error.code], [2, "USAGE"]);
	assert.match(error.message, /\bresult\b.*\breopen\b/);
});

test("a review that the user is working in stays open", async (t) => {
	const { openPi, run } = await review(t);
	const pi = await openPi();
	await pi.tell({ finish: "The verdict" });
	for (const [state, over] of [
		[{ busy: true }, { busy: false }],
		[{ question: true }, { question: false }],
		[{ bash: true }, { bash: false }],
		[{ draft: "unsent" }, { draft: "" }],
	]) {
		await pi.tell(state);
		assert.equal((await run("end")).error?.code, "session-busy", JSON.stringify(state));
		await pi.tell(over);
	}
	// Pi saves commands that ran beside the model only when the model stops. The second one still runs then.
	for (const step of [{ busy: true }, { bash: true }, { bash: true }, { bash: false }, { busy: false }]) {
		await pi.tell(step);
	}
	assert.equal((await run("end")).error?.code, "session-busy", "one of two commands has ended");
	await pi.tell({ bash: false });
	assert.equal(pi.isOpen(), true);
	assert.equal((await run("end")).wasOpen, true);
});

test("a review inside the Pi in which the user ran /review does not close that Pi", async (t) => {
	const { openPi, run } = await completed(t);
	const pi = await openPi({ reopened: true, launched: false });
	assert.equal((await run("end")).error.code, "session-busy");
	assert.equal(pi.isOpen(), true);
});

test("a request to close is void once its sender has given up or was stopped", async (t) => {
	const { repo, job, openPi, run } = await completed(t);
	const pi = await openPi({ reopened: true });
	pi.child.kill("SIGSTOP");
	assert.equal((await run("end")).error.code, "session-unreachable");
	const stopped = cli(repo, "end", job.file);
	await delay(2000);
	stopped.child.kill("SIGKILL");
	await stopped.answer;
	pi.child.kill("SIGCONT");
	await delay(1500);
	assert.equal(pi.isOpen(), true);
	assert.equal((await run("end")).wasOpen, true);
});

const commitIn = (root) => git(root, "-c", "user.name=T", "-c", "user.email=t@t", "commit", "-qam", "fix");
for (const [name, code, change] of [
	["a changed file", "checkout-changed", (root) => writeFile(join(root, "a.txt"), "mine\n")],
	["an untracked file", "checkout-changed", (root) => writeFile(join(root, "new.txt"), "mine\n")],
	[
		"a commit that was not published",
		"unpublished-commits",
		async (root) => {
			await writeFile(join(root, "a.txt"), "mine\n");
			commitIn(root);
		},
	],
	["another branch", "checkout-moved", (root) => git(root, "switch", "-qc", "other")],
	[
		"a running process",
		"checkout-in-use",
		async (root, t) => {
			const child = spawn("sleep", ["60"], { cwd: root });
			t.after(() => child.kill());
			await once(child, "spawn");
		},
	],
	[
		"a Pi that waits for an answer before it loads extensions",
		"checkout-in-use",
		async (_root, t, { job }) => {
			const child = spawn("sleep", ["60"], { cwd: dirname(job.file) });
			t.after(() => child.kill());
			await once(child, "spawn");
		},
	],
]) {
	test("a worktree is kept when it has " + name, async (t) => {
		const s = await completed(t);
		const { repo, root, run } = s;
		await change(root, t, s);
		const { exit, error } = await run("clean");
		assert.deepEqual([exit, error?.code], [1, code]);
		assert.deepEqual(linkedWorktrees(repo), [root]);
	});
}

test("a worktree is kept while another Pi conversation is open there, and removed once its commits are published", async (t) => {
	const { repo, root, openPi, run } = await completed(t);
	const pi = await openPi({ launched: false }); // as after /new
	assert.equal((await run("end")).wasOpen, false, "only the review itself is ended");
	assert.equal((await run("clean")).error.code, "job-active");
	pi.child.kill();
	await pi.exited;
	await writeFile(join(root, "a.txt"), "mine\n");
	commitIn(root);
	git(repo, "update-ref", "refs/remotes/origin/fix", git(root, "rev-parse", "HEAD"));
	assert.equal((await run("clean")).removed, root);
});

test("the user's own checkout is never cleaned up", async (t) => {
	const { repo, root, run } = await completed(t, { kind: "folder", paths: ["."] });
	assert.equal(root, repo);
	assert.equal((await run("clean")).error.code, "own-checkout");
	assert.equal(existsSync(join(repo, "a.txt")), true);
});

test("a review that an earlier version still has open is neither ended nor cleaned up", async (t) => {
	const { job, openPi, run } = await review(t);
	// That version records only the process that owns the review: here, this test.
	for (const phase of ["accepted", "active", "completed"]) {
		await writeStatus(job, phase, { sessionId: "saved" });
	}
	const refuses = async () => {
		assert.equal((await run("end")).error?.code, "session-unreachable");
		assert.equal((await run("clean")).error?.code, "job-active");
	};
	await refuses();
	// A Pi with this version comes and goes in the same worktree. The earlier one is still there.
	const pi = await openPi({ launched: false });
	pi.child.kill();
	await pi.exited;
	await refuses();
});

test("a worktree is kept when an ignored folder in it holds another worktree", async (t) => {
	const { repo, root, run } = await completed(t);
	await appendFile(join(repo, ".git", "info", "exclude"), "ignored/\n");
	const other = join(root, "ignored", "other");
	git(repo, "worktree", "add", "-q", "-b", "other", other);
	await writeFile(join(other, "a.txt"), "unsaved\n");
	const { exit, error } = await run("clean");
	assert.deepEqual([exit, error?.code], [1, "checkout-in-use"]);
	assert.equal(await readFile(join(other, "a.txt"), "utf8"), "unsaved\n");
});

test(
	"a removal that Git could not complete says so, and the rest is not opened as the review",
	{ skip: process.getuid() === 0 ? "root can delete read-only folders" : false },
	async (t) => {
		const { repo, root, run } = await completed(t);
		await appendFile(join(repo, ".git", "info", "exclude"), "ignored/\n");
		const locked = join(root, "ignored");
		await mkdir(locked);
		await writeFile(join(locked, "cache"), "");
		await chmod(locked, 0o555);
		let error;
		let reopened;
		try {
			({ error } = await run("clean"));
			reopened = await run("reopen", "--prepare");
		} finally {
			await chmod(locked, 0o755); // so that the test directory can be deleted
		}
		assert.equal(error.code, "worktree-incomplete");
		assert.ok(error.message.includes(root));
		assert.deepEqual(linkedWorktrees(repo), []);
		assert.equal(reopened.error?.code, "checkout-missing");
	},
);
