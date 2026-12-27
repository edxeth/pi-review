import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { listCheckpoints, resolveFollowUp, verifyFollowUp } from "../lib/follow-up.mjs";
import { advance, commitJob, createJob, lastStatus, openState, pathsOf, writeStatus } from "../lib/jobs-state.mjs";
import { identify } from "../lib/targets.mjs";
import { commit, fakeGitHub, newPath, newRepo, sandbox, sh } from "./support/target-repos.mjs";

delete process.env.PI_CODING_AGENT_DIR;

const rejectsWith = (promise, code) =>
	assert.rejects(promise, (error) => {
		assert.equal(error.code, code, error.stack);
		if (/^follow-up-|^invalid-since/.test(code)) {
			assert.match(error.message, /--full/, "the message names the remedy");
		}
		return true;
	});

/** A repository with a pull request branch "topic" of one commit, checked out. */
function pullRequest() {
	const root = newRepo();
	const start = sh(root, "rev-parse", "HEAD");
	sh(root, "switch", "-qc", "topic");
	return { root, start, first: commit(root, { "topic.txt": "1" }) };
}

/** Pull request 7 at the current branches, as resolveTarget pins it. */
async function targetOf(root, changes = {}) {
	return {
		kind: "pr",
		head: sh(root, "rev-parse", "topic"),
		base: sh(root, "rev-parse", "main"),
		mergeBase: sh(root, "merge-base", "main", "topic"),
		repo: "github.com/acme/widget",
		number: 7,
		title: "Private title",
		baseRef: "refs/heads/main",
		commonDir: (await identify(root)).commonDir,
		notices: [],
		...changes,
	};
}

let clock = 0;
/** Store a review as prepareJob and managed.ts do. */
async function review(root, target, { followUp, report = "[P1] Finding", phase = "completed" } = {}) {
	const state = await openState();
	const id = await createJob(state);
	const { file, sessionDir, launchDir } = pathsOf(state, id);
	const origin = await identify(root);
	const job = await commitJob(state, {
		schema: 1,
		id,
		file,
		createdAt: new Date(Date.UTC(2026, 0, 1) + 1000 * clock++).toISOString(),
		origin,
		request: { kind: target.kind, ref: String(target.number) },
		target,
		checkout: { ...origin, root: newPath("worktree"), head: target.head, branch: "pi-review-x" },
		snapshot: "v1-x",
		selection: { modelSource: "pi", thinkingSource: "pi", strictThinking: false, model: "example/selected" },
		...(followUp && { followUp }),
		isolated: true,
		sessionDir,
		launchDir,
	});
	for (const next of ["fetched", "prepared"]) {
		await advance(state, id, await lastStatus(state, id), next);
	}
	await writeStatus(job, "accepted");
	await writeStatus(job, "active");
	const resultFile = path.join(path.dirname(file), "result-1.json");
	const result = { schema: 1, id, attempt: 1, head: target.head, base: target.base, answer: report };
	await writeFile(resultFile, JSON.stringify(result), { mode: 0o600 });
	await writeStatus(job, phase, { replyModel: "example/answered" });
	return { job, result, resultFile };
}

test("a follow-up continues from the newest completed review of the same pull request", async () => {
	const { root, first } = pullRequest();
	const target = await targetOf(root);
	await review(root, target, { report: "older" });
	const { job } = await review(root, target, { report: "newest" });
	await review(root, target, { report: "unfinished", phase: "failed" });
	await review(root, { ...target, number: 8 }, { report: "other number" });
	await review(root, { ...target, repo: "github.com/fork/widget" }, { report: "other repository" });
	await review(root, target, { report: "partial", followUp: { mode: "since", from: target.mergeBase } });
	const clone = newPath("clone");
	sh(sandbox, "clone", "-q", root, clone);
	await review(clone, { ...target, commonDir: (await identify(clone)).commonDir }, { report: "other clone" });

	commit(root, { "topic.txt": "2" });
	sh(root, "switch", "-q", "main");
	commit(root, { "main.txt": "the base branch moves on" });
	assert.deepEqual(await resolveFollowUp(root, await targetOf(root), { followUp: true }), {
		mode: "follow-up",
		from: first,
		previousId: job.id,
		report: "newest",
	});
});

test("a pull request without a completed review of its whole range has nothing to follow up", async () => {
	const { root } = pullRequest();
	const target = await targetOf(root);
	await rejectsWith(resolveFollowUp(root, target, { followUp: true }), "follow-up-unavailable");
	await review(root, target, { followUp: { mode: "since", from: target.mergeBase } });
	await rejectsWith(resolveFollowUp(root, target, { followUp: true }), "follow-up-unavailable");
});

