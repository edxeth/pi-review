import { channel } from "node:diagnostics_channel";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { cancellation, cancelled, run, TargetError } from "./process.mjs";

// The commands that take turns are stopped after 10 minutes. A waiter outlasts two of them that hang and a batch besides.
const WAIT_MS = 30 * 60_000;
const POLL_MS = 100;

/** Tells a test that a command has found the turn taken. */
const turnTaken = channel("pi-review:turn-taken");

/**
 * Lock the common Git directory itself, so that no file has to be created, changed or removed there.
 *
 * @returns {Promise<import("node:fs/promises").FileHandle | undefined>} Undefined when it is locked already.
 */
export async function lock(commonDir, timeoutMs) {
	if (process.platform !== "linux") {
		// 0x20 is O_EXLOCK of macOS, for which Node has no name.
		return open(commonDir, constants.O_RDONLY | constants.O_NONBLOCK | 0x20);
	}
	const handle = await open(commonDir, constants.O_RDONLY);
	let exitCode;
	try {
		// flock(1) locks the open file that it shares with us. The lock lasts until we close it or end.
		({ exitCode } = await run("flock", ["-n", "3"], {
			cwd: commonDir,
			env: process.env,
			timeoutMs,
			inherit: handle.fd,
		}));
	} finally {
		if (exitCode !== 0) {
			await handle.close();
		}
	}
	// 1 means locked by another process. This is the flock of util-linux: BusyBox also returns 1 when locking fails.
	if (exitCode > 1) {
		throw new Error(`flock failed with exit code ${exitCode}`);
	}
	return exitCode === 0 ? handle : undefined;
}

/** Try once to take the turn, and give every failure but a cancellation a code of its own. */
async function tryToTake(attempt, commonDir, operation, timeoutMs) {
	try {
		return await attempt(commonDir, timeoutMs);
	} catch (error) {
		// macOS reports a locked file as EAGAIN. TIMEOUT: flock used up the rest of the wait.
		if (error.code === "EAGAIN" || error.code === "TIMEOUT") {
			return undefined;
		}
		if (error.code === "CANCELLED") {
			throw error;
		}
		if (error.code === "FLOCK_NOT_FOUND") {
			throw new TargetError(
				"FLOCK_NOT_FOUND",
				`flock is not installed or not on PATH. pi-review needs it to run ${operation}.`,
			);
		}
		throw new TargetError(
			"TURN_FAILED",
			`${operation} was not started: ${commonDir} cannot be locked (${error.message}).`,
		);
	}
}

/**
 * Unlock, and return the error if that fails. It is not thrown, because Git's exit starts this while nobody waits for it
 * yet: Node would end the process for an unhandled rejection. Whoever ends the turn must report it with `notReleased`.
 */
const unlock = (turn) =>
	turn.close().then(
		() => undefined,
		(error) => error,
	);

/** Report a failed unlock, together with the failure that came before it. */
function notReleased(commonDir, operation, error, earlier) {
	const before = earlier ? ` Before that: ${earlier.message}` : "";
	return new TargetError(
		"TURN_NOT_RELEASED",
		`${commonDir} could not be unlocked after the turn of ${operation} (${error.message}). If it is still locked, other reviews in this repository wait until this process ends.${before}`,
		{ cause: earlier },
	);
}

async function takeTurn(commonDir, operation, { now, attempt }) {
	const deadline = now() + WAIT_MS;
	const remaining = () => Math.max(1, deadline - now());
	const isOver = () => now() >= deadline;
	for (;;) {
		// Not left to `run`: on macOS nothing else here notices a cancellation.
		if (cancellation.getStore()?.aborted) {
			throw cancelled();
		}
		// A file system call that stalls in an attempt cannot be interrupted, so the wait can then end late.
		const turn = isOver() ? undefined : await tryToTake(attempt, commonDir, operation, remaining());
		if (isOver()) {
			const busy = new TargetError(
				"REPOSITORY_BUSY",
				`${operation} was not started: other Git commands of pi-review in ${commonDir} took longer than ${WAIT_MS / 1000} s.`,
			);
			const failure = turn && (await unlock(turn));
			throw failure ? notReleased(commonDir, operation, failure, busy) : busy;
		}
		if (turn) {
			return turn;
		}
		turnTaken.publish({ commonDir, operation });
		await sleep(Math.min(POLL_MS, remaining()));
	}
}

/** See targets.d.mts. Only a test gives the last argument, to control the time and the attempts. */
export async function inTurn(commonDir, operation, work, { now = () => performance.now(), attempt = lock } = {}) {
	const turn = await takeTurn(commonDir, operation, { now, attempt });
	let unlocking;
	// Git's exit and the end of `work` both call this. A second close() would not wait for the first one.
	const endTurn = () => (unlocking ??= unlock(turn));
	const release = async (earlier) => {
		const failure = await endTurn();
		if (failure) {
			throw notReleased(commonDir, operation, failure, earlier);
		}
	};
	let result;
	try {
		result = await work(endTurn);
	} catch (error) {
		// Any failure of Git or of the checks before it. It goes on to the caller, alone or as the cause.
		await release(error);
		throw error;
	}
	await release();
	return result;
}
