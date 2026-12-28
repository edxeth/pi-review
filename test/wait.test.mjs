import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { prepareJob, retryJob, writeStatus } from "../src/jobs/jobs.mjs";
import { waitForJobs } from "../src/jobs/wait.mjs";
import { options, setup } from "./support/jobs.mjs";

const code = (expected) => (error) => {
	assert.equal(error.code, expected, error.stack);
	return true;
};
const phases = (entries) => entries.map(({ id, fix, phase }) => [fix ?? id, phase]);
const look = (jobs, rest) => waitForJobs(jobs, { timeoutMs: 0, ...rest });

/** Prepared reviews of one repository. */
async function reviews(t, count = 1) {
	const { repo, feature } = await setup(t);
	const jobs = [];
	for (let i = 0; i < count; i++) {
		jobs.push((await prepareJob(repo, feature, { ...options, instructions: `Review ${i}` })).job);
	}
	return jobs;
}

async function report(job, ...steps) {
	for (const phase of steps) {
		await writeStatus(job, phase);
	}
}

/** A process that owns the review, as Pi does, and writes the phases it is told. */
async function owner(t, job) {
	const state = fileURLToPath(new URL("../src/jobs/jobs.mjs", import.meta.url));
	const program = `const { writeStatus } = await import(${JSON.stringify(state)});
		process.on("message", async (phase) => {
			await writeStatus(${JSON.stringify(job)}, phase);
			process.send("done");
		});
		process.send("ready");`;
	const child = spawn(process.execPath, ["-e", program], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
	t.after(() => child.kill("SIGKILL"));
	await once(child, "message");
	return {
		write: async (...steps) => {
			for (const phase of steps) {
				child.send(phase);
				await once(child, "message");
			}
		},
		kill: async () => {
			child.kill("SIGKILL");
			await once(child, "exit");
		},
	};
}

test("a wait returns with the first news and leaves the other reviews pending", async (t) => {
	const [first, second] = await reviews(t, 2);
	await report(first, "accepted", "active");
	await report(second, "accepted", "active");
	const waiting = waitForJobs([first, second], { timeoutMs: 30_000 });
	await report(second, "completed");
	const news = await waiting;
	assert.equal(news.reason, "attention");
	assert.deepEqual(phases(news.events), [[second.id, "completed"]]);
	assert.equal(news.events[0].attempt, 1);
	assert.deepEqual(phases(news.pending), [[first.id, "active"]]);

	const quiet = await look([first, second], { after: news.cursor });
	assert.deepEqual([quiet.reason, quiet.events], ["timeout", []]);
	// Both changes happened while nobody waited.
	await report(first, "waiting", "failed");
	const missed = await look([first, second], { after: quiet.cursor });
	assert.deepEqual(phases(missed.events), [[first.id, "failed"]]);
	const done = await waitForJobs([first, second], { after: missed.cursor, timeoutMs: 30_000 });
	assert.deepEqual([done.reason, done.events, done.pending], ["finished", [], []]);
	assert.equal(
		(await look([first, second], { after: news.cursor })).events.length,
		1,
		"an old cursor repeats the news",
	);
});

test("each question, failure and retry is news once, whenever the last look was", async (t) => {
	const [job] = await reviews(t);
	const history = "accepted active waiting active waiting failed accepted active failed retry accepted active failed";
	const cursors = [""];
	for (const phase of history.split(" ")) {
		await (phase === "retry" ? retryJob(job) : writeStatus(job, phase));
		const expected = ["waiting", "failed"].includes(phase) ? [[job.id, phase]] : [];
		for (const [step, after] of cursors.entries()) {
			const { events } = await look([job], { after });
			assert.deepEqual(phases(events), expected, `${phase}, last seen at step ${step}`);
		}
		const { cursor } = await look([job]);
		assert.deepEqual((await look([job], { after: cursor })).events, []);
		cursors.push(cursor);
	}
});

test("a reviewer that is stopped at a question is reported as interrupted", async (t) => {
	const [job] = await reviews(t);
	const pi = await owner(t, job);
	await pi.write("accepted", "active", "waiting");
	const question = await look([job]);
	assert.deepEqual(phases(question.events), [[job.id, "waiting"]]);
	assert.deepEqual(phases(question.pending), [[job.id, "waiting"]], "a question still needs an answer");
	const waiting = waitForJobs([job], { after: question.cursor, timeoutMs: 30_000 });
	await pi.kill();
	const news = await waiting;
	assert.deepEqual(news.events, [
		{ id: job.id, phase: "interrupted", attempt: 1, code: "PROCESS_ENDED", mark: news.cursor },
	]);
});

for (const reads of [1, 2, 3]) {
	test(`a review that completes just before its process ends is not interrupted (read ${reads})`, async (t) => {
		const [job] = await reviews(t);
		const pi = await owner(t, job);
		await pi.write("accepted", "active");
		// The reviewer finishes and ends while the reader still holds the previous entry.
		const { readFile } = fs;
		let left = reads;
		fs.readFile = async (path, ...rest) => {
			const content = await readFile(path, ...rest);
			if (String(content).includes('"phase": "active"') && --left === 0) {
				await pi.write("completed");
				await pi.kill();
			}
			return content;
		};
		syncBuiltinESMExports();
		t.after(() => {
			fs.readFile = readFile;
			syncBuiltinESMExports();
		});
		const first = await look([job]);
		const news = first.reason === "timeout" ? await look([job], { after: first.cursor }) : first;
		assert.ok(left <= 0);
		assert.deepEqual(phases(news.events), [[job.id, "completed"]]);
	});
}

test("a fix is a stream of its own, and an earlier fix stays quiet", async (t) => {
	const [job] = await reviews(t);
	await report(job, "accepted", "active", "completed");
	const fixes = [{ id: "fix-1", phase: "completed" }];
	const readFix = async (_job, id) => fixes.find((fix) => id === undefined || fix.id === id) ?? null;
	const both = await look([job], { readFix });
	assert.deepEqual(phases(both.events), [
		[job.id, "completed"],
		["fix-1", "completed"],
	]);
	assert.deepEqual(phases((await look([job])).events), [[job.id, "completed"]]);

	fixes.unshift({ id: "fix-2", phase: "requested" });
	const open = await look([job], { readFix, fixId: "fix-2" });
	assert.deepEqual([open.reason, phases(open.pending)], ["timeout", [["fix-2", "requested"]]]);
	assert.equal((await look([job], { readFix, after: both.cursor })).reason, "timeout");
	fixes[0].phase = "refused";
	assert.deepEqual(phases((await look([job], { readFix, fixId: "fix-2" })).events), [["fix-2", "refused"]]);
	assert.deepEqual(phases((await look([job], { readFix, after: both.cursor })).events), [["fix-2", "refused"]]);
	await assert.rejects(look([job], { readFix, fixId: "fix-3" }), code("fix-not-found"));
});

test("each question of a fix is reported once", async (t) => {
	const [job] = await reviews(t);
	const fix = { id: "fix-1", phase: "waiting", at: "2026-01-02T03:04:05.000Z" };
	const rest = { readFix: async () => fix, fixId: "fix-1" };
	const first = await look([job], rest);
	assert.deepEqual(phases(first.events), [["fix-1", "waiting"]]);
	const same = await look([job], { ...rest, after: first.cursor });
	assert.deepEqual([same.reason, phases(same.pending)], ["timeout", [["fix-1", "waiting"]]]);
	fix.at = "2026-01-02T03:05:00.000Z";
	assert.deepEqual(phases((await look([job], { ...rest, after: first.cursor })).events), [["fix-1", "waiting"]]);
});

test("a wait is bounded, can be stopped and refuses what it cannot use", async (t) => {
	const [job] = await reviews(t);
	const started = performance.now();
	const news = await waitForJobs([job, job], { timeoutMs: 300 });
	assert.ok(performance.now() - started < 5000);
	assert.deepEqual([news.reason, phases(news.pending)], ["timeout", [[job.id, "prepared"]]]);

	const stop = new AbortController();
	const waiting = waitForJobs([job], { signal: stop.signal });
	stop.abort();
	await assert.rejects(waiting, { name: "AbortError" });
	await assert.rejects(look([]), code("invalid-options"));
	for (const timeoutMs of [-1, Number.NaN, Infinity]) {
		await assert.rejects(waitForJobs([job], { timeoutMs }), code("invalid-options"));
	}
	await assert.rejects(look([job], { fixId: "fix-1" }), code("invalid-options"));
	await assert.rejects(look([job], { after: "../x" }), code("invalid-cursor"));
});
