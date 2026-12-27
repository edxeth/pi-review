import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { loadJob, prepareJob, readStatus, retryJob, verifyJob, writeStatus } from "../lib/jobs.mjs";
import { commit, fakeGitHub, newPath, newRepo, sandbox, sh, write } from "./support/target-repos.mjs";

// Review modes run against the real gh and a local server, like targets-github.test.mjs.
let hasGh = true;
try {
	execFileSync("gh", ["--version"]);
} catch {
	hasGh = false;
}
const needsGh = { skip: hasGh ? false : "gh is not installed" };
const github = await fakeGitHub();
delete process.env.PI_CODING_AGENT_DIR;

const selection = { modelSource: "pi", thinkingSource: "pi", strictThinking: false };
const pr = { kind: "pr", ref: "7" };
const issue = { kind: "issue", ref: "42" };
const rejectsWith = (promise, code) =>
	assert.rejects(promise, (error) => assert.equal(error.code, code, error.stack) ?? true);

/** A clone of github.com/<name> with pull request 7 and issue 42. `push` adds a commit to the pull request. */
function published(name) {
	const server = newRepo("server");
	const base = sh(server, "rev-parse", "HEAD");
	const url = `https://github.com/${name}.git`;
	const root = newPath("clone");
	sh(sandbox, "clone", "-q", server, root);
	sh(root, "remote", "set-url", "origin", url);
	sh(root, "config", `url.${server}.insteadOf`, url);
	sh(server, "checkout", "-q", "-b", "topic");
	const at = `github.com/repos/${name}`;
	const push = (content) => {
		const sha = commit(server, { "topic.txt": content });
		sh(server, "update-ref", "refs/pull/7/head", sha);
		github.routes.set(`${at}/pulls/7`, {
			number: 7,
			title: "Add topic",
			body: "Why",
			state: "open",
			merged: false,
			draft: false,
			html_url: `https://github.com/${name}/pull/7`,
			head: { sha, ref: "topic", label: "acme:topic" },
			base: { sha: base, ref: "main" },
		});
		return sha;
	};
	github.routes.set(at, { full_name: name, default_branch: "main", fork: false });
	github.routes.set(`${at}/issues/7`, { number: 7, pull_request: {} });
	github.routes.set(`${at}/issues/42`, {
		number: 42,
		title: "Crash",
		body: "It fails",
		state: "open",
		comments: 0,
		html_url: `https://github.com/${name}/issues/42`,
		user: { login: "ann" },
		author_association: "NONE",
		created_at: "2026-01-02T03:04:05Z",
	});
	github.routes.set(`${at}/issues/42/timeline?per_page=100`, { pages: [[]] });
	return { root, push };
}

const resultOf = (job) => path.join(path.dirname(job.file), "result-1.json");

/** Finish a review the way managed.ts does. */
async function complete(job, answer) {
	for (const phase of ["accepted", "active"]) {
		await writeStatus(job, phase);
	}
	const { head, base } = job.target;
	writeFileSync(resultOf(job), JSON.stringify({ schema: 1, id: job.id, attempt: 1, head, base, answer }), {
		mode: 0o600,
	});
	await writeStatus(job, "completed");
}

/** A completed review of the first commit, and a second commit. */
async function reviewedOnce(name) {
	const { root, push } = published(name);
	const from = push("one");
	const first = (await prepareJob(root, pr, { selection })).job;
	await complete(first, "PRIVATE finding");
	return { root, from, head: push("two"), first };
}

test("options that contradict each other or the target are refused before anything is stored", async () => {
	const home = process.env.HOME;
	process.env.HOME = newPath("home");
	const outside = newPath("no repository");
	mkdirSync(outside);
	try {
		const accepted = [];
		for (const kind of ["issue", "pr", "branch", "commit", "uncommitted", "folder"]) {
			for (let bits = 0; bits < 64; bits += 1) {
				const values = { followUp: true, since: "abcdef1", full: true, reproduce: true, instructions: "a", extra: "b" };
				const names = Object.keys(values).filter((_, i) => bits & (1 << i));
				const options = { selection, ...Object.fromEntries(names.map((name) => [name, values[name]])) };
				const modes = names.filter((name) => name !== "instructions" && name !== "extra");
				const allowed = { pr: ["followUp", "since", "full"], issue: ["reproduce"] }[kind] ?? [];
				const valid =
					names.length - modes.length < 2 && modes.length < 2 && modes.every((mode) => allowed.includes(mode));
				if (valid) {
					accepted.push([{ kind }, options]);
				} else {
					await rejectsWith(prepareJob(outside, { kind }, options), "invalid-options");
				}
			}
		}
		for (const wrong of [
			{ since: "" },
			{ since: 1_234_567 },
			{ followUp: "yes" },
			{ full: 1 },
			{ instructions: ["a"] },
		]) {
			await rejectsWith(prepareJob(outside, pr, { selection, ...wrong }), "invalid-options");
		}
		assert.equal(existsSync(process.env.HOME), false);
		assert.equal(accepted.length, 6 * 3 + 3 * 3 + 3);
		for (const [request, options] of accepted) {
			await rejectsWith(prepareJob(outside, request, options), "NOT_A_REPOSITORY");
		}
	} finally {
		process.env.HOME = home;
	}
});

