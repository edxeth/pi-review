import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	isUntrustedWorktree,
	launchFor,
	loadJob,
	prepareJob,
	readStatus,
	retryJob,
	verifyJob,
	writeStatus,
} from "../src/jobs/jobs.mjs";

// The user's own Git configuration must not change the results.
for (const name of Object.keys(process.env)) {
	if (name.startsWith("GIT_")) {
		delete process.env[name];
	}
}
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

const worker = fileURLToPath(new URL("./support/jobs-worker.mjs", import.meta.url));
const selection = { modelSource: "pi", thinkingSource: "pi", strictThinking: false };
const options = { selection };

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function makeRepository(root) {
	await mkdir(root, { recursive: true });
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Test");
	git(root, "config", "user.email", "test@example.invalid");
	await writeFile(join(root, "a.txt"), "one\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "one");
	git(root, "switch", "-qc", "feature");
	await writeFile(join(root, "a.txt"), "two\n");
	git(root, "commit", "-qam", "two");
	git(root, "switch", "-q", "main");
}

/** A repository with a "feature" branch, and an agent directory of its own. Paths have spaces and non-ASCII letters. */
async function setup(t) {
	const base = await realpath(await mkdtemp(join(tmpdir(), "pi review jöbs ")));
	const before = process.env.PI_CODING_AGENT_DIR;
	const previousHome = process.env.HOME;
	process.env.HOME = base;
	const agentDir = join(base, "agent dir");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(async () => {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}
		if (before === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = before;
		}
		await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});
	const repo = join(base, "my repo");
	await makeRepository(repo);
	return { base, agentDir, repo, feature: { kind: "branch", ref: "feature", base: "main" } };
}

/** Everything in the user's checkout that a review must leave alone. */
const stateOf = (repo) => [
	git(repo, "status", "--porcelain=v2", "--branch"),
	git(repo, "diff"),
	git(repo, "diff", "--cached"),
];

const linkedWorktrees = (repo) =>
	Array.from(git(repo, "worktree", "list", "--porcelain").matchAll(/^worktree (.+)/gm), ([, path]) => path).slice(1);

function runWorker(operation, { stop, agentDir = process.env.PI_CODING_AGENT_DIR } = {}) {
	const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
	return new Promise((resolve) => {
		const args = [worker, JSON.stringify(operation), ...(stop ? [String(stop)] : [])];
		execFile(process.execPath, args, { env }, (error, stdout) =>
			resolve(stdout ? JSON.parse(stdout) : { killed: error?.signal }),
		);
	});
}

const rejectsWith = (promise, code) => assert.rejects(promise, (error) => assert.equal(error.code, code) ?? true);

test("a branch review gets its own worktree at the pinned revision and leaves the user's checkout alone", async (t) => {
	const { repo, agentDir, feature } = await setup(t);
	await writeFile(join(repo, "a.txt"), "staged\n");
	git(repo, "add", ".");
	await writeFile(join(repo, "a.txt"), "unstaged\n");
	await writeFile(join(repo, "new.txt"), "untracked\n");
	const before = stateOf(repo);

	const { job, reused } = await prepareJob(repo, feature, { ...options, extra: "look at tests" });

	assert.deepEqual(stateOf(repo), before);
	assert.equal(reused, false);
	assert.equal(git(job.checkout.root, "rev-parse", "HEAD"), git(repo, "rev-parse", "feature"));
	assert.equal(git(job.checkout.root, "branch", "--show-current"), job.checkout.branch);
	assert.equal(git(job.checkout.root, "status", "--porcelain"), "");
	assert.ok(job.file.startsWith(join(process.env.HOME, ".local", "state", "pi-review") + "/"));
	assert.equal(existsSync(join(agentDir, "pi-review")), false);
	assert.deepEqual(await loadJob(job.file), job);
	assert.equal((await readStatus(job)).phase, "prepared");
	await verifyJob(job);
});

test("an existing legacy registry continues to protect the worktrees it records", async (t) => {
	const { repo, agentDir, feature } = await setup(t);
	const legacy = join(agentDir, "pi-review");
	await mkdir(join(legacy, "jobs", "prior-job"), { recursive: true });
	const { job } = await prepareJob(repo, feature, options);
	assert.ok(job.file.startsWith(join(legacy, "jobs") + "/"));
	assert.equal(await isUntrustedWorktree(job.checkout.root), true);
	assert.deepEqual(await loadJob(job.file), job);
});

