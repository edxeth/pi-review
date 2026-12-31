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

async function ask() {
	const args = ["--offline", "--no-extensions", "--extension", LISTER, "--help"];
	// Not in the caller's directory, which can hold project settings that Pi would look at.
	const { exitCode, stdout } = await run("pi", args, {
		cwd: tmpdir(),
		env: process.env,
		timeoutMs: LIST_TIMEOUT_MS,
	});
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
