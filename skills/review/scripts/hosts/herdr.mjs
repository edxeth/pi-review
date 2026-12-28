import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { run } from "../../../../src/targets/process.mjs";

const PROGRAM_TIMEOUT_MS = 30_000;
const PLACEMENT_TIMEOUT_MS = 10_000;
const POLL_MS = 200;

function fail(code, message) {
	throw Object.assign(new Error(message), { code });
}

const execute = (program, args) =>
	run(program, args, { cwd: process.cwd(), env: process.env, timeoutMs: PROGRAM_TIMEOUT_MS });

function isNameTaken(stderr) {
	try {
		return JSON.parse(stderr).error.kind === "name_taken";
	} catch {
		return false;
	}
}

/** Output of a Herdr program. Its output can hold screens and titles of other terminals, so an error does not repeat it. */
async function herdr(program, ...args) {
	const { exitCode, stdout, stderr } = await execute(program, args);
	if (exitCode !== 0) {
		if (isNameTaken(stderr)) {
			fail("NAME_TAKEN", `${program} ${args[0]} refused a name that a live terminal has.`);
		}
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
export async function parentSpace() {
	const parent = process.env.HC_TERMINAL_ID;
	if (!parent) {
		return;
	}
	try {
		const space = (await herdrJson("hc", "get", parent, "--json")).labels["herdr.space"];
		if (space && (await findSpace(space))) {
			return space;
		}
	} catch (error) {
		// A stale terminal environment or a closed app is not a launch failure.
		if (!["HC_NOT_FOUND", "HERDR-APP_NOT_FOUND", "HERDR_FAILED"].includes(error.code)) {
			throw error;
		}
	}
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

/**
 * Start the program under a name that belongs to the job. hc gives a name to one live terminal at a time, so a second
 * launch is refused even before Pi has recorded that it has the job open. The name is free again when the program ends.
 */
async function startTerminal(name, launch, labels, progress) {
	// By default hc ends a terminal together with its parent. A review goes on when its coordinator has ended.
	// Host exit notes would be a second input path beside Pi, even after a user takes over.
	const lifetime = ["--bg", "--outlive-parent", "--no-notify", "--name", name];
	const program = ["--", launch.executable, ...launch.argv];
	try {
		return await herdrJson("hc", "run", ...lifetime, "--json", "--cwd", launch.cwd, ...labels, ...program);
	} catch (error) {
		if (error.code !== "NAME_TAKEN") {
			throw error;
		}
	}
	const { address, labels: place } = await herdrJson("hc", "get", name, "--json");
	const [space, tab] = [place["herdr.space"], place["herdr.tab"]];
	Object.assign(progress, { terminalStarted: "yes", terminal: address, space, tab });
	return fail(
		"ALREADY_OPEN",
		`Terminal ${address} already has this review. Return to it, or close it to launch again.`,
	);
}

/** Open the job in a new tab. `progress` keeps what is known when a step fails. */
export async function open(space, jobId, launch) {
	const progress = {};
	try {
		const tab = `pi-review-${randomUUID()}`;
		// From here on, a failure does not prove that nothing runs. The labels find a terminal whose address was lost.
		Object.assign(progress, { terminalStarted: "unknown", jobFile: launch.jobFile, title: launch.title, space, tab });
		const labels = ["--label", `herdr.space=${space}`, "--label", `herdr.tab=${tab}`];
		// hc allows 32 characters. The start of the random job ID is enough to tell jobs apart.
		const name = `review-${jobId.slice(0, 25)}`;
		const { address } = await startTerminal(name, launch, labels, progress);
		if (!address) {
			fail("HERDR_FAILED", "hc run did not return a terminal address.");
		}
		Object.assign(progress, { terminalStarted: "yes", terminal: address });
		await waitForPane({ space, tab, terminal: address });
		await herdr("herdr-app", "do", "tab.rename", "--id", tab, "--name", launch.title);
	} catch (error) {
		progress.error = { code: error.code ?? "LAUNCH_FAILED", message: error.message };
		process.exitCode = 1;
	}
	return progress;
}