test("jobs of earlier versions are found again, under either name of the guidance", async () => {
	const root = newRepo();
	const head = commit(root, { "file.txt": "two\n" });
	const { job } = await prepareJob(root, { kind: "commit", ref: head }, { selection, extra: "security" });
	assert.deepEqual([job.extra, job.instructions], ["security", undefined]);
	// The key as pi-review 0.1.0 stored it: these fields in this order.
	const { commonDir } = job.origin;
	const stored = {
		repository: commonDir,
		target: { kind: "commit", head, base: job.target.base },
		extra: "security",
		secondOpinion: false,
	};
	const key = createHash("sha256").update(JSON.stringify(stored)).digest("hex");
	assert.ok(existsSync(path.join(path.dirname(job.file), "..", "..", "keys", key)));

	const renamed = await prepareJob(root, { kind: "commit", ref: head }, { selection, instructions: "security" });
	assert.deepEqual([renamed.job.id, renamed.reused], [job.id, true]);
});

test("a profile's ID and instructions make a different review, its labels do not", async () => {
	const root = newRepo();
	const request = { kind: "commit", ref: commit(root, { "file.txt": "two\n" }) };
	const prepare = async (profile) => (await prepareJob(root, request, { selection: { ...selection, profile } })).job;
	const quick = { id: "quick", name: "Quick", description: "Short", instructions: "Only bugs" };
	const job = await prepare(quick);
	assert.deepEqual((await loadJob(job.file)).selection.profile, quick);
	assert.equal((await prepare({ ...quick, name: "Fast", description: "Brief" })).id, job.id);
	const others = [
		undefined,
		{ ...quick, id: "other" },
		{ ...quick, instructions: "Only tests" },
		{ id: "quick", name: "Quick" },
	];
	const ids = [job.id];
	for (const other of others) {
		ids.push((await prepare(other)).id);
	}
	assert.equal(new Set(ids).size, 5);
});

test(
	"a follow-up, a range and a full review of one revision are separate jobs that keep their scope",
	needsGh,
	async () => {
		const { root, from, head, first } = await reviewedOnce("acme/modes");
		const prepare = (mode) => prepareJob(root, pr, { selection, ...mode });
		const followUp = await prepare({ followUp: true });
		const since = await prepare({ since: from });
		const plain = await prepare({});
		const full = await prepare({ full: true });
		const jobs = [followUp, since, plain, full].map(({ job }) => job);
		assert.equal(new Set([first.id, ...jobs.map((job) => job.id)]).size, 5);
		assert.deepEqual(
			jobs.map((job) => job.target.head),
			[head, head, head, head],
		);
		assert.deepEqual(jobs[0].followUp, { mode: "follow-up", from, previousId: first.id, report: "PRIVATE finding" });
		assert.deepEqual(
			[jobs[1].followUp.mode, jobs[1].followUp.from, jobs[1].followUp.report],
			["since", from, undefined],
		);
		assert.deepEqual(
			jobs.map((job) => [job.followUp !== undefined, job.full]),
			[
				[true, undefined],
				[true, undefined],
				[false, undefined],
				[false, true],
			],
		);
		assert.ok(!JSON.stringify([await readStatus(jobs[0]), followUp.launch]).includes("PRIVATE"));

		for (const [mode, job] of [
			[{ followUp: true }, jobs[0]],
			[{ since: from }, jobs[1]],
			[{}, jobs[2]],
			[{ full: true }, jobs[3]],
		]) {
			await verifyJob(job);
			const repeated = await prepare(mode);
			assert.deepEqual([repeated.job.id, repeated.reused], [job.id, true]);
		}
	},
);

