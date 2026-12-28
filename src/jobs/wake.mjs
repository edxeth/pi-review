import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createExclusive } from "./journal.mjs";
import { currentProcess, processState } from "./process.mjs";
import { digest, findState, openState } from "./state.mjs";

// Private state of the Pi sessions that coordinate reviews, apart from the jobs themselves:
//   receivers/<session>.<random>.json   a running Pi that can wake this session
//   watches/<session>/jobs/<id>.json    a job whose news this session asked for
//   watches/<session>/seen/<mark>.json  news that this session has, see wait.mjs
// <session> is a digest of Pi's session ID.

const POLL_MS = 200;
/** Longer than a running Pi takes to notice a new state directory or to load its extensions again. */
const RECEIVER_MS = 5000;

const keyOf = (sessionId) => digest(sessionId).slice(0, 32);

const watchesOf = (state, key) => join(state, "watches", key, "jobs");
const seenOf = (state, key) => join(state, "watches", key, "seen");

/** Names in a directory without their ".json", or none when it does not exist. */
async function namesIn(directory) {
	try {
		return (await readdir(directory)).filter((name) => /^[^.].*\.json$/.test(name)).map((name) => name.slice(0, -5));
	} catch (error) {
		if (error.code === "ENOENT") {
			return [];
		}
		throw error;
	}
}

/** The file's JSON content, or undefined when another process has just removed it. */
async function readIfPresent(path) {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch (error) {
		if (error.code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
}

/** See wake.d.mts. */
export async function receiveWakes(sessionId) {
	const state = await findState();
	if (state === undefined) {
		return undefined;
	}
	const directory = join(state, "receivers");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const name = `${keyOf(sessionId)}.${randomUUID()}.json`;
	await createExclusive(directory, name, { process: await currentProcess() });
	return { sessionId, file: join(directory, name) };
}

/** See wake.d.mts. */
export async function stopReceiving({ file }) {
	await rm(file, { force: true });
}

/** Keys of the sessions that a running Pi has open. `states` tells which processes count as running. */
async function receivingKeys(state, states) {
	const directory = join(state, "receivers");
	const keys = await Promise.all(
		(await namesIn(directory)).map(async (name) => {
			const record = await readIfPresent(join(directory, name + ".json"));
			return record && states.includes(await processState(record.process)) ? name.split(".")[0] : undefined;
		}),
	);
	return new Set(keys.filter((key) => key !== undefined));
}

/** See wake.d.mts. */
export async function watchJobs(jobs, { sessionId }) {
	if (!sessionId) {
		return { notifies: false };
	}
	const state = await openState();
	const key = keyOf(sessionId);
	for (const end = performance.now() + RECEIVER_MS; !(await receivingKeys(state, ["alive"])).has(key);) {
		if (performance.now() > end) {
			return { notifies: false };
		}
		await delay(POLL_MS);
	}
	const directory = watchesOf(state, key);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	await Promise.all(jobs.map(({ id, file }) => createExclusive(directory, id + ".json", { file })));
	return { notifies: true };
}

/** See wake.d.mts. */
export async function unwatchJobs(jobs, { sessionId }) {
	if (!sessionId) {
		return;
	}
	const directory = watchesOf(await openState(), keyOf(sessionId));
	await Promise.all(jobs.map(({ id }) => rm(join(directory, id + ".json"), { force: true })));
}

/** See wake.d.mts. */
export async function isWatchedByOthers(job, { sessionId } = {}) {
	const state = await openState();
	const others = await receivingKeys(state, ["alive", "unknown"]);
	others.delete(sessionId && keyOf(sessionId));
	const watched = await Promise.all(
		Array.from(others, async (key) => (await namesIn(watchesOf(state, key))).includes(job.id)),
	);
	return watched.includes(true);
}

/** See wake.d.mts. */
export async function watchedJobs({ sessionId }) {
	const directory = watchesOf(await openState(), keyOf(sessionId));
	const watched = await Promise.all(
		(await namesIn(directory)).map(async (id) => {
			const record = await readIfPresent(join(directory, id + ".json"));
			return record && { id, file: record.file };
		}),
	);
	return watched.filter((job) => job !== undefined);
}

/** See wake.d.mts. */
export async function unseen(events, { sessionId }) {
	const seen = await namesIn(seenOf(await openState(), keyOf(sessionId)));
	return events.filter(({ mark }) => !seen.includes(mark));
}

/** See wake.d.mts. */
export async function acknowledge(events, { sessionId }) {
	if (!sessionId || events.length === 0) {
		return;
	}
	const directory = seenOf(await openState(), keyOf(sessionId));
	await mkdir(directory, { recursive: true, mode: 0o700 });
	await Promise.all(events.map(({ mark }) => createExclusive(directory, mark + ".json", {})));
}