test("a symlinked legacy registry still guards its checkout and permits opening a stored job", async (t) => {
	const { repo, base, agentDir, feature } = await setup(t);
	const legacy = join(base, "private registry");
	await mkdir(join(legacy, "jobs", "prior-job"), { recursive: true });
	await mkdir(agentDir);
	await symlink(legacy, join(agentDir, "pi-review"));
	const { job } = await prepareJob(repo, feature, options);
	assert.equal(await isUntrustedWorktree(job.checkout.root), true);
	assert.deepEqual(await loadJob(job.file), job);
});

test("a fresh launcher finds the same job and trust state across directory aliases and state overrides", async (t) => {
	const { repo, base, agentDir, feature } = await setup(t);
	await mkdir(agentDir);
	const alias = join(base, "alias");
	await symlink(agentDir, alias);
	const { job } = await prepareJob(repo, feature, options);
	const originalState = process.env.XDG_STATE_HOME;
	try {
		process.env.PI_CODING_AGENT_DIR = alias;
		process.env.XDG_STATE_HOME = join(base, "not inherited");
		assert.equal(await isUntrustedWorktree(job.checkout.root), true);
		assert.deepEqual(await loadJob(job.file), job);
		await mkdir(join(agentDir, "pi-review", "jobs", "legacy"), { recursive: true });
		assert.equal(await isUntrustedWorktree(job.checkout.root), true);
		assert.deepEqual(await loadJob(job.file), job);
	} finally {
		if (originalState === undefined) {
			delete process.env.XDG_STATE_HOME;
		} else {
			process.env.XDG_STATE_HOME = originalState;
		}
	}
});

test("a review starts Pi in its worktree with Pi's normal startup", async (t) => {
	const { repo, agentDir, feature } = await setup(t);
	const { job, launch } = await prepareJob(repo, feature, options);
	assert.deepEqual(launch, {
		executable: "pi",
		argv: ["--review-job", job.file, "--session-dir", job.sessionDir, "--agent-dir", agentDir],
		cwd: job.checkout.root,
		title: "Branch feature · my repo",
		jobFile: job.file,
	});
	assert.ok(!job.sessionDir.startsWith(job.checkout.root));
});

test("a job stored by version 0.1.0 opens in its worktree with Pi's normal startup", async (t) => {
	const { repo, feature } = await setup(t);
	const { job, launch } = await prepareJob(repo, feature, options);
	await writeFile(job.file, JSON.stringify({ ...job, isolated: true, launchDir: join(dirname(job.file), "cwd") }));
	const stored = await loadJob(job.file);
	await verifyJob(stored);
	assert.deepEqual(await launchFor(stored), launch);
});

