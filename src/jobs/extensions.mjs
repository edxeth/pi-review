import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../targets/process.mjs";
import { JobError } from "./state.mjs";

// Public types and behavior are documented in extensions.d.mts.

/** Starts the line on which list-extensions.ts answers. */
const LIST_MARKER = "pi-review-extensions:";
const LIST_TIMEOUT_MS = 60_000;

const LISTER = fileURLToPath(new URL("../extension/list-extensions.ts", import.meta.url));
const OWN_EXTENSION = join(dirname(LISTER), "..", "..", "review.ts");

/**
 * Start Pi in a new private folder. Not in the caller's, which can hold project settings that Pi would look at, and not
 * in the shared temporary folder: Bun runs the bunfig.toml of the folder that it starts in, whoever wrote it.
 */
async function runLister() {
	const args = ["--offline", "--no-extensions", "--extension", LISTER, "--help"];
	const cwd = await mkdtemp(join(tmpdir(), "pi-review-"));
	try {
		return await run("pi", args, { cwd, env: process.env, timeoutMs: LIST_TIMEOUT_MS });
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

async function ask() {
	const { exitCode, stdout } = await runLister();
	const line = stdout
		.toString("utf8")
		.split("\n")
		.find((text) => text.startsWith(LIST_MARKER));
	if (exitCode !== 0 || line === undefined) {
		throw new JobError(
			"extensions-unknown",
			`Pi did not list your extensions (exit code ${exitCode}), so the review cannot leave out the excluded ones. Check that pi starts`,
		);
	}
	return JSON.parse(line.slice(LIST_MARKER.length));
}

let asked;

/** Let the `pi` on PATH list the extensions, for a process that is not Pi. Once, because it takes a start of Pi. */
function askPi() {
	asked ??= ask();
	return asked;
}

/** See extensions.d.mts. */
export async function extensionArguments(excluded, listExtensions = askPi) {
	if (!excluded?.length) {
		return [];
	}
	const installed = await listExtensions();
	const own = installed.find(({ name, isOwn }) => isOwn && excluded.includes(name));
	if (own) {
		throw new JobError(
			"invalid-options",
			`The review settings exclude ${own.name}, which is pi-review itself (${own.root}). It runs the review, so remove that entry`,
		);
	}
	const kept = installed.filter(({ name, enabled }) => enabled && !excluded.includes(name));
	const paths = kept.map(({ path }) => path);
	// Pi can have it from a command line option only, as during development.
	if (!kept.some(({ isOwn }) => isOwn)) {
		paths.push(OWN_EXTENSION);
	}
	return ["--no-extensions", ...paths.flatMap((path) => ["--extension", path])];
}
