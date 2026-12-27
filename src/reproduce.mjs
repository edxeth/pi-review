import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { gitRaw, splitNul } from "./targets/git.mjs";
import { run } from "./targets/process.mjs";

/** See reproduce.d.mts. */
export class ReproduceError extends Error {
	constructor(code, message) {
		super(message);
		this.name = "ReproduceError";
		this.code = code;
		/** @type {string | undefined} */
		this.leftover = undefined;
	}
}

const MiB = 1024 * 1024;
const USER = "65534:65534";
const NANO_CPUS = 1_000_000_000;
const PIDS = 256;
const MEMORY = 2048 * MiB;
const MAX_FILES = 50_000;
const MAX_SOURCE_BYTES = 128 * MiB;
const MAX_ARGUMENTS = 64;
const MAX_COMMAND_CHARACTERS = 4000;
const SETUP_TIMEOUT_MS = 60_000;
const CLEANUP_TIMEOUT_MS = 30_000;
const CLEANUP_ATTEMPTS = 3;
// What the reviewer sees of the output: its start and its end.
const HEAD_BYTES = 4 * 1024;
const TAIL_BYTES = 12 * 1024;

/** See reproduce.d.mts. */
export const DEFAULT_LIMITS = Object.freeze({
	runMs: 120_000,
	outputBytes: 16 * MiB,
	// Longer than a run with every setup step at its own limit.
	orphanMs: 6 * 60_000,
});

/** See reproduce.d.mts. */
export const SANDBOX_SUMMARY = "no network, no host files, 1 CPU, 2 GiB memory, 256 processes";

// Fixed text. The command arrives as positional parameters, so the shell never parses it.
const START_SCRIPT = 'cp -RP /source/. /work || exit 125; exec "$@"';

/** See reproduce.d.mts. */
export function parseCommand(argv) {
	const refuse = (reason) => {
		throw new ReproduceError("INVALID_COMMAND", "The command was not offered to the user: " + reason);
	};
	if (!Array.isArray(argv) || argv.length === 0 || argv.some((arg) => typeof arg !== "string")) {
		refuse("pass the program and its arguments as a list of strings.");
	}
	if (argv.length > MAX_ARGUMENTS) {
		refuse("it has more than " + MAX_ARGUMENTS + " arguments.");
	}
	if (argv.join("").length > MAX_COMMAND_CHARACTERS) {
		refuse("it is longer than " + MAX_COMMAND_CHARACTERS + " characters.");
	}
	// \p{C} also covers bidirectional and zero-width formatting and lone surrogates.
	if (argv.some((arg) => /\p{C}/u.test(arg))) {
		refuse("line breaks, control and invisible characters are not allowed.");
	}
	if (!argv[0].trim() || argv[0].startsWith("-")) {
		refuse("the first item must be a program.");
	}
	return Object.freeze([...argv]);
}

function defaultPlaces() {
	const { uid, homedir } = userInfo();
	return {
		executables: ["/usr/bin/docker", "/usr/local/bin/docker", "/opt/homebrew/bin/docker"],
		sockets: [
			"/run/user/" + uid + "/docker.sock",
			"/var/run/docker.sock",
			path.join(homedir, ".docker/run/docker.sock"),
			path.join(homedir, ".docker/desktop/docker.sock"),
		],
	};
}