test("a full review is fresh after a launch, and simultaneous requests prepare it once", needsGh, async () => {
	const { root, push } = published("acme/fresh");
	push("one");
	const options = { selection, full: true };
	const old = (await prepareJob(root, pr, options)).job;
	await complete(old, "Fine");
	const results = await Promise.allSettled(Array.from({ length: 4 }, () => prepareJob(root, pr, options)));
	const prepared = results.flatMap(({ value }) => value ?? []);
	assert.equal(prepared.filter(({ reused }) => !reused).length, 1);
	assert.equal(new Set(prepared.map(({ job }) => job.id)).size, 1);
	assert.notEqual(prepared[0].job.id, old.id);
	for (const { reason } of results) {
		if (reason) {
			assert.equal(reason.code, "job-preparing");
		}
	}
	assert.equal((await readStatus(old)).phase, "completed");
});

test("a retry reopens the unfinished job of its own mode", needsGh, async () => {
	const { root, from } = await reviewedOnce("acme/retry");
	for (const [request, mode] of [
		[pr, { followUp: true }],
		[pr, { since: from }],
		[pr, { full: true }],
		[issue, { reproduce: true }],
	]) {
		const { job } = await prepareJob(root, request, { selection, ...mode });
		await writeStatus(job, "launched");
		await writeStatus(job, "failed", { code: "startup-timeout" });
		const plain = (await prepareJob(root, request, { selection })).job;
		const retried = await prepareJob(root, request, { selection, ...mode, retry: true });
		const { phase, attempt } = await readStatus(job);
		assert.deepEqual([retried.job, retried.reused, phase, attempt], [job, true, "prepared", 2], JSON.stringify(mode));
		assert.notEqual(plain.id, job.id);
		assert.equal((await readStatus(plain)).attempt, 1);
	}
});

test("reproduction is recorded only for the job that asked for it", needsGh, async () => {
	const { root } = published("acme/reproduce");
	const plain = (await prepareJob(root, issue, { selection, reproduce: false })).job;
	const { job } = await prepareJob(root, issue, { selection, reproduce: true });
	assert.notEqual(job.id, plain.id);
	assert.deepEqual([(await loadJob(job.file)).reproduce, plain.reproduce], [true, undefined]);
});

test(
	"without its earlier report a follow-up cannot be launched or retried, but its conversation can be reopened",
	needsGh,
	async () => {
		const { root, first } = await reviewedOnce("acme/baseline");
		const { job } = await prepareJob(root, pr, { selection, followUp: true });
		await writeStatus(job, "failed");
		const report = readFileSync(resultOf(first), "utf8");
		rmSync(resultOf(first));
		await rejectsWith(verifyJob(job), "follow-up-unavailable");
		await rejectsWith(retryJob(job), "follow-up-unavailable");
		assert.equal((await readStatus(job)).phase, "failed");
		await verifyJob(job, { resume: true });

		// Reopening skips no other check. A resumed session accepts "checkout-changed", so that must not hide an altered report.
		write(job.checkout.root, { "topic.txt": "edited" });
		await rejectsWith(verifyJob(job, { resume: true }), "checkout-changed");
		mkdirSync(path.join(job.launchDir, ".pi"));
		await rejectsWith(verifyJob(job, { resume: true }), "unsafe-location");
		writeFileSync(resultOf(first), report.replace("PRIVATE", "ALTERED"), { mode: 0o600 });
		await rejectsWith(verifyJob(job, { resume: true }), "follow-up-unreliable");
	},
);

test("a stored follow-up with an altered scope is refused", needsGh, async () => {
	const { root, from } = await reviewedOnce("acme/altered");
	const { job } = await prepareJob(root, pr, { selection, followUp: true });
	const { followUp } = JSON.parse(readFileSync(job.file, "utf8"));
	for (const change of [
		{ followUp: null },
		{ followUp: { ...followUp, mode: "full" } },
		{ followUp: { ...followUp, from: "main" } },
		{ followUp: { ...followUp, previousId: "../x" } },
		{ followUp: { ...followUp, report: " " } },
		{ followUp: { mode: "follow-up", from } },
		{ followUp: { mode: "since", from, report: "text" } },
		{ full: true },
		{ reproduce: true },
	]) {
		writeFileSync(job.file, JSON.stringify({ ...job, ...change }));
		await rejectsWith(loadJob(job.file), "job-invalid");
	}
});
