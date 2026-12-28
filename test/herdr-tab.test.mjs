// /skill:review opens each reviewer in its own background tab of the coordinator's Herdr space.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { prepareJob, writeStatus } from "../src/jobs/jobs.mjs";
import { options, setup } from "./support/jobs.mjs";

const herdrTab = fileURLToPath(new URL("../skills/review/scripts/herdr-tab.mjs", import.meta.url));
const piReview = fileURLToPath(new URL("../skills/review/scripts/pi-review.mjs", import.meta.url));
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
	return {
		job,
		calls,
		tab: (command, over) => run(herdrTab, [command, job.file], over),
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
	const { job, calls, tab, cli } = await coordinator(t, { lag: 2 });
	const opened = [];
	for (const command of ["resume", "reopen"]) {
		if (command === "reopen") {
			await complete(job);
		}
		const { launch, error } = await cli(command, job.file, "--prepare");
		assert.equal(error, undefined);
		const result = await tab(command);
		assert.deepEqual(
			[result.exit, result.error, result.terminalStarted, result.space, result.title, result.jobFile],
			[0, undefined, "yes", "space-parent", launch.title, job.file],
		);
		const { args, caller } = (await calls("hc run")).at(-1);
		const labels = ["--label", "herdr.space=space-parent", "--label", "herdr.tab=" + result.tab];
		const program = [launch.executable, ...launch.argv];
		// No --parent, --no-parent or --outlive-parent: hc makes the calling terminal the parent.
		assert.deepEqual(args, ["run", "--bg", "--json", "--cwd", job.checkout.root, ...labels, "--", ...program]);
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

test("nothing is started without a Herdr space for the coordinator or when the CLI refuses the job", async (t) => {
	const { job, calls, tab } = await coordinator(t, {
		terminals: [
			{ address: "t1", labels: { "herdr.space": "space-parent" } },
			{ address: "t2", labels: {} },
			{ address: "t3", labels: { "herdr.space": "space-closed" } },
		],
	});
	for (const terminal of ["", "t2", "t3"]) {
		const { exit, terminalStarted, error } = await tab("resume", { HC_TERMINAL_ID: terminal });
		assert.deepEqual([exit, terminalStarted, error.code], [1, "no", "NOT_IN_HERDR"], terminal);
	}
	const early = await tab("reopen");
	assert.deepEqual([early.terminalStarted, early.error.code], ["no", "conversation-missing"]);
	await complete(job);
	const late = await tab("resume");
	assert.deepEqual([late.terminalStarted, late.error.code], ["no", "USAGE"]);
	assert.deepEqual(await calls("hc run"), []);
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