test("a repeated request reuses its job; another revision or configuration does not", async (t) => {
	const { repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	await mkdir(join(repo, "sub"));
	const repeated = await prepareJob(join(repo, "sub"), { ...feature, ref: "refs/heads/feature" }, options);
	assert.deepEqual([repeated.job.id, repeated.reused], [job.id, true]);

	const thinking = await prepareJob(repo, feature, { selection: { ...selection, thinking: "high" } });
	const guided = await prepareJob(repo, feature, { ...options, extra: "security" });
	git(repo, "branch", "-f", "feature", git(repo, "commit-tree", "-p", "feature", "-m", "three", "feature^{tree}"));
	const moved = await prepareJob(repo, feature, options);
	assert.equal(new Set([job.id, thinking.job.id, guided.job.id, moved.job.id]).size, 4);
	assert.equal(moved.job.checkout.head, git(repo, "rev-parse", "feature"));
	assert.equal(git(job.checkout.root, "rev-parse", "HEAD"), job.checkout.head);
	assert.equal(linkedWorktrees(repo).length, 4);
});

test("simultaneous requests for one target prepare it once", async (t) => {
	const { repo, feature } = await setup(t);
	const spellings = ["feature", "refs/heads/feature", "heads/feature"];
	const results = await Promise.all(
		Array.from({ length: 9 }, (_, i) => runWorker({ prepare: [repo, { ...feature, ref: spellings[i % 3] }, options] })),
	);
	const created = results.filter((result) => result.reused === false);
	assert.equal(created.length, 1);
	for (const result of results) {
		if (result.id) {
			assert.equal(result.id, created[0].id);
		} else {
			assert.equal(result.code, "job-preparing");
		}
	}
	assert.equal(linkedWorktrees(repo).length, 1);
});

test("a batch of different targets can be prepared at the same time", async (t) => {
	const { repo } = await setup(t);
	const commits = [];
	for (let i = 0; i < 8; i += 1) {
		git(repo, "commit", "-q", "--allow-empty", "-m", `change ${i}`);
		commits.push(git(repo, "rev-parse", "HEAD"));
	}
	const jobs = await Promise.all(commits.map((ref) => prepareJob(repo, { kind: "commit", ref }, options)));
	assert.deepEqual(
		jobs.map(({ job }) => git(job.checkout.root, "rev-parse", "HEAD")),
		commits,
	);
});

test("preparation recovers from a crash at every step", async (t) => {
	const { base, repo: template, feature } = await setup(t);
	const start = async (name) => {
		const repo = join(base, name);
		await cp(template, repo, { recursive: true });
		return { repo, agentDir: join(base, `agent ${name}`), prepare: [repo, feature, options] };
	};
	const { prepare, agentDir } = await start("count");
	const { steps } = await runWorker({ prepare }, { agentDir });
	assert.ok(steps > 10);

	const crashAt = async (stop) => {
		const where = `crash at step ${stop} of ${steps}`;
		const { repo, agentDir, prepare } = await start(`crash ${stop}`);
		const before = stateOf(repo);
		assert.deepEqual(await runWorker({ prepare }, { agentDir, stop }), { killed: "SIGKILL" });
		const left = linkedWorktrees(repo);
		const { untrusted } = await runWorker({ untrusted: left }, { agentDir });
		assert.deepEqual(
			untrusted,
			left.map(() => true),
			where,
		);

		const next = await runWorker({ prepare }, { agentDir });

		assert.equal(next.phase, "prepared", where);
		assert.deepEqual(stateOf(repo), before, where);
		const now = linkedWorktrees(repo);
		assert.ok(left.every((path) => now.includes(path)) && now.length <= 2, where);
		const again = await runWorker({ prepare }, { agentDir });
		assert.deepEqual([again.id, again.reused], [next.id, true], where);
		// The last step but one is just before the job is marked as prepared: its worktree is complete and must be used.
		if (stop === steps - 1) {
			assert.deepEqual([next.reused, now], [true, left], where);
		}
	};
	for (let first = 1; first <= steps; first += 8) {
		const stops = Array.from({ length: Math.min(8, steps - first + 1) }, (_, i) => first + i);
		await Promise.all(stops.map(crashAt));
	}
});

test("only one of several launchers may start a job, and only one Pi process may accept it", async (t) => {
	const { repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	const claims = await Promise.all(Array.from({ length: 6 }, () => runWorker({ status: [job, "launched"] })));
	assert.equal(claims.filter((claim) => claim.ok).length, 1);
	assert.ok(claims.every((claim) => claim.ok || claim.code === "invalid-transition"));

	await writeStatus(job, "accepted", { model: "example/model" });
	assert.equal((await runWorker({ status: [job, "accepted"] })).code, "job-active");
	assert.equal((await runWorker({ status: [job, "failed"] })).code, "job-active");
	await rejectsWith(writeStatus(job, "completed"), "invalid-transition");
	await writeStatus(job, "active");
	await writeStatus(job, "completed");
	assert.deepEqual((await readStatus(job)).detail, { model: "example/model" });
});

test("a Pi process that starts after the launch was given up cannot take the job", async (t) => {
	const { repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	await writeStatus(job, "launched");
	await writeStatus(job, "failed", { code: "startup-timeout" });
	await rejectsWith(writeStatus(job, "accepted"), "invalid-transition");
	assert.deepEqual((await readStatus(job)).detail, { code: "startup-timeout" });
});

test("a job whose Pi process has ended can be resumed or retried, a running one cannot", async (t) => {
	const { repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	// The worker accepts the job and exits, like a Pi process that was killed.
	assert.equal((await runWorker({ status: [job, "accepted"] })).ok, true);
	assert.equal((await readStatus(job)).phase, "interrupted", "do not present a dead process as a running review");
	await writeStatus(job, "active");
	await rejectsWith(prepareJob(repo, feature, { ...options, retry: true }), "job-active");
	await writeStatus(job, "failed", { code: "provider-error" });

	const plain = await prepareJob(repo, feature, options);
	assert.deepEqual([plain.job.id, plain.reused, (await readStatus(job)).phase], [job.id, true, "failed"]);
	await rejectsWith(writeStatus(job, "launched"), "invalid-transition");

	const retried = await prepareJob(repo, feature, { ...options, retry: true });
	assert.deepEqual([retried.job.id, retried.reused], [job.id, true]);
	const { phase, attempt, detail } = await readStatus(job);
	assert.deepEqual({ phase, attempt, detail }, { phase: "prepared", attempt: 2, detail: {} });
	await writeStatus(job, "launched");
});

test("a retry of a review that left files behind gets a new worktree and keeps the old one", async (t) => {
	const { repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	await writeStatus(job, "failed", { code: "provider-error" });
	const edited = join(job.checkout.root, "a.txt");
	const report = join(job.checkout.root, "coverage", "out.txt");
	await writeFile(edited, "unfinished work\n");
	await mkdir(dirname(report));
	await writeFile(report, "coverage\n");
	await rejectsWith(retryJob(job), "checkout-changed");

	const next = await prepareJob(repo, feature, { ...options, retry: true });
	assert.deepEqual([next.reused, (await readStatus(next.job)).phase], [false, "prepared"]);
	assert.notEqual(next.job.checkout.root, job.checkout.root);
	assert.equal(next.job.target.head, job.target.head);
	await verifyJob(next.job);
	assert.deepEqual(
		[await readFile(edited, "utf8"), await readFile(report, "utf8")],
		["unfinished work\n", "coverage\n"],
	);
	assert.equal((await readStatus(job)).phase, "failed");
	const again = await prepareJob(repo, feature, { ...options, retry: true });
	assert.deepEqual([again.job.id, again.reused], [next.job.id, true]);
});

test("a retry never resets a completed review", async (t) => {
	const { repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	for (const phase of ["accepted", "active", "completed"]) {
		await writeStatus(job, phase);
	}
	const { reused } = await prepareJob(repo, feature, { ...options, retry: true });
	assert.deepEqual([reused, (await readStatus(job)).phase], [true, "completed"]);
	for (const phase of ["accepted", "active", "failed", "interrupted"]) {
		await rejectsWith(writeStatus(job, phase), "invalid-transition");
	}
});

test("a second opinion is a separate job, but not twice before it is launched", async (t) => {
	const { repo, feature } = await setup(t);
	const first = await prepareJob(repo, feature, options);
	const second = await prepareJob(repo, feature, { ...options, secondOpinion: true });
	const repeated = await prepareJob(repo, feature, { ...options, secondOpinion: true });
	await writeStatus(second.job, "launched");
	const third = await prepareJob(repo, feature, { ...options, secondOpinion: true });
	assert.equal(repeated.job.id, second.job.id);
	assert.equal(new Set([first.job.id, second.job.id, third.job.id]).size, 3);
	assert.equal((await prepareJob(repo, feature, options)).job.id, first.job.id);
});

test("work in a prepared worktree is kept and stops its reuse", async (t) => {
	const { repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	const file = join(job.checkout.root, "notes.txt");
	await writeFile(file, "my work\n");
	await rejectsWith(verifyJob(job), "checkout-changed");
	await rejectsWith(prepareJob(repo, feature, options), "checkout-changed");
	assert.equal(await readFile(file, "utf8"), "my work\n");

	git(job.checkout.root, "add", ".");
	git(job.checkout.root, "commit", "-qm", "mine");
	await rejectsWith(verifyJob(job), "checkout-moved");
});

test("a job whose worktree the user removed is replaced and its branch kept", async (t) => {
	const { repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	git(repo, "worktree", "remove", job.checkout.root);
	await rejectsWith(verifyJob(job), "checkout-missing");
	const next = await prepareJob(repo, feature, options);
	assert.deepEqual([next.reused, next.job.id === job.id], [false, false]);
	assert.equal(git(repo, "rev-parse", job.checkout.branch), job.checkout.head);
});

test("local changes are reviewed in place with the user's normal Pi startup", async (t) => {
	const { repo } = await setup(t);
	await writeFile(join(repo, "a.txt"), "staged\n");
	git(repo, "add", ".");
	await writeFile(join(repo, "b.txt"), "untracked\n");
	const before = stateOf(repo);
	const { job, launch } = await prepareJob(repo, { kind: "uncommitted" }, options);
	assert.deepEqual(stateOf(repo), before);
	assert.equal(linkedWorktrees(repo).length, 0);
	assert.equal(job.checkout.root, repo);
	assert.equal(launch.cwd, repo);

	await writeFile(join(repo, "b.txt"), "changed\n");
	await rejectsWith(verifyJob(job), "checkout-changed");
	assert.notEqual((await prepareJob(repo, { kind: "uncommitted" }, options)).job.id, job.id);
});

test("changes made in a review worktree can be reviewed there", async (t) => {
	const { repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	await writeFile(join(job.checkout.root, "a.txt"), "changed\n");
	for (const request of [{ kind: "uncommitted" }, { kind: "folder", paths: ["."] }]) {
		const local = await prepareJob(job.checkout.root, request, options);
		assert.equal(local.launch.cwd, job.checkout.root);
	}
	assert.equal(await readFile(join(job.checkout.root, "a.txt"), "utf8"), "changed\n");
});

test("a prepared worktree stays untrusted in subdirectories and after a move or copy", async (t) => {
	const { base, repo, feature } = await setup(t);
	assert.equal(await isUntrustedWorktree(repo), false);
	const { job } = await prepareJob(repo, feature, options);
	const nested = join(job.checkout.root, "deep", "er");
	await mkdir(nested, { recursive: true });
	await symlink(nested, join(base, "link"));
	await cp(job.checkout.root, join(base, "copy"), { recursive: true });
	assert.equal(await isUntrustedWorktree(nested), true);
	assert.equal(await isUntrustedWorktree(join(base, "link")), true);
	assert.equal(await isUntrustedWorktree(join(base, "copy")), true);
	git(repo, "worktree", "move", job.checkout.root, join(base, "moved"));
	assert.equal(await isUntrustedWorktree(join(base, "moved", "deep")), true);
	assert.equal(await isUntrustedWorktree(repo), false);
});

test("a job file is refused when it is elsewhere, linked or altered", async (t) => {
	const { base, repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	const outside = join(base, "jobs", job.id, "job.json");
	await mkdir(dirname(outside), { recursive: true });
	await cp(job.file, outside);
	await rejectsWith(loadJob(outside), "job-invalid");
	await rejectsWith(loadJob("job.json"), "job-invalid");

	const text = await readFile(job.file, "utf8");
	const altered = {
		"job-version": [{ schema: 2 }],
		"job-invalid": [
			{ sessionDir: base },
			{ id: "00000000-0000-4000-8000-000000000000" },
			{ file: outside },
			{ checkout: { ...job.checkout, commonDir: base } },
			{ target: { ...job.target, head: "0".repeat(40) } },
			{ selection: {} },
			{ selection: { ...selection, profile: { id: "quick", name: 1 } } },
			{ instructions: 1 },
			{ instructions: "new", extra: "old" },
			{ full: true },
			{ reproduce: "yes" },
			{ followUp: { mode: "since", from: job.target.head } },
		],
	};
	for (const [code, changes] of Object.entries(altered)) {
		for (const change of changes) {
			await writeFile(job.file, JSON.stringify({ ...job, ...change }));
			await rejectsWith(loadJob(job.file), code);
		}
	}
	await writeFile(job.file, text.slice(0, 40));
	await rejectsWith(loadJob(job.file), "job-invalid");

	await rename(outside, join(base, "job.json"));
	await rm(job.file);
	await rejectsWith(loadJob(job.file), "job-not-found");
	await symlink(join(base, "job.json"), job.file);
	await rejectsWith(loadJob(job.file), "job-invalid");
});

test("worktrees stay inside the chosen root and never in the user's checkout", async (t) => {
	const { base, repo, feature } = await setup(t);
	await rejectsWith(prepareJob(repo, feature, { ...options, worktreeRoot: "trees" }), "invalid-options");
	await rejectsWith(prepareJob(repo, feature, { ...options, worktreeRoot: join(repo, "trees") }), "unsafe-location");
	await symlink(repo, join(base, "sneaky"));
	await rejectsWith(
		prepareJob(repo, feature, { ...options, worktreeRoot: join(base, "sneaky", "trees") }),
		"unsafe-location",
	);
	assert.equal(existsSync(join(repo, "trees")), false);

	const worktreeRoot = join(base, "trees");
	const other = join(base, "elsewhere", "my repo");
	await makeRepository(other);
	const roots = [];
	for (const ref of ["feature", "x/../../y".replaceAll("..", "-"), "ünï/código", "-".padEnd(180, "long")]) {
		if (ref !== "feature") {
			git(repo, "update-ref", `refs/heads/${ref}`, "feature");
		}
		roots.push(
			(await prepareJob(repo, { ...feature, ref: `refs/heads/${ref}` }, { ...options, worktreeRoot, extra: ref })).job
				.checkout.root,
		);
	}
	roots.push((await prepareJob(other, feature, { ...options, worktreeRoot })).job.checkout.root);
	assert.deepEqual(
		roots.map(dirname),
		roots.map(() => join(worktreeRoot, "my-repo")),
	);
	assert.equal(new Set(roots).size, roots.length);
});

test("a worktree has a short readable path, and a used name is never given to another review", async (t) => {
	const { base, repo, feature } = await setup(t);
	const place = join(base, ".local", "state", "pi-review", "worktrees", "my-repo");
	const { job } = await prepareJob(repo, feature, options);
	assert.deepEqual([job.checkout.root, job.checkout.branch], [join(place, "branch-feature"), "review-branch-feature"]);
	// A repeated request reuses the review and must not use up a name.
	await prepareJob(repo, { ...feature, ref: "refs/heads/feature" }, options);
	const second = await prepareJob(repo, feature, { ...options, secondOpinion: true });
	assert.equal(second.job.checkout.root, join(place, "branch-feature-2"));

	git(repo, "worktree", "remove", second.job.checkout.root);
	git(repo, "branch", "-D", second.job.checkout.branch);
	git(repo, "branch", "review-branch-feature-3");
	await mkdir(join(place, "branch-feature-4"));
	const next = await prepareJob(repo, feature, { ...options, extra: "again" });
	assert.equal(next.job.checkout.root, join(place, "branch-feature-5"));

	// Another agent directory shares the default root, but not the job registry.
	git(repo, "worktree", "remove", job.checkout.root);
	git(repo, "branch", "-D", job.checkout.branch);
	process.env.PI_CODING_AGENT_DIR = join(base, "second agent");
	assert.equal((await prepareJob(repo, feature, options)).job.checkout.root, join(place, "branch-feature-6"));
});

test("a failed preparation reports its reason and does not block the next one", async (t) => {
	const { repo, feature } = await setup(t);
	await assert.rejects(prepareJob(repo, { ...feature, ref: "missing" }, options));
	await rejectsWith(prepareJob(repo, { kind: "wiki" }, options), "invalid-request");
	git(repo, "branch", "missing", "feature");
	assert.equal((await prepareJob(repo, { ...feature, ref: "missing" }, options)).reused, false);
});

test("status detail refuses values that could carry session content", async (t) => {
	const { repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	for (const detail of [{ messages: [] }, { text: "x".repeat(1025) }, { nested: {} }, "text", null]) {
		await rejectsWith(writeStatus(job, "launched", detail), "invalid-status");
	}
	assert.equal((await readStatus(job)).phase, "prepared");
});

test("the launch command follows Pi's default agent directory without an override", async (t) => {
	const { repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	delete process.env.PI_CODING_AGENT_DIR;
	assert.ok(!(await launchFor(job)).argv.includes("--agent-dir"));
});

test("a launch title has no terminal control characters", async (t) => {
	const { repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	const { title } = await launchFor({ ...job, target: { kind: "folder", paths: ["a\u001b]0;x\u0007\u202eb"] } });
	assert.equal(title, "Folder a]0;xb · my repo");
});
