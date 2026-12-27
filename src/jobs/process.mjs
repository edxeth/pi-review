import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import { hostname } from "node:os";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * When a process started, in a form that differs after PID reuse or a reboot.
 *
 * @param {number} pid
 * @returns {Promise<string | null | undefined>} Null when no such process runs, undefined when this platform cannot tell.
 */
async function startOf(pid) {
	if (process.platform === "linux") {
		try {
			const [stat, boot] = await Promise.all([
				readFile(`/proc/${pid}/stat`, "utf8"),
				readFile("/proc/sys/kernel/random/boot_id", "utf8"),
			]);
			// The command name (field 2) can contain spaces and parentheses; fields 3 and 22 follow the last one.
			const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			if (fields[0] === "Z" || fields[0] === "X") {
				return null;
			}
			return `${boot.trim()}:${fields[19]}`;
		} catch (error) {
			if (error.code === "ENOENT" || error.code === "ESRCH") {
				return null;
			}
			if (error.code === "EACCES" || error.code === "EPERM") {
				return undefined;
			}
			throw error;
		}
	}
	if (process.platform === "darwin") {
		try {
			// A fixed zone and locale: the text must be equal whoever asks.
			const { stdout } = await run("/bin/ps", ["-o", "stat=,lstart=", "-p", String(pid)], {
				env: { LC_ALL: "C", TZ: "UTC" },
			});
			const [state, ...started] = stdout.trim().split(/\s+/);
			return state.startsWith("Z") ? null : started.join(" ");
		} catch (error) {
			// ps exits 1 without output when the process does not exist.
			if (error.code === 1) {
				return null;
			}
			throw error;
		}
	}
	return undefined;
}

/** Where a PID is meaningful: this machine and, on Linux, this PID namespace. */
async function pidScope() {
	if (process.platform !== "linux") {
		return hostname();
	}
	return `${hostname()} ${await readlink("/proc/self/ns/pid")}`;
}

/**
 * The working directory of each process, as far as this user may see it.
 *
 * @returns {Promise<Array<{pid: number, cwd: string}>>}
 */
export async function workingDirectories() {
	if (process.platform === "linux") {
		const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name)).map(Number);
		const found = await Promise.all(
			pids.map(async (pid) => {
				try {
					return { pid, cwd: await readlink(`/proc/${pid}/cwd`) };
				} catch (error) {
					// It has just ended, or it belongs to somebody else.
					if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) {
						return undefined;
					}
					throw error;
				}
			}),
		);
		return found.filter((entry) => entry !== undefined);
	}
	// Without -b and with -w, lsof reports other users' processes as warnings on stderr only.
	const { stdout } = await run("lsof", ["-w", "-a", "-d", "cwd", "-u", String(process.getuid()), "-F", "pn"], {
		// In the C locale, lsof escapes letters such as "ö", and no path would match.
		env: { ...process.env, LC_ALL: "en_US.UTF-8" },
		maxBuffer: 16 * 1024 * 1024,
	});
	let pid;
	const found = [];
	for (const line of stdout.split("\n")) {
		if (line.startsWith("p")) {
			pid = Number(line.slice(1));
		} else if (line.startsWith("n")) {
			found.push({ pid, cwd: line.slice(1) });
		}
	}
	return found;
}

/**
 * Identify the current process so that another process can later prove whether it still runs.
 *
 * @returns {Promise<{pid: number, scope: string, started: string | null}>}
 */
export async function currentProcess() {
	return { pid: process.pid, scope: await pidScope(), started: (await startOf(process.pid)) ?? null };
}

/**
 * Whether two records name the same process.
 *
 * @param {{pid: number, scope: string, started: string | null}} left
 * @param {{pid: number, scope: string, started: string | null}} right
 * @returns {boolean}
 */
export function isSameProcess(left, right) {
	return left.pid === right.pid && left.scope === right.scope && left.started === right.started;
}

/**
 * Whether a recorded process still runs. "dead" is a proof, not a guess:
 * another machine, container or an unreadable start time gives "unknown".
 *
 * @param {{pid: number, scope: string, started: string | null}} recorded
 * @returns {Promise<"alive" | "dead" | "unknown">}
 */
export async function processState(recorded) {
	if (recorded.scope !== (await pidScope())) {
		return "unknown";
	}
	const started = await startOf(recorded.pid);
	if (started === null) {
		return "dead";
	}
	if (started === undefined || recorded.started === null) {
		return "unknown";
	}
	return started === recorded.started ? "alive" : "dead";
}
