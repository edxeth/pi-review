#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
// Internal to /skill:review. Run this file directly, for the same reason as pi-review.mjs.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { run } from "../../../src/targets/process.mjs";

const usage = `herdr-tab resume|reopen JOB_FILE
  Open a prepared review, or the saved conversation of one, in its own background tab in the Herdr space of this terminal.
  Prints JSON. An error with terminalStarted "yes" or "unknown" must not be answered with a second launch.`;

const PROGRAM_TIMEOUT_MS = 30_000;
const PLACEMENT_TIMEOUT_MS = 10_000;
const POLL_MS = 200;

function fail(code, message) {
	throw Object.assign(new Error(message), { code });
}

const execute = (program, args) =>
	run(program, args, { cwd: process.cwd(), env: process.env, timeoutMs: PROGRAM_TIMEOUT_MS });

/** Output of a Herdr program. Its output can hold screens and titles of other terminals, so an error does not repeat it. */
async function herdr(program, ...args) {
	const { exitCode, stdout } = await execute(program, args);
	if (exitCode !== 0) {
		fail("HERDR_FAILED", `${program} ${args[0]} exited with code ${exitCode}.`);
	}
	return stdout.toString("utf8");
}

async function herdrJson(program, ...args) {
	const output = await herdr(program, ...args);
	try {
		return JSON.parse(output);
	} catch {
		return fail("HERDR_FAILED", `${program} ${args[0]} did not return JSON.`);
	}
}

const findSpace = async (id) => (await herdrJson("herdr-app", "ls")).spaces.find((space) => space.id === id);

/** The space that shows this terminal. The focused space can be another one. */
async function parentSpace() {
	const parent = process.env.HC_TERMINAL_ID;
	if (!parent) {
		fail("NOT_IN_HERDR", "HC_TERMINAL_ID is not set, so this is not a Herdr terminal.");
	}
	const space = (await herdrJson("hc", "get", parent, "--json")).labels["herdr.space"];
	if (!space) {
		fail("NOT_IN_HERDR", `Terminal ${parent} has no herdr.space label, so no Herdr space shows it.`);
	}
	// Herdr would make a new space for an ID that it does not know.
	if (!(await findSpace(space))) {
		fail("NOT_IN_HERDR", `The open Herdr window does not show space ${space} of terminal ${parent}.`);
	}
	return space;
}

/** The launch description, after the CLI's own checks of the job. */
async function launchOf(command, jobFile) {
	const cli = fileURLToPath(new URL("pi-review.mjs", import.meta.url));
	const { stdout } = await execute(cli, [command, jobFile, "--prepare", "--json"]);
	const { error, launch } = JSON.parse(stdout.toString("utf8"));
	return error ? fail(error.code, error.message) : launch;
}

async function waitForPane({ space, tab, terminal }) {
	const deadline = Date.now() + PLACEMENT_TIMEOUT_MS;
	for (;;) {
		const tabs = (await findSpace(space))?.tabs ?? [];
		if (tabs.find(({ id }) => id === tab)?.terminals.some((entry) => entry.terminal === terminal && entry.pane)) {
			return;
		}
		if (Date.now() >= deadline) {
			fail("NOT_PLACED", `Terminal ${terminal} has no pane in tab ${tab} of space ${space}.`);
		}
		await delay(POLL_MS);
	}
}

/** Open the job in a new tab. `progress` keeps what is known when a step fails. */
async function open([command, jobFile, ...rest], progress) {
	if (!["resume", "reopen"].includes(command) || !jobFile || jobFile.startsWith("-") || rest.length) {
		fail("USAGE", usage);
	}
	const space = await parentSpace();
	const launch = await launchOf(command, jobFile);
	const tab = `pi-review-${randomUUID()}`;
	// From here on, a failure does not prove that nothing runs. The labels find a terminal whose address was lost.
	Object.assign(progress, { terminalStarted: "unknown", jobFile: launch.jobFile, title: launch.title, space, tab });
	const labels = ["--label", `herdr.space=${space}`, "--label", `herdr.tab=${tab}`];
	const program = ["--", launch.executable, ...launch.argv];
	const { address } = await herdrJson("hc", "run", "--bg", "--json", "--cwd", launch.cwd, ...labels, ...program);
	if (!address) {
		fail("HERDR_FAILED", "hc run did not return a terminal address.");
	}
	Object.assign(progress, { terminalStarted: "yes", terminal: address });
	await waitForPane({ space, tab, terminal: address });
	await herdr("herdr-app", "do", "tab.rename", "--id", tab, "--name", launch.title);
}

const progress = { terminalStarted: "no" };
try {
	await open(process.argv.slice(2), progress);
} catch (error) {
	progress.error = { code: error.code ?? "LAUNCH_FAILED", message: error.message };
	process.exitCode = error.code === "USAGE" ? 2 : 1;
}
console.log(JSON.stringify({ schema: 1, ...progress }));
