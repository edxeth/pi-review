import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

/** An expected failure. `code` is stable, `message` is safe to show: it never carries command output. */
export class TargetError extends Error {
	/**
	 * @param {string} code - Stable machine-readable code.
	 * @param {string} message - Safe text that names the operation and the remedy.
	 * @param {ErrorOptions} [options] - The `cause`, when another failure came first.
	 */
	constructor(code, message, options) {
		super(message, options);
		this.name = "TargetError";
		this.code = code;
	}
}

/**
 * The AbortSignal that stops every program started inside `cancellation.run(signal, work)`.
 *
 * @type {AsyncLocalStorage<AbortSignal | undefined>}
 */
export const cancellation = new AsyncLocalStorage();
export const cancelled = () => new TargetError("CANCELLED", "Cancelled.");

const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const KILL_GRACE_MS = 2000;

/** @type {Set<number>} */
const runningGroups = new Set();
let exitCleanupInstalled = false;

function killGroup(pid, signal) {
	try {
		process.kill(-pid, signal);
	} catch (error) {
		if (error.code !== "ESRCH" && error.code !== "EPERM") {
			throw error;
		}
	}
}

/**
 * Drop empty and relative PATH entries, so that a repository used as cwd cannot supply the executable.
 *
 * @param {string | undefined} value - The inherited PATH.
 * @returns {string} The absolute entries.
 */
function absolutePath(value) {
	return (value ?? "")
		.split(path.delimiter)
		.filter((entry) => path.isAbsolute(entry))
		.join(path.delimiter);
}

function isProgram(file) {
	try {
		accessSync(file, constants.X_OK);
		return statSync(file).isFile();
	} catch {
		return false;
	}
}

/**
 * The absolute path of a program, or undefined when no absolute entry of PATH has it.
 *
 * @param {string} name
 * @returns {string | undefined}
 */
export function findProgram(name) {
	const folders = absolutePath(process.env.PATH).split(path.delimiter).filter(Boolean);
	return folders.map((folder) => path.join(folder, name)).find((file) => isProgram(file));
}

/**
 * Run one program without a shell or a controlling terminal, so that it cannot prompt.
 *
 * @param {string} executable - Program name, found on the absolute entries of PATH.
 * @param {readonly string[]} args - Argument array.
 * @param {{cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, input?: Buffer | string, inherit?: number,
 *   onExit?: () => void}} options - Execution options. The program gets the open file `inherit` as descriptor 3. `onExit`
 *   is called when it has ended, which can be before its descendants have closed its output and this call returns.
 * @returns {Promise<{exitCode: number, stdout: Buffer, stderr: string}>} The result, also for a nonzero exit.
 */
export async function run(executable, args, { cwd, env, timeoutMs, input, inherit, onExit = () => {} }) {
	const signal = cancellation.getStore();
	const cwdStats = await stat(cwd).catch(() => null);
	if (!cwdStats?.isDirectory()) {
		throw new TargetError("INVALID_CWD", "The working directory does not exist.");
	}

	if (signal?.aborted) {
		throw cancelled();
	}

	return new Promise((resolve, reject) => {
		// detached starts a new session. Without /dev/tty, ssh and credential helpers cannot prompt,
		// and a timeout can stop the whole process group.
		const child = spawn(executable, args, {
			cwd,
			// Bun would search a default of its own for an empty PATH, so name a directory that does not exist.
			env: { ...env, PATH: absolutePath(env.PATH) || "/nonexistent" },
			detached: true,
			stdio: ["pipe", "pipe", "pipe", ...(inherit === undefined ? [] : [inherit])],
		});
		child.on("exit", () => onExit());
		const label = `${executable} ${args[0] ?? ""}`.trim();
		/** @type {Buffer[]} */
		const stdout = [];
		/** @type {Buffer[]} */
		const stderr = [];
		let bytes = 0;
		/** @type {TargetError | undefined} */
		let failure;
		/** @type {NodeJS.Timeout | undefined} */
		let forceKill;

		if (child.pid !== undefined) {
			runningGroups.add(child.pid);
			if (!exitCleanupInstalled) {
				exitCleanupInstalled = true;
				process.once("exit", () => {
					for (const pid of runningGroups) {
						killGroup(pid, "SIGTERM");
					}
				});
			}
		}

		const stop = (error) => {
			if (failure || child.pid === undefined) {
				return;
			}
			failure = error;
			const { pid } = child;
			killGroup(pid, "SIGTERM");
			forceKill = setTimeout(() => killGroup(pid, "SIGKILL"), KILL_GRACE_MS);
		};
		const timer = setTimeout(
			() => stop(new TargetError("TIMEOUT", `${label} did not finish within ${timeoutMs / 1000} s.`)),
			timeoutMs,
		);
		const cancel = () => stop(cancelled());
		signal?.addEventListener("abort", cancel, { once: true });
		const collect = (chunks) => (chunk) => {
			bytes += chunk.length;
			if (bytes > MAX_OUTPUT_BYTES) {
				stop(new TargetError("OUTPUT_TOO_LARGE", `${label} returned too much output.`));
			} else {
				chunks.push(chunk);
			}
		};
		const settle = () => {
			clearTimeout(timer);
			clearTimeout(forceKill);
			signal?.removeEventListener("abort", cancel);
			if (child.pid !== undefined) {
				runningGroups.delete(child.pid);
			}
		};

		child.stdout.on("data", collect(stdout));
		child.stderr.on("data", collect(stderr));
		// The program may exit before it has read all input. Its exit status reports that case.
		child.stdin.on("error", () => {});
		child.stdin.end(input);
		child.on("error", (error) => {
			settle();
			const missing = /** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT";
			reject(
				missing
					? new TargetError(`${executable.toUpperCase()}_NOT_FOUND`, `${executable} is not installed or not on PATH.`)
					: new TargetError("SPAWN_FAILED", `${label} could not be started.`),
			);
		});
		child.on("close", (code, signal) => {
			settle();
			if (failure) {
				reject(failure);
			} else if (code === null) {
				reject(new TargetError("KILLED", `${label} was stopped by ${signal}.`));
			} else {
				resolve({ exitCode: code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString("utf8") });
			}
		});
	});
}