test("a report that cannot be trusted is refused, not replaced by an older one", async () => {
	const { root, start } = pullRequest();
	const target = await targetOf(root);
	await review(root, target, { report: "older" });
	const { result, resultFile } = await review(root, target);
	const refused = () => rejectsWith(resolveFollowUp(root, target, { followUp: true }), "follow-up-unavailable");
	const other = "00000000-0000-4000-8000-000000000000";
	for (const change of [
		{ schema: 2 },
		{ id: other },
		{ attempt: 2 },
		{ head: start },
		{ base: target.head },
		{ answer: " \n" },
		{ answer: 1 },
	]) {
		await writeFile(resultFile, JSON.stringify({ ...result, ...change }));
		await refused();
	}
	await writeFile(resultFile, "{");
	await refused();
	await writeFile(resultFile, JSON.stringify(result));
	await chmod(resultFile, 0o620);
	await refused();
	await chmod(resultFile, 0o600);
	assert.equal((await resolveFollowUp(root, target, { followUp: true })).report, result.answer);

	const moved = newPath("result");
	await rename(resultFile, moved);
	await refused();
	await symlink(moved, resultFile);
	await refused();
});

test("a rewritten branch or a changed base is refused", async () => {
	const { root, start } = pullRequest();
	await review(root, await targetOf(root));
	const refused = async (changes) =>
		rejectsWith(resolveFollowUp(root, await targetOf(root, changes), { followUp: true }), "follow-up-unreliable");

	await refused({ baseRef: "refs/heads/release" });
	await refused({ mergeBase: undefined });
	await refused({ head: "0".repeat(40) });

	sh(root, "switch", "-q", "main");
	commit(root, { "main.txt": "m" });
	sh(root, "switch", "-q", "topic");
	sh(root, "merge", "-q", "--no-edit", "main");
	await refused();

	// The base branch absorbs a reviewed commit: the difference would be clean, but the earlier report had another scope.
	sh(root, "reset", "-q", "--hard", "HEAD^1");
	commit(root, { "topic.txt": "2" });
	sh(root, "branch", "-f", "main", "topic~1");
	await refused();

	sh(root, "branch", "-f", "main", start);
	sh(root, "reset", "-q", "--hard", start);
	commit(root, { "topic.txt": "amended" });
	await refused();
});

test("an unchanged head is checked once more, and a repeated request keeps the same baseline", async () => {
	const { root, first } = pullRequest();
	const target = await targetOf(root);
	const full = await review(root, target, { report: "open finding" });
	const followUp = await resolveFollowUp(root, target, { followUp: true });
	assert.deepEqual(followUp, { mode: "follow-up", from: first, previousId: full.job.id, report: "open finding" });

	const second = await review(root, target, { followUp, report: "still open" });
	assert.deepEqual(await resolveFollowUp(root, target, { followUp: true }), followUp);

	sh(root, "switch", "-q", "main");
	commit(root, { "main.txt": "m" });
	assert.deepEqual(await resolveFollowUp(root, await targetOf(root), { followUp: true }), {
		mode: "follow-up",
		from: first,
		previousId: second.job.id,
		report: "still open",
	});
});

test("--since accepts exactly the commits between which only the pull request changed", async () => {
	const root = newRepo();
	const at = { root: sh(root, "rev-parse", "HEAD") };
	const add = (name) => (at[name] = commit(root, { [name]: name }, name));
	// root - start - main          The merge base is start.
	//    \       \
	//     old     a - b - merge - head
	//       \__________/
	sh(root, "switch", "-qc", "side");
	add("old");
	sh(root, "switch", "-q", "main");
	add("start");
	sh(root, "switch", "-qc", "topic");
	add("a");
	add("b");
	sh(root, "merge", "-q", "--no-edit", "side");
	at.merge = sh(root, "rev-parse", "HEAD");
	add("head");
	sh(root, "switch", "-q", "main");
	add("main");
	const target = await targetOf(root);
	assert.equal(target.mergeBase, at.start);

	const accepted = [];
	for (const [name, since] of Object.entries(at)) {
		try {
			assert.deepEqual(await resolveFollowUp(root, target, { since }), { mode: "since", from: since });
			accepted.push(name);
		} catch (error) {
			assert.equal(error.code, "invalid-since", error.stack);
		}
	}
	assert.deepEqual(accepted.sort(), ["a", "b", "merge", "start"]);
});

test("--since takes a commit SHA, not another name or an ambiguous one", async () => {
	const { root, start, first } = pullRequest();
	commit(root, { "topic.txt": "2" });
	const target = await targetOf(root);
	const resolve = (since) => resolveFollowUp(root, target, { since });
	assert.equal((await resolve(first.slice(0, 10).toUpperCase())).from, first);

	sh(root, "tag", "-a", "-m", "tag", "v1", first);
	sh(root, "branch", "abcdef1", first);
	const tree = sh(root, "rev-parse", `${first}^{tree}`);
	for (const since of [
		"",
		"topic~1",
		"v1",
		"HEAD~1",
		`${first}~0`,
		first.slice(0, 6),
		"abcdef1",
		sh(root, "rev-parse", "v1"),
		tree,
		"0".repeat(40),
	]) {
		await rejectsWith(resolve(since), "invalid-since");
	}
	sh(root, "branch", first.slice(0, 10), start);
	await rejectsWith(resolve(first.slice(0, 10)), "invalid-since");
	assert.equal((await resolve(first)).from, first);
});

