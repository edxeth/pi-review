// Requested fixes after a review: https://github.com/edxeth/pi-review/issues/14
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { claimFix, fixResult, gitEvidence, readBefore, requestFix, updateFix, waitingFix } from "../src/jobs/fix.mjs";
import { endConversation, launchFor, prepareJob, readStatus, reopenFor, writeStatus } from "../src/jobs/jobs.mjs";
import { forgetSession, recordSession } from "../src/jobs/sessions.mjs";
import { until } from "./support/held-git.mjs";
import { git, options, setup } from "./support/jobs.mjs";
import { offlineModel, runPi } from "./support/pi.mjs";

const REPORT = "REPORT: A, B and C are wrong.";
const REVIEWED_WITH = {
	model: "offline/reviewer",
	thinking: "high",
	modelSource: "override",
	thinkingSource: "override",
	strictThinking: true,
};
const resultFile = (job) => join(dirname(job.file), "result-1.json");

/** A review that the real Pi has just completed, still open there. */
async function reviewed(t, models) {
	const { base, repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, { selection: REVIEWED_WITH });
	const model = await offlineModel(join(base, "model"));
	const pi = runPi(t, await launchFor(job), model, models && { models });
	assert.equal(await fixResult(job), null, "a review without a result can be watched too");
	await model.answer({ bash: "echo left behind > review.log" });
	await model.answer({ text: REPORT });
	await until(async () => (await readStatus(job)).phase === "completed", "the review");
	return { job, model, pi, root: job.checkout.root };
}

async function settledFix(job, id) {
	let fix;
	const unsettled = new Set(["requested", "active", "waiting"]);
	await until(async () => !unsettled.has((fix = await fixResult(job, id)).phase), "the fix");
	return fix;
}

