// /skill:review opens each reviewer in its own background tab of the coordinator's Herdr space.
import { spawn, which } from "bun";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile, symlink } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { prepareJob, writeStatus } from "../src/jobs/jobs.mjs";
import { options, setup } from "./support/jobs.mjs";

const piReview = fileURLToPath(new URL("../skills/review/scripts/review.mjs", import.meta.url));
const herdr = fileURLToPath(new URL("support/herdr.mjs", import.meta.url));

/** A prepared review, and a coordinator in terminal t1 whose space is not the first one in the window. */
async function coordinator(t, setting = {}) {
	const { base, repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	const bin = join(base, "bin");
	await mkdir(bin);
	for (const name of ["hc", "herdr-app"]) {
		const program = `#!/bin/sh\nexec '${process.execPath}' '${herdr}' ${name} "$@"\n`;
		await writeFile(join(bin, name), program, { mode: 0o755 });
	}
	const stateFile = join(base, "herdr.json");
	const labels = { "herdr.space": "space-parent", "herdr.tab": "tab-parent" };
	const terminals = [{ address: "t1", labels, screen: "SECRET screen" }];
	const state = { terminals, spaces: ["space-other", "space-parent"], calls: [], lag: 0, ...setting };
	await writeFile(stateFile, JSON.stringify(state));
	const env = {
		...process.env,
		PATH: bin + delimiter + process.env.PATH,
		HERDR_STATE: stateFile,
		HC_TERMINAL_ID: "t1",
	};
	const run = (script, args, over) =>
		new Promise((resolve) => {
			execFile(script, args, { cwd: repo, env: { ...env, ...over } }, (error, stdout, stderr) => {
				assert.doesNotMatch(stdout + stderr, /SECRET/, "nothing from other terminals or screens is repeated");
				assert.ok(stdout, stderr);
				resolve({ exit: error ? error.code : 0, ...JSON.parse(stdout) });
			});
		});
	const calls = async (name) => {
		const all = JSON.parse(await readFile(stateFile, "utf8")).calls;
		return all.filter(({ program, args }) => name === program + " " + args[0]);
	};
	/** The program in every reviewer's terminal ends. hc keeps the finished terminals. */
	const endReviewers = async () => {
		const now = JSON.parse(await readFile(stateFile, "utf8"));
		now.terminals = now.terminals.map((terminal) => ({ ...terminal, finished: terminal.address !== "t1" }));
		await writeFile(stateFile, JSON.stringify(now));
	};
	return {
		job,
		calls,
		endReviewers,
		tab: (command, over) => run(piReview, [command, job.file, "--launch"], over),
		cli: (...args) => run(piReview, [...args, "--json"]),
	};
}

/** Finish the review with a saved conversation that no Pi has open, as Pi records it. */
async function complete(job) {
	await writeFile(join(job.sessionDir, "2026-01-02T03-04-05-000Z_saved.jsonl"), "");
	await writeStatus(job, "accepted", { sessionId: "saved", tracksOpen: true });
	await writeStatus(job, "active");
	await writeStatus(job, "completed");
}

test("a new review and its reopened conversation each get their own named tab in the coordinator's space", async (t) => {
	const { job, calls, tab, cli, endReviewers } = await coordinator(t, { lag: 2 });
	const opened = [];
	for (const command of ["resume", "reopen"]) {
		if (command === "reopen") {
			await complete(job);
			await endReviewers();
		}
		const { launch, checkout, error } = await cli(command, job.file, "--prepare");
		assert.equal(error, undefined);
		assert.equal(checkout, job.checkout.root);
		const result = await tab(command);
		assert.deepEqual(
			[result.exit, result.error, result.terminalStarted, result.space, result.title, result.jobFile],
			[0, undefined, "yes", "space-parent", launch.title, job.file],
		);
		const { args, caller } = (await calls("hc run")).at(-1);
		const labels = ["--label", "herdr.space=space-parent", "--label", "herdr.tab=" + result.tab];
		const program = [launch.executable, ...launch.argv];
		// The reviewer survives its parent. Only pi-review delivers job notifications to the coordinator.
		const lifetime = ["--bg", "--outlive-parent", "--no-notify", "--name", "review-" + job.id.slice(0, 25)];
		assert.deepEqual(args, ["run", ...lifetime, "--json", "--cwd", dirname(job.file), ...labels, "--", ...program]);
		assert.equal(caller, "t1");
		opened.push(result);
		if (command === "resume") {
			assert.equal((await cli("status", job.file)).status.phase, "prepared", "a tab is not an accepted review");
		}
	}
	const [first, second] = opened;
	assert.equal(new Set([first.tab, second.tab, "tab-parent"]).size, 3);
	assert.deepEqual([first.terminal, second.terminal], ["t101", "t102"]);
	// The only commands sent to the window. Any other one could move the user's focus.
	assert.deepEqual(
		(await calls("herdr-app do")).map(({ args }) => args),
		opened.map(({ tab: id, title }) => ["do", "tab.rename", "--id", id, "--name", title]),
	);
});

test("launching again before Pi has recorded itself returns the live terminal instead of starting a second Pi", async (t) => {
	const { job, tab, endReviewers } = await coordinator(t);
	const terminals = [];
	for (const command of ["resume", "reopen"]) {
		if (command === "reopen") {
			await complete(job);
			await endReviewers();
		}
		const first = await tab(command);
		assert.equal(first.error, undefined);
		const again = await tab(command);
		assert.deepEqual(
			[again.exit, again.error.code, again.terminalStarted, again.terminal, again.space, again.tab],
			[1, "ALREADY_OPEN", "yes", first.terminal, first.space, first.tab],
		);
		terminals.push(first.terminal);
	}
	assert.deepEqual(terminals, ["t101", "t102"], "nothing else was started, and an ended reviewer frees the job");
});

test("nothing is started without a Herdr space for the coordinator or when the CLI refuses the job", async (t) => {
	const { job, calls, tab } = await coordinator(t, {
		terminals: [
			{ address: "t1", labels: { "herdr.space": "space-parent" } },
			{ address: "t2", labels: {} },
			{ address: "t3", labels: { "herdr.space": "space-closed" } },
		],
	});
	for (const terminal of ["", "t2", "t3"]) {
		const { exit, terminalStarted, launch } = await tab("resume", { HC_TERMINAL_ID: terminal });
		assert.deepEqual([exit, terminalStarted, launch.jobFile], [0, "no", job.file], terminal);
	}
	const early = await tab("reopen");
	assert.equal(early.error.code, "conversation-missing");
	await complete(job);
	const late = await tab("resume");
	assert.equal(late.error.code, "USAGE");
	assert.deepEqual(await calls("hc run"), []);
});

test("outside Herdr a piped launch hands back the same command without probing host programs", async (t) => {
	const { job, tab, cli, calls } = await coordinator(t);
	const expected = await cli("resume", job.file, "--prepare");
	const handoff = await tab("resume", { HC_TERMINAL_ID: "" });
	assert.deepEqual(handoff.launch, expected.launch);
	assert.equal(handoff.terminalStarted, "no");
	assert.deepEqual(await calls("hc get"), []);
	assert.deepEqual(await calls("hc run"), []);
	assert.equal((await cli("resume", job.file, "--launch", "--prepare")).error.code, "USAGE");
});

test("a failure after the launch reports what may be running and never launches again", async (t) => {
	for (const [broken, started, terminal, code] of [
		["run", "unknown", undefined, "HERDR_FAILED"],
		["place", "yes", "t101", "NOT_PLACED"],
		["rename", "yes", "t101", "HERDR_FAILED"],
	]) {
		await t.test(broken, async (t) => {
			const { calls, tab } = await coordinator(t, { broken });
			const result = await tab("resume");
			assert.deepEqual(
				[result.exit, result.terminalStarted, result.terminal, result.error.code],
				[1, started, terminal, code],
			);
			const runs = await calls("hc run");
			assert.equal(runs.length, 1);
			assert.ok(runs[0].args.includes("herdr.tab=" + result.tab), "the reported tab finds a lost terminal");
		});
	}
});

test("without Herdr an interactive launch recognizes a review completed before the first status poll", async (t) => {
	const { base, repo, feature } = await setup(t);
	const { job } = await prepareJob(repo, feature, options);
	const bin = join(base, "bin");
	await mkdir(bin);
	await symlink(process.execPath, join(bin, "bun"));
	await symlink(which("git"), join(bin, "git"));
	const jobs = new URL("../src/jobs/jobs.mjs", import.meta.url);
	const pi = `#!/usr/bin/env bun
import { loadJob, writeStatus } from ${JSON.stringify(jobs.href)};
const job = await loadJob(process.argv[3]);
for(const phase of ["accepted","active","completed"]) await writeStatus(job, phase);
`;
	await writeFile(join(bin, "pi"), pi, { mode: 0o755 });
	let output = "";
	const child = spawn([piReview, "resume", job.file, "--launch"], {
		cwd: repo,
		env: { HOME: base, PATH: bin, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR },
		terminal: {
			data(_, chunk) {
				output += chunk.toString();
			},
		},
	});
	try {
		assert.equal(await child.exited, 0, output);
	} finally {
		child.terminal.close();
	}
});