test("a shallow clone that hides the history is refused", async () => {
	const { root, first } = pullRequest();
	commit(root, { "topic.txt": "2" });
	const target = await targetOf(root);
	const clone = newPath("shallow");
	sh(sandbox, "clone", "-q", "--depth", "1", "--branch", "topic", `file://${root}`, clone);
	const { commonDir } = await identify(clone);
	await review(clone, { ...target, head: first, commonDir });
	await rejectsWith(resolveFollowUp(clone, { ...target, commonDir }, { followUp: true }), "follow-up-unreliable");
});

test("without a flag there is no follow-up, and flags exclude each other", async () => {
	const { root, start } = pullRequest();
	const target = await targetOf(root);
	assert.equal(await resolveFollowUp(root, target, {}), undefined);
	assert.equal(await resolveFollowUp(root, target, { full: true }), undefined);
	for (const flags of [
		{ followUp: true, since: start },
		{ followUp: true, full: true },
		{ since: start, full: true },
	]) {
		await rejectsWith(resolveFollowUp(root, target, flags), "invalid-options");
	}
	await rejectsWith(resolveFollowUp(root, { ...target, kind: "branch" }, { followUp: true }), "invalid-request");
	await rejectsWith(resolveFollowUp(newRepo(), target, { since: start }), "invalid-request");
});

test("a stored follow-up is launched only while it matches the original review", async () => {
	const { root, start, first } = pullRequest();
	const previous = await review(root, await targetOf(root));
	commit(root, { "topic.txt": "2" });
	const target = await targetOf(root);
	const followUp = await resolveFollowUp(root, target, { followUp: true });
	const job = { id: "job", target, followUp };
	await verifyFollowUp({ id: "job", target });
	await verifyFollowUp(job);
	await verifyFollowUp({ ...job, followUp: await resolveFollowUp(root, target, { since: first }) });

	const altered = {
		"follow-up-unreliable": [{ from: start }, { report: "No findings" }],
		"follow-up-unavailable": [{ previousId: "../../elsewhere" }, { previousId: undefined }],
		"job-invalid": [{ mode: "since" }, { mode: "full" }],
	};
	for (const [code, changes] of Object.entries(altered)) {
		for (const change of changes) {
			await rejectsWith(verifyFollowUp({ ...job, followUp: { ...followUp, ...change } }), code);
		}
	}
	for (const [from, code] of [
		[target.head, "invalid-since"],
		["topic~1", "job-invalid"],
	]) {
		await rejectsWith(verifyFollowUp({ ...job, followUp: { mode: "since", from } }), code);
	}
	await rejectsWith(verifyFollowUp({ ...job, target: { ...target, kind: "commit" } }), "job-invalid");
	await rejectsWith(verifyFollowUp({ ...job, target: { ...target, number: 8 } }), "follow-up-unavailable");

	await writeFile(previous.resultFile, JSON.stringify({ ...previous.result, answer: "replaced" }));
	await rejectsWith(verifyFollowUp(job), "follow-up-unreliable");
	await rm(path.dirname(previous.job.file), { recursive: true });
	await rejectsWith(verifyFollowUp(job), "follow-up-unavailable");
});

let hasGh = true;
try {
	execFileSync("gh", ["--version"]);
} catch {
	hasGh = false;
}

test(
	"checkpoints list the completed reviews of one pull request without private text or a fetch",
	{ skip: hasGh ? false : "gh is not installed" },
	async () => {
		const github = await fakeGitHub();
		for (const name of ["acme/widget", "other/project"]) {
			github.routes.set(`github.com/repos/${name}`, { full_name: name, default_branch: "main", fork: false });
		}
		const { root, first } = pullRequest();
		// The remote cannot be fetched: Git may use local files only.
		sh(root, "remote", "add", "origin", "https://github.com/acme/widget.git");
		const target = await targetOf(root);
		const full = await review(root, target);
		const since = await review(root, target, { followUp: { mode: "since", from: target.mergeBase } });
		await review(root, target, { phase: "cancelled" });
		await review(root, { ...target, number: 8 });
		const refs = sh(root, "for-each-ref");

		const listed = await listCheckpoints(root, { kind: "pr", ref: "7" });
		const common = { head: first, base: target.base, model: "example/answered" };
		assert.deepEqual(listed, [
			{ id: since.job.id, at: since.job.createdAt, mode: "since", ...common },
			{ id: full.job.id, at: full.job.createdAt, mode: "full", ...common },
		]);
		assert.deepEqual(await listCheckpoints(root, { kind: "pr", ref: "https://github.com/acme/widget/pull/7" }), listed);
		assert.deepEqual(await listCheckpoints(root, { kind: "pr", ref: "9" }), []);
		await rejectsWith(
			listCheckpoints(root, { kind: "pr", ref: "https://github.com/other/project/pull/7" }),
			"REPO_MISMATCH",
		);
		await rejectsWith(listCheckpoints(root, { kind: "issue", ref: "7" }), "invalid-request");
		assert.equal(sh(root, "for-each-ref"), refs);
		assert.deepEqual(
			github.requests.filter((request) => !request.startsWith("GET ")),
			[],
		);
	},
);