/** A completed review for which this test process plays the Pi that shows it. */
async function shown(t) {
	const { repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	return { root: job.checkout.root, job, session: await show(job) };
}

/** Complete a job in this process and show its conversation. */
async function show(job) {
	await writeStatus(job, "accepted", { tracksOpen: true });
	await writeStatus(job, "active");
	const { head, base } = job.target;
	const result = { schema: 1, id: job.id, attempt: 1, head, base, answer: REPORT };
	await writeFile(resultFile(job), JSON.stringify(result), { mode: 0o600 });
	await writeStatus(job, "completed");
	return recordSession(job.id, { conversation: true });
}

async function waiting(job, session) {
	let fix;
	await until(async () => (fix = await waitingFix(job, session)), "the request");
	return fix;
}

test("fix A, then B after a commit and a reopening: each has its own scope and changes", async (t) => {
	const { job, model, pi, root } = await reviewed(t);
	const report = await readFile(resultFile(job));
	assert.equal((await pi.send("get_state")).sessionName, "Reviewing branch feature");
	// The user looks around with another model. That is not the model that may get the code.
	await pi.send("set_model", { provider: "offline", modelId: "default" });

	const requested = await requestFix(job, "Fix A only");
	assert.deepEqual([requested.phase, requested.model, requested.thinking], ["active", "offline/reviewer", "high"]);
	const first = await model.answer({ bash: "echo fixed A > a.txt" });
	assert.equal(first.model, "reviewer");
	assert.equal((await pi.send("get_state")).sessionName, "Fixing findings for branch feature");
	assert.equal(first.messages.length, 1, "the conversation of the review is not sent again");
	const prompt = first.messages[0].content[0].text;
	assert.ok(prompt.includes("Fix A only") && prompt.includes(REPORT) && prompt.includes(root));
	await model.answer({ text: "A is fixed." });
	const a = await settledFix(job, requested.id);
	assert.deepEqual([a.phase, a.answer, a.files, a.commits], ["completed", "A is fixed.", ["a.txt"], []]);

	await pi.send("set_session_name", { name: "Remaining work" });
	git(root, "commit", "-qm", "Fix A", "a.txt");
	await assert.rejects(requestFix(job, "Fix B"), { code: "checkout-changed" });
	assert.equal(await endConversation(job), true);
	await pi.exited;
	await assert.rejects(requestFix(job, "Fix B", { acceptChanges: true }), { code: "session-closed" });

	const again = runPi(t, await reopenFor(job), model);
	assert.equal((await again.send("get_state")).sessionName, "Remaining work");
	let b;
	await until(async () => {
		try {
			return (b = await requestFix(job, "Fix B", { acceptChanges: true }));
		} catch (error) {
			assert.equal(error.code, "session-closed");
		}
	}, "the reopened Pi");
	const second = await model.answer({ bash: "echo b > b.txt; git add b.txt; git commit -qm 'Fix B'" });
	assert.deepEqual([second.model, second.messages.length], ["reviewer", 1]);
	assert.ok(!second.messages[0].content[0].text.includes("Fix A only"));
	await model.answer({ text: "B is fixed." });
	b = await settledFix(job, b.id);
	assert.deepEqual([b.phase, b.files, b.commits], ["completed", ["b.txt"], [git(root, "rev-parse", "HEAD")]]);
	assert.deepEqual(await fixResult(job, a.id), a);
	assert.deepEqual(await readFile(resultFile(job)), report);
	assert.equal((await readStatus(job)).phase, "completed");
	assert.equal((await again.send("get_state")).sessionName, "Remaining work");
});

test("what the user writes after the report is not dropped, and not taken for a fix", async (t) => {
	const { job, model, pi } = await reviewed(t);
	await pi.send("prompt", { message: "Do not touch the parser." });
	await model.answer({ text: "Understood." });
	await until(async () => !(await pi.send("get_state")).isStreaming, "the answer to the user");
	const requests = await model.requests();
	const { fixId, code } = await requestFix(job, "Fix A").catch((error) => error);
	assert.equal(code, "conversation-changed");
	assert.equal((await fixResult(job)).id, fixId);
	assert.equal(await model.requests(), requests, "no model got the request");

	const { id } = await requestFix(job, "Fix A, not in the parser", { acceptMessages: true });
	await model.next();
	await assert.rejects(requestFix(job, "Fix B"), { code: "fix-active", fixId: id });
	await assert.rejects(endConversation(job), { code: "session-busy" });
	await pi.send("steer", { message: "What is left?" });
	await model.answer({ bash: "echo half > a.txt" });
	const mixed = await model.answer({ text: "B and C are left." });
	assert.match(JSON.stringify(mixed.messages.at(-1)), /What is left/);
	const fix = await settledFix(job, id);
	assert.deepEqual([fix.phase, fix.code, fix.answer], ["interrupted", "conversation-changed", null]);
	assert.deepEqual(fix.files, ["a.txt"]);
});

test("a fix that the user stops, or whose Pi is killed, does not count as done", async (t) => {
	const { job, model, pi } = await reviewed(t);
	const stopped = await requestFix(job, "Fix A");
	await model.answer({ bash: "echo half > a.txt" });
	await model.next();
	await pi.send("abort");
	model.skip();
	const cancelled = await settledFix(job, stopped.id);
	assert.deepEqual([cancelled.phase, cancelled.answer, cancelled.files], ["cancelled", null, ["a.txt"]]);

	const killed = await requestFix(job, "Fix B");
	await model.next();
	pi.child.kill("SIGKILL");
	await pi.exited;
	const { phase, code, after } = await fixResult(job, killed.id);
	assert.deepEqual([phase, code, after], ["interrupted", "process-ended", null]);
});

test("a fix shows when it waits for the user, and the review stays completed", async (t) => {
	const { job, model, pi } = await reviewed(t);
	const { id } = await requestFix(job, "Fix A");
	await model.answer({ ask: "Really?" });
	await until(async () => (await fixResult(job)).phase === "waiting", "the question");
	assert.equal((await readStatus(job)).phase, "completed");
	await assert.rejects(requestFix(job, "Fix B"), { code: "fix-active", fixId: id });
	await assert.rejects(endConversation(job), { code: "session-busy" });
	pi.confirm();
	await model.next();
	// Pi doesn't await UI prompt handlers. The model can be running before the status write lands.
	await until(async () => (await fixResult(job, id)).phase !== "waiting", "the end of the question");
	assert.equal((await fixResult(job, id)).phase, "active");
	await model.answer({ text: "A is fixed." });
	assert.equal((await settledFix(job, id)).phase, "completed");
});

test("a Pi without the model of the review refuses the fix instead of using another model", async (t) => {
	const { job, model, pi } = await reviewed(t);
	await endConversation(job);
	await pi.exited;
	const requests = await model.requests();
	const other = runPi(t, await reopenFor(job), model, { models: ["default"] });
	let refusal;
	await until(async () => {
		refusal = await requestFix(job, "Fix A").catch((error) => error);
		return refusal.code !== "session-closed";
	}, "the reopened Pi");
	assert.equal(refusal.code, "model-unavailable");
	await other.send("get_state");
	assert.equal(await model.requests(), requests);
});

test("a fix runs on the model that the request names, and the next one on the model of the review again", async (t) => {
	const { job, model } = await reviewed(t, ["default", "reviewer", "plain"]);
	for (const [named, used] of [
		[{ model: "offline/default" }, ["offline/default", "high"]],
		[{ model: "offline/default", thinking: "low" }, ["offline/default", "low"]],
		// The level of the review does not exist for this model.
		[{ model: "offline/plain" }, ["offline/plain", "off"]],
		[{ thinking: "low" }, ["offline/reviewer", "low"]],
		[{}, ["offline/reviewer", "high"]],
	]) {
		const started = await requestFix(job, "Fix A", named);
		assert.deepEqual([started.model, started.thinking], used);
		const request = await model.answer({ text: "A is fixed." });
		assert.equal("offline/" + request.model, used[0]);
		const fix = await settledFix(job, started.id);
		assert.deepEqual([fix.phase, fix.choice ?? {}, fix.replyModels], ["completed", named, [used[0]]]);
	}
});

test("a review or a fix that pauses for a helper goes on until its final answer", async (t) => {
	const { base, repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, { selection: REVIEWED_WITH });
	const model = await offlineModel(join(base, "model"));
	runPi(t, await launchFor(job), model);
	await model.answer({ delegate: "read the callers" });
	assert.match(JSON.stringify((await model.next()).messages.at(-1)), /Result of: read the callers/);
	assert.equal((await readStatus(job)).phase, "active", "the pause is not the end of the review");
	await model.answer({ text: REPORT });
	await until(async () => (await readStatus(job)).phase === "completed", "the review");

	const { id } = await requestFix(job, "Fix A");
	await model.answer({ delegate: "fix A" });
	await model.next();
	assert.equal((await fixResult(job, id)).phase, "active", "the pause is not the end of the fix");
	await model.answer({ bash: "echo fixed > a.txt" });
	await model.answer({ text: "A is fixed." });
	const { phase, answer, files } = await settledFix(job, id);
	assert.deepEqual([phase, answer, files], ["completed", "A is fixed.", ["a.txt"]]);
});

test("a model or thinking level that cannot be used refuses the fix, and no model gets the code", async (t) => {
	const { job, model } = await reviewed(t, ["default", "reviewer", "plain"]);
	const requests = await model.requests();
	for (const [named, code] of [
		[{ model: "offline/missing" }, "model-unavailable"],
		[{ model: "offline/plain", thinking: "high" }, "model-unavailable"],
		[{ model: "reviewer" }, "invalid-selection"],
		[{ thinking: "enormous" }, "invalid-selection"],
	]) {
		await assert.rejects(requestFix(job, "Fix A", named), { code }, JSON.stringify(named));
	}
	assert.equal(await model.requests(), requests);
});

test("a reviewer of a version that would ignore the named model gets no request", async (t) => {
	const { job, session } = await shown(t);
	const file = join(session.directory, session.id + ".json");
	const { fixChoice: _unknownThen, ...earlier } = JSON.parse(await readFile(file, "utf8"));
	await writeFile(file, JSON.stringify(earlier));
	for (const named of [{ model: "offline/default" }, { thinking: "low" }]) {
		await assert.rejects(requestFix(job, "Fix A", named), { code: "session-unreachable" });
	}
	assert.equal(await fixResult(job), null);
});

test("a review that the user is working in takes no fix, and neither does a second copy of pi-review", async (t) => {
	const { repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	const reviewer = fileURLToPath(new URL("support/reviewer.mjs", import.meta.url));
	const child = fork(reviewer, [JSON.stringify({ cwd: job.checkout.root }), "--review-job", job.file]);
	t.after(() => child.kill("SIGKILL"));
	await once(child, "message");
	const tell = async (message) => {
		child.send(message);
		await once(child, "message");
	};
	await tell({ finish: REPORT });
	for (const [state, over] of [
		[{ draft: "unsent" }, { draft: "" }],
		[{ question: true }, { question: false }],
		[{ bash: true }, { bash: false }],
		[{ busy: true }, { busy: false }],
	]) {
		await tell(state);
		await assert.rejects(requestFix(job, "Fix A"), { code: "session-busy" }, JSON.stringify(state));
		await tell(over);
	}
	// This stand-in has no /end-review, as when two copies made Pi rename it. The text would go to the model.
	await assert.rejects(requestFix(job, "Fix A"), { code: "session-unreachable" });
	assert.equal((await fixResult(job)).phase, "refused");
});

test("a withdrawn request cannot start any more", async (t) => {
	const { job, session } = await shown(t);
	const request = requestFix(job, "Fix A");
	const rejected = assert.rejects(request, { code: "session-unreachable" });
	const fix = await waiting(job, session);
	await forgetSession(session);
	await rejected;
	assert.equal(await claimFix(fix, { model: "m", thinking: "high" }), undefined);
	assert.equal((await fixResult(job)).phase, "refused");
});

test("one of several simultaneous requests is taken, also from two reviews of one checkout", async (t) => {
	const { repo } = await setup(t);
	await writeFile(join(repo, "a.txt"), "changed\n");
	const reviews = [];
	for (const request of [{ kind: "uncommitted" }, { kind: "folder", paths: [repo] }]) {
		const { job } = await prepareJob(repo, request, options);
		reviews.push({ job, session: await show(job) });
	}
	const requests = [...reviews, ...reviews].map(({ job }) => requestFix(job, "Fix A").catch((error) => error));
	let fix;
	await until(async () => {
		for (const { job, session } of reviews) {
			fix ??= await waitingFix(job, session);
		}
		return fix;
	}, "a request");
	await claimFix(fix, { model: "m", thinking: "high" });
	const answers = await Promise.all(requests);
	const refused = answers.filter((answer) => answer instanceof Error).map(({ code }) => code);
	assert.deepEqual(refused, ["fix-active", "fix-active", "fix-active"]);
	assert.equal(answers.find((answer) => !(answer instanceof Error)).id, fix.record.id);
	const other = reviews.find(({ job }) => job.id !== fix.record.jobId).job;
	await assert.rejects(fixResult(other, fix.record.id), { code: "fix-not-found" });
});

test("accepted changes are those at the request, on the branch of the review", async (t) => {
	const { job, session, root } = await shown(t);
	await writeFile(join(root, "a.txt"), "by the user\n");
	const accept = { acceptChanges: true };
	const request = requestFix(job, "Fix A", accept);
	const fix = await waiting(job, session);
	assert.ok(await readBefore(job, fix));
	await writeFile(join(root, "a.txt"), "changed again\n");
	assert.equal(await readBefore(job, fix), undefined);
	await updateFix(fix, { phase: "refused", code: "checkout-changed", message: "Changed." });
	await assert.rejects(request, { code: "checkout-changed" });

	git(root, "switch", "-qc", "elsewhere");
	await assert.rejects(requestFix(job, "Fix A", accept), { code: "checkout-moved" });
});

test("the evidence of a fix leaves out what was changed before it", async (t) => {
	const { job, session, root } = await shown(t);
	const put = (name, text) => writeFile(join(root, name), text);
	for (const name of ["kept", "edited", "committed", "restored"]) {
		await put(name, "one\n");
	}
	git(root, "add", ".");
	git(root, "commit", "-qm", "files");
	for (const name of ["kept", "edited", "committed", "restored", "untracked"]) {
		await put(name, "before the fix\n");
	}
	const request = requestFix(job, "Fix A", { acceptChanges: true });
	const fix = await claimFix(await waiting(job, session), { model: "m", thinking: "high" });
	await request;
	const earlier = await readBefore(job, fix);

	await put("edited", "by the fix\n");
	await put("restored", "one\n");
	await put("né w", "by the fix\n");
	await rm(join(root, "a.txt"));
	git(root, "commit", "-qm", "as it was", "committed");
	const { files, commits, after } = await gitEvidence(job, fix, earlier);
	assert.deepEqual(files, ["a.txt", "edited", "né w", "restored"]);
	const head = git(root, "rev-parse", "HEAD");
	assert.deepEqual([commits, after.head], [[head], head]);
});