/** See reproduce.d.mts. */
export async function locateDocker(places = defaultPlaces()) {
	const uid = process.getuid?.();
	const find = async (candidates, accepts) => {
		for (const candidate of candidates) {
			let real, stats;
			try {
				real = await realpath(candidate);
				stats = await stat(real);
			} catch (error) {
				if (["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) {
					continue;
				}
				throw error;
			}
			if ((stats.uid === 0 || stats.uid === uid) && accepts(stats)) {
				return real;
			}
		}
	};
	const executable = await find(
		places.executables,
		(s) => s.isFile() && (s.mode & 0o111) !== 0 && (s.mode & 0o022) === 0,
	);
	if (!executable) {
		throw new ReproduceError("DOCKER_NOT_FOUND", "No trusted Docker CLI in " + places.executables.join(", ") + ".");
	}
	// The docker group may write to the socket, so only its owner is checked.
	const socket = await find(places.sockets, (s) => s.isSocket());
	if (!socket) {
		throw new ReproduceError("DOCKER_NOT_FOUND", "No local Docker socket in " + places.sockets.join(", ") + ".");
	}
	return { executable, socket };
}

/** Use the CLI with an empty configuration: no contexts, credentials, proxies or plugins of the user. */
async function withClient({ executable, socket }, use) {
	const directory = await mkdtemp(path.join(tmpdir(), "pi-review-docker-"));
	const env = {
		PATH: "/usr/bin:/bin",
		LC_ALL: "C",
		HOME: directory,
		DOCKER_CONFIG: directory,
		DOCKER_HOST: "unix://" + socket,
		DOCKER_CLI_HINTS: "false",
	};
	const attempt = (args, { timeoutMs = SETUP_TIMEOUT_MS, input } = {}) =>
		run(executable, args, { cwd: directory, env, timeoutMs, input });
	const command = async (args, options) => {
		const failed = (reason) => new ReproduceError("DOCKER_FAILED", "docker " + args[0] + " " + reason);
		let result;
		try {
			result = await attempt(args, options);
		} catch (error) {
			throw failed("could not complete (" + (error.code ?? "unknown error") + ").");
		}
		if (result.exitCode !== 0) {
			const denied = /permission denied/i.test(result.stderr) ? " Your user may not use " + socket + "." : "";
			throw failed("failed with exit code " + result.exitCode + "." + denied);
		}
		return result.stdout;
	};
	try {
		return await use({ executable, env, directory, attempt, command });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

/** See reproduce.d.mts. */
export function listImages(docker) {
	return withClient(docker, async ({ command }) => {
		const format = "{{.ID}}\t{{.Repository}}:{{.Tag}}";
		const lines = (await command(["image", "ls", "--no-trunc", "--format", format])).toString("utf8").split("\n");
		return lines.flatMap((line) => {
			const [, id, name] = /^(sha256:[0-9a-f]{64})\t([\u0021-\u007e]{1,300})$/.exec(line) ?? [];
			return id ? [{ id, name: name === "<none>:<none>" ? "(untagged)" : name }] : [];
		});
	});
}

/** One GNU tar entry owned by root. Names and link targets are raw bytes. */
function tarEntry(type, name, mode, content = Buffer.alloc(0), link = Buffer.alloc(0)) {
	const long = (kind, value) =>
		value.length > 100
			? tarEntry(kind, Buffer.from("././@LongLink"), 0o644, Buffer.concat([value, Buffer.alloc(1)]))
			: [];
	const header = Buffer.alloc(512);
	const octal = (value, offset, digits) => header.write(value.toString(8).padStart(digits, "0"), offset, "latin1");
	name.copy(header, 0, 0, 100);
	octal(mode, 100, 7);
	octal(0, 108, 7);
	octal(0, 116, 7);
	octal(content.length, 124, 11);
	octal(0, 136, 11);
	header.write("        ", 148, "latin1");
	header.write(type, 156, "latin1");
	link.copy(header, 157, 0, 100);
	header.write("ustar  \0", 257, "latin1");
	octal(
		header.reduce((sum, byte) => sum + byte, 0),
		148,
		6,
	);
	header[154] = 0;
	return [...long("K", link), ...long("L", name), header, content, Buffer.alloc((512 - (content.length % 512)) % 512)];
}

/**
 * Pack the committed files as they are stored. git archive would apply attributes of the untrusted
 * commit, which can hide files, change their text and run a configured filter on this machine.
 */
async function exportCommit(root, revision) {
	const refuse = (message) => {
		throw new ReproduceError("SOURCE_REFUSED", "The commit cannot be exported: " + message);
	};
	if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) {
		refuse("its revision is not a full commit ID.");
	}
	const listing = await gitRaw(root, ["ls-tree", "-r", "-z", "-l", "--full-tree", revision]);
	// latin1 keeps the bytes of names that are not UTF-8.
	const entries = splitNul(listing, "latin1").map((record) => {
		const [, mode, oid, size, name] = /^(\d{6}) \w+ ([0-9a-f]+) +(\d+|-)\t([^]+)$/.exec(record) ?? [];
		if (!name) {
			refuse("Git returned an unknown tree entry.");
		}
		return { mode, oid, size: Number(size), name };
	});
	const blobs = entries.filter(({ mode }) => mode !== "160000");
	if (entries.length > MAX_FILES) {
		refuse("it has more than " + MAX_FILES + " files.");
	}
	if (blobs.reduce((sum, { size }) => sum + size, 0) > MAX_SOURCE_BYTES) {
		refuse("its files exceed " + MAX_SOURCE_BYTES / MiB + " MiB.");
	}
	const contents = await gitRaw(root, ["cat-file", "--batch"], { input: blobs.map(({ oid }) => oid + "\n").join("") });

	const files = new Set();
	const directories = new Set();
	const parts = [];
	let offset = 0;
	for (const { mode, oid, size, name } of entries) {
		const components = name.split("/");
		if (components.some((part) => ["", ".", "..", ".git"].includes(part.toLowerCase()))) {
			refuse("it has an unsafe path.");
		}
		for (let depth = 1; depth < components.length; depth++) {
			const directory = components.slice(0, depth).join("/");
			if (files.has(directory)) {
				refuse("a path is both a file and a directory.");
			}
			if (directories.has(directory)) {
				continue;
			}
			directories.add(directory);
			parts.push(...tarEntry("5", Buffer.from(directory + "/", "latin1"), 0o755));
		}
		if (files.has(name) || directories.has(name)) {
			refuse("it has the same path twice.");
		}
		files.add(name);
		const bytes = Buffer.from(name, "latin1");
		if (mode === "160000") {
			// A submodule is only a commit ID here. Leave an empty directory, as a plain clone does.
			parts.push(...tarEntry("5", Buffer.concat([bytes, Buffer.from("/")]), 0o755));
			continue;
		}
		const header = Buffer.from(oid + " blob " + size + "\n");
		const start = offset + header.length;
		if (!contents.subarray(offset, start).equals(header)) {
			refuse("a file is missing from this clone.");
		}
		const content = contents.subarray(start, start + size);
		offset = start + size + 1;
		if (mode === "120000") {
			parts.push(...tarEntry("2", bytes, 0o777, undefined, content));
		} else {
			parts.push(...tarEntry("0", bytes, mode === "100755" ? 0o755 : 0o644, content));
		}
	}
	return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

function createArguments(name, image, argv) {
	const [uid, gid] = USER.split(":");
	return [
		["create"],
		["--name", name],
		["--label", "pi-review.reproduction=1"],
		["--pull", "never"],
		["--network", "none"],
		["--read-only"],
		["--user", USER],
		["--cap-drop", "ALL"],
		["--security-opt", "no-new-privileges"],
		["--memory", String(MEMORY)],
		["--memory-swap", String(MEMORY)],
		["--cpus", String(NANO_CPUS / 1e9)],
		["--pids-limit", String(PIDS)],
		["--ulimit", "core=0"],
		["--log-driver", "none"],
		["--no-healthcheck"],
		// Root owns the files in this volume and the command runs as nobody, so it can fill only the two tmpfs.
		["--mount", "type=volume,dst=/source,volume-nocopy=true"],
		["--tmpfs", "/work:rw,exec,nosuid,nodev,size=" + 512 * MiB + ",mode=0755,uid=" + uid + ",gid=" + gid],
		["--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=" + 256 * MiB + ",mode=1777"],
		["--workdir", "/work"],
		["--env", "HOME=/tmp"],
		["--entrypoint", "/bin/sh"],
		[image],
		["-c", START_SCRIPT, "sh", ...argv],
	].flat();
}

async function inspect(client, name) {
	const text = (await client.command(["container", "inspect", name])).toString("utf8");
	try {
		const [container] = JSON.parse(text);
		if (container?.HostConfig && container.Config && container.State && container.Mounts) {
			return container;
		}
	} catch {
		// Reported below, like JSON of an unknown shape.
	}
	throw new ReproduceError("DOCKER_FAILED", "docker container inspect returned an unknown answer.");
}

/** A daemon drops limits that its kernel does not support, with only a warning. */
function assertSandboxed({ HostConfig: host, Config: config, Mounts: mounts }) {
	if (mounts.length !== 1) {
		throw new ReproduceError(
			"IMAGE_REFUSED",
			"This image declares its own volumes, which have no size limit. Choose another image.",
		);
	}
	const enforced =
		mounts[0].Type === "volume" &&
		mounts[0].Destination === "/source" &&
		!host.Binds?.length &&
		host.NetworkMode === "none" &&
		host.Privileged === false &&
		host.ReadonlyRootfs === true &&
		host.CapDrop?.includes("ALL") &&
		host.Memory === MEMORY &&
		host.NanoCpus === NANO_CPUS &&
		host.PidsLimit === PIDS &&
		config.User === USER;
	if (!enforced) {
		throw new ReproduceError("SANDBOX_UNAVAILABLE", "Docker did not apply every isolation setting and resource limit.");
	}
}

/** Remove the container from outside also when this process is killed during a run. */
async function startWatchdog({ executable, env }, name, orphanMs) {
	const script = 'sleep "$1"; shift; exec "$@"';
	const seconds = String(Math.ceil(orphanMs / 1000));
	const args = ["-c", script, "sh", seconds, executable, "rm", "--force", "--volumes", name];
	const child = spawn("/bin/sh", args, { cwd: "/", env, detached: true, stdio: "ignore" });
	try {
		await once(child, "spawn");
	} catch {
		throw new ReproduceError("SANDBOX_UNAVAILABLE", "The cleanup process could not be started.");
	}
	child.unref();
	return () => killGroup(child);
}

function killGroup(child) {
	if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch (error) {
		if (error.code !== "ESRCH") {
			throw error;
		}
	}
}

/** Quote untrusted output line by line, so that it cannot imitate the text around it. */
function quote(bytes) {
	// Node 22.19 and 24.19 can swallow visible text between a color code and a later
	// bell. Strip the complete CSI sequence first, then handle other terminal controls.
	const plain = bytes.toString("utf8").replaceAll(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "");
	const text = stripVTControlCharacters(plain)
		.replaceAll("\r\n", "\n")
		.replaceAll(/[^\P{C}\n\t]/gu, "\uFFFD");
	return text.replace(/\n$/, "").replaceAll(/^/gm, "> ");
}

/** Start the container and follow it until it ends or a limit or the user stops it. */
function follow({ executable, env, directory }, name, { runMs, outputBytes }, signal) {
	return new Promise((resolve, reject) => {
		const startedAt = performance.now();
		const child = spawn(executable, ["start", "--attach", name], {
			cwd: directory,
			env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let outcome = "finished";
		let bytes = 0;
		let head = Buffer.alloc(0);
		let tail = Buffer.alloc(0);
		// This ends only the client. Removing the container ends the command.
		const stop = (reason) => {
			if (outcome !== "finished") {
				return;
			}
			outcome = reason;
			killGroup(child);
		};
		const cancel = () => stop("cancelled");
		const timer = setTimeout(() => stop("timed-out"), runMs);
		const settle = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", cancel);
		};
		const collect = (chunk) => {
			bytes += chunk.length;
			const missing = HEAD_BYTES - head.length;
			if (missing > 0) {
				head = Buffer.concat([head, chunk.subarray(0, missing)]);
			}
			tail = Buffer.concat([tail, chunk.subarray(Math.max(0, missing))]).subarray(-TAIL_BYTES);
			if (bytes > outputBytes) {
				stop("output-limit");
			}
		};
		child.stdout.on("data", collect);
		child.stderr.on("data", collect);
		signal.addEventListener("abort", cancel, { once: true });
		if (signal.aborted) {
			cancel();
		}
		child.on("error", () => {
			settle();
			reject(new ReproduceError("DOCKER_FAILED", "docker start could not be started."));
		});
		child.on("close", () => {
			settle();
			const omitted = bytes - head.length - tail.length;
			const output =
				omitted > 0
					? quote(head) + "\n[" + omitted + " bytes left out]\n" + quote(tail)
					: bytes > 0
						? quote(Buffer.concat([head, tail]))
						: "";
			resolve({ outcome, output, outputBytes: bytes, durationMs: Math.round(performance.now() - startedAt) });
		});
	});
}

/** Remove the container with its volume. Only an answer that it is gone counts. */
async function removeContainer(client, name) {
	for (let attempt = 0; attempt < CLEANUP_ATTEMPTS; attempt++) {
		try {
			await client.attempt(["rm", "--force", "--volumes", name], { timeoutMs: CLEANUP_TIMEOUT_MS });
			const args = ["container", "ls", "--all", "--quiet", "--filter", "name=" + name];
			const left = await client.attempt(args, { timeoutMs: CLEANUP_TIMEOUT_MS });
			if (left.exitCode === 0 && left.stdout.length === 0) {
				return true;
			}
		} catch {
			// A client that hangs or cannot start is one failed attempt. The caller reports the container.
		}
	}
	return false;
}

/** See reproduce.d.mts. */
export async function runCommand(docker, { root, revision, image, argv, signal, limits = DEFAULT_LIMITS }) {
	const command = parseCommand(argv);
	if (!/^sha256:[0-9a-f]{64}$/.test(image)) {
		throw new ReproduceError("IMAGE_REFUSED", "The image is not a full local image ID.");
	}
	const assertWanted = () => {
		if (signal.aborted) {
			throw new ReproduceError("CANCELLED", "The run was cancelled before the command started.");
		}
	};
	const archive = await exportCommit(root, revision);
	assertWanted();

	return withClient(docker, async (client) => {
		const name = "pi-review-" + randomUUID();
		const stopWatchdog = await startWatchdog(client, name, limits.orphanMs);
		const execute = async () => {
			// These steps are short and are not interrupted: a client killed halfway could leave a late container.
			await client.command(createArguments(name, image, command));
			assertSandboxed(await inspect(client, name));
			assertWanted();
			await client.command(["cp", "-", name + ":/source"], { input: archive });
			assertWanted();
			const followed = await follow(client, name, limits, signal);
			if (followed.outcome !== "finished") {
				return followed;
			}
			const { State: state } = await inspect(client, name);
			if (state.Running !== false || !Number.isInteger(state.ExitCode)) {
				throw new ReproduceError("DOCKER_FAILED", "Docker lost the connection to the command before it ended.");
			}
			if (!state.StartedAt || state.StartedAt.startsWith("0001-")) {
				throw new ReproduceError("IMAGE_REFUSED", "The container did not start. The image needs /bin/sh and cp.");
			}
			return { ...followed, exitCode: state.ExitCode, oomKilled: state.OOMKilled === true };
		};
		const [settled] = await Promise.allSettled([execute()]);
		const leftover = (await removeContainer(client, name)) ? undefined : name;
		// Otherwise the watchdog tries once more later.
		if (leftover === undefined) {
			stopWatchdog();
		}
		if (settled.status === "fulfilled") {
			return { ...settled.value, leftover };
		}
		if (settled.reason instanceof ReproduceError) {
			settled.reason.leftover = leftover;
		}
		throw settled.reason;
	});
}
