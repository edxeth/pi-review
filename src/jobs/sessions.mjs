import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createExclusive } from "./journal.mjs";
import { currentProcess, isSameProcess, processState } from "./process.mjs";
import { JobError, lastStatus, pathsOf, requireState } from "./state.mjs";

// Private state beside the status of a job:
//   jobs/<id>/open/<session>.json     a Pi session that has the conversation or the worktree of the job open. With
//                                     `fixChoice`, it can start a fix with another model than the one of the review
//   jobs/<id>/open/<session>.close    asks that session to close Pi
//   jobs/<id>/open/<request>.answer   its answer
//
// The status names only the process that ran the review. The conversation can be reopened in another one, and that
// process can go on to other conversations, so neither tells whether the review is still open.

const SESSION = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/;
const POLL_MS = 100;
/** Longer than a session waits for its own answer to settle. */
const ANSWER_MS = 10_000;
/** Pi drains the terminal and lets every extension clean up before it exits. */
const EXIT_MS = 20_000;

/** The file's JSON content, or undefined when it is gone. */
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

/** Whether this call removed the file: of several callers, only one gets true. */
async function claim(path) {
	try {
		await unlink(path);
		return true;
	} catch (error) {
		if (error.code === "ENOENT") {
			return false;
		}
		throw error;
	}
}

/** See sessions.d.mts. */
export async function recordSession(jobId, { conversation }) {
	const directory = pathsOf(await requireState(jobId), jobId).open;
	try {
		await mkdir(directory, { mode: 0o700 });
	} catch (error) {
		if (error.code !== "EEXIST") {
			throw error;
		}
	}
	const session = { directory, id: randomUUID() };
	const record = { process: await currentProcess(), conversation, fixChoice: true };
	await createExclusive(directory, session.id + ".json", record);
	return session;
}

/** See sessions.d.mts. */
export async function forgetSession({ directory, id }) {
	await rm(join(directory, id + ".json"), { force: true });
	await rm(join(directory, id + ".close"), { force: true });
}

/** See sessions.d.mts. */
export async function takeCloseRequest({ directory, id }) {
	const path = join(directory, id + ".close");
	const request = await readIfPresent(path);
	if (request === undefined || !(await claim(path))) {
		return undefined;
	}
	// A request whose sender was stopped must not close Pi later, when nobody expects it.
	return (await processState(request.process)) === "alive" ? { directory, id: request.id } : undefined;
}

/** See sessions.d.mts. */
export async function answerCloseRequest({ directory, id }, refusal) {
	await createExclusive(directory, id + ".answer", { refusal: refusal ?? null });
}

/**
 * Pi sessions that have this job open, or may have. A process that has ended is left out.
 *
 * @returns {Promise<Array<{directory: string, id?: string, conversation: boolean, fixChoice?: true, state: "alive" | "unknown", process: {pid: number}}>>}
 *   Without an `id`, the session was opened by a version of pi-review that cannot answer a request. Without
 *   `fixChoice`, by one that would ignore the model that a fix names.
 */
export async function openSessions(jobId) {
	const state = await requireState(jobId);
	const { open: directory } = pathsOf(state, jobId);
	let names = [];
	try {
		names = await readdir(directory);
	} catch (error) {
		if (error.code !== "ENOENT") {
			throw error;
		}
	}
	const found = [];
	for (const name of names) {
		const record = SESSION.test(name) ? await readIfPresent(join(directory, name)) : undefined;
		if (record) {
			found.push({ directory, id: name.slice(0, -".json".length), ...record });
		}
	}
	// An earlier version records only the process that ran the review. It may still show it, whoever else came later.
	const { owner, detail } = (await lastStatus(state, jobId)).record;
	if (owner && !detail.tracksOpen && !found.some((session) => isSameProcess(session.process, owner))) {
		found.push({ directory, conversation: true, process: owner });
	}
	const checked = await Promise.all(
		found.map(async (session) => ({ ...session, state: await processState(session.process) })),
	);
	return checked.filter((session) => session.state !== "dead");
}

/** Whether the session has let go of the job: its Pi has ended, or has moved on to another conversation. */
export async function isGone(session) {
	return (
		(await readIfPresent(join(session.directory, session.id + ".json"))) === undefined ||
		(await processState(session.process)) === "dead"
	);
}

/** Repeat `check` until it returns something, or return undefined when the time is over. */
export async function poll(timeoutMs, check) {
	for (const end = Date.now() + timeoutMs; ;) {
		const result = await check();
		if (result !== undefined || Date.now() > end) {
			return result;
		}
		await delay(POLL_MS);
	}
}

/**
 * Send a session the request to close and wait for its answer.
 *
 * @returns {Promise<{refusal: string | null} | {gone: true} | undefined>} Undefined when it does not answer.
 */
async function requestClose(session) {
	const request = { id: randomUUID(), process: await currentProcess() };
	const name = session.id + ".close";
	const answerPath = join(session.directory, request.id + ".answer");
	const settled = async () =>
		(await readIfPresent(answerPath)) ?? ((await isGone(session)) ? { gone: true } : undefined);
	let sent = false;
	let answer = await poll(ANSWER_MS, async () => {
		// The name can still be taken by a request that the session has not read yet.
		sent ||= await createExclusive(session.directory, name, request);
		return settled();
	});
	// Withdraw it, or Pi could still close after this command has reported a failure. When it was just read, wait on.
	if (answer === undefined && sent && !(await claim(join(session.directory, name)))) {
		answer = await poll(ANSWER_MS, settled);
	}
	await rm(answerPath, { force: true });
	if (answer?.gone) {
		await rm(join(session.directory, name), { force: true });
	}
	return answer;
}

/** Close the Pi of one session, and wait until its process has ended or it has moved on to another conversation. */
async function closeSession(jobId, session) {
	const refuse = (code, reason) => {
		throw new JobError(code, `The conversation of job ${jobId} ${reason}`, { jobId });
	};
	const { pid } = session.process;
	if (session.state === "unknown") {
		refuse("job-owner-unknown", `was opened by process ${pid}, which cannot be checked from here. Close it there`);
	}
	if (session.id === undefined) {
		refuse("session-unreachable", `may be open in process ${pid} of an earlier pi-review version. Close it there`);
	}
	const answer = await requestClose(session);
	if (answer === undefined) {
		refuse("session-unreachable", `is open in process ${pid}, which did not answer. Close it there`);
	}
	if (answer.gone) {
		return;
	}
	if (answer.refusal !== null) {
		refuse("session-busy", "stays open: " + answer.refusal);
	}
	// Until the process has ended, its worktree is still in use.
	const ended = await poll(EXIT_MS, async () => (await processState(session.process)) === "dead" || undefined);
	if (!ended) {
		refuse("session-unreachable", `is still open: process ${pid} agreed to close but has not. Check its terminal`);
	}
}

/**
 * Close every Pi that shows the conversation of a completed review.
 *
 * @returns {Promise<boolean>} Whether one was open.
 */
export async function endConversation(job) {
	const { phase } = (await lastStatus(await requireState(job.id), job.id)).record;
	if (phase !== "completed") {
		throw new JobError("invalid-transition", `Job ${job.id} is ${phase}. Only a completed review can be ended`, {
			jobId: job.id,
			phase,
		});
	}
	for (let wasOpen = false; ; wasOpen = true) {
		const session = (await openSessions(job.id)).find(({ conversation }) => conversation);
		if (!session) {
			return wasOpen;
		}
		// Look again afterwards: /reload in Pi lets go of the job and takes it up again.
		await closeSession(job.id, session);
	}
}
