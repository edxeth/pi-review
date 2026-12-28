import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { readStatus, verifyJob, writeStatus } from "../../../../src/jobs/jobs.mjs";

export function interactive() {
	return !!(process.stdin.isTTY && process.stdout.isTTY);
}

function requireTerminal() {
	if (!interactive()) {
		throw Object.assign(new Error("An interactive terminal is required. Use --prepare to get a launch description."), {
			code: "USAGE",
		});
	}
}

/** Show a saved conversation in this terminal until the user leaves it. */
export async function showConversation({ executable, argv, cwd }) {
	requireTerminal();
	const [code] = await once(spawn(executable, argv, { cwd, stdio: "inherit", shell: false }), "exit");
	if (code !== 0) {
		throw new Error("Pi exited with code " + code + ".");
	}
}

export async function start(job, launch) {
	requireTerminal();
	await verifyJob(job);
	await writeStatus(job, "launched");
	const child = spawn(launch.executable, launch.argv, { cwd: launch.cwd, stdio: "inherit", shell: false });
	// Observe spawn errors immediately, even while the status read is still pending.
	const exit = once(child, "exit").then(
		([code]) => ({ code }),
		(error) => ({ error }),
	);
	// Wait for the extension, not for a terminal title or Pi's exit code.
	// There is no time limit: Pi may first ask the user whether to trust the project.
	let accepted = false;
	try {
		for (;;) {
			const phase = (await readStatus(job)).phase;
			if (["accepted", "active", "waiting", "completed"].includes(phase)) {
				accepted = true;
				break;
			}
			if (["failed", "cancelled", "interrupted"].includes(phase)) {
				break;
			}
			if (await Promise.race([exit.then(() => true), delay(200, false)])) {
				// Pi may have accepted and finished since the last poll.
				accepted = (await readStatus(job)).phase === "completed";
				break;
			}
		}
		if (!accepted) {
			if (child.pid && child.exitCode === null) {
				child.kill();
			}
			const outcome = await exit;
			if (outcome.error) {
				throw outcome.error;
			}
			const { detail } = await readStatus(job);
			throw new Error(detail.message ?? "No review acknowledgement. Inspect job " + job.id + " before retrying.");
		}
		const { code } = await exit;
		const state = await readStatus(job);
		if (code !== 0 || state.phase !== "completed") {
			throw new Error("Pi exited without completing the review: " + state.phase);
		}
	} catch (error) {
		if (!accepted && (await readStatus(job)).phase === "launched") {
			await writeStatus(job, "failed", { code: "LAUNCH_FAILED", message: String(error.message).slice(0, 512) });
		}
		throw error;
	}
}
