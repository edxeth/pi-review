import { setTimeout as delay } from "node:timers/promises";
import { digest, JobError, lastStatus, readStatus, requireState } from "./state.mjs";

const POLL_MS = 1000;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
/** Phases in which nothing more happens without a new request. "refused" occurs only for a fix. */
const ENDED = new Set(["completed", "cancelled", "failed", "interrupted", "refused"]);
const MARK = /^[0-9a-f]{12}\.\d+\.[a-z]+$/;
const CODE = /^[\w-]{1,64}$/;

/** Names one state of one review or fix. The number tells a second question or failure from the first. */
const markOf = (identity, seq, phase) => `${digest(identity).slice(0, 12)}.${seq}.${phase}`;

/**
 * The status of a review with the number of its journal entry.
 *
 * A process can write its last status and end while this reads. An entry that is still the newest after its process was
 * found dead is really the last one; otherwise a completed review would be reported as interrupted.
 */
async function readReview(job) {
	const state = await requireState(job.id);
	for (;;) {
		const before = await lastStatus(state, job.id);
		const { phase, attempt, detail } = await readStatus(job);
		const after = await lastStatus(state, job.id);
		if (before?.seq === after?.seq) {
			const code = CODE.test(detail.code) ? { code: detail.code } : {};
			return { mark: markOf([job.id], after.seq, phase), entry: { id: job.id, phase, attempt, ...code } };
		}
	}
}

async function readAll(job, readFix, fixId) {
	const fix = await readFix?.(job, fixId);
	const fixes = [];
	if (fix) {
		const { id, phase, at } = fix;
		// A fix can ask several times, but it ends only once.
		const seq = phase === "waiting" ? Date.parse(at) : 0;
		fixes.push({ mark: markOf([job.id, id], seq, phase), entry: { id: job.id, fix: id, phase } });
	}
	if (fixId === undefined) {
		return [await readReview(job), ...fixes];
	}
	if (!fix) {
		throw new JobError("fix-not-found", `Review ${job.id} has no fix ${fixId}`, { jobId: job.id });
	}
	return fixes;
}

function checkOptions(jobs, after, timeoutMs) {
	if (jobs.length === 0) {
		throw new JobError("invalid-options", "Waiting needs at least one job");
	}
	if (!(timeoutMs >= 0 && timeoutMs <= MAX_TIMEOUT_MS)) {
		throw new JobError("invalid-options", `The timeout must be from 0 to ${MAX_TIMEOUT_MS} ms, not ${timeoutMs}`);
	}
	const marks = after === "" ? [] : after.split(",");
	if (!marks.every((mark) => MARK.test(mark))) {
		throw new JobError("invalid-cursor", "The cursor is not one that an earlier wait returned");
	}
	return new Set(marks);
}

/** See wait.d.mts. */
export async function waitForJobs(jobs, { after = "", timeoutMs = DEFAULT_TIMEOUT_MS, signal, readFix, fixId } = {}) {
	const seen = checkOptions(jobs, after, timeoutMs);
	if (fixId !== undefined && (!readFix || jobs.length > 1)) {
		throw new JobError("invalid-options", "Waiting for one fix needs its review alone, and readFix");
	}
	const unique = Array.from(new Map(jobs.map((job) => [job.id, job])).values());
	const end = performance.now() + timeoutMs;
	for (;;) {
		signal?.throwIfAborted();
		const found = (await Promise.all(unique.map((job) => readAll(job, readFix, fixId)))).flat();
		const notable = found.filter(({ entry }) => ENDED.has(entry.phase) || entry.phase === "waiting");
		const news = notable.filter(({ mark }) => !seen.has(mark));
		const left = end - performance.now();
		let reason;
		if (news.length > 0) {
			reason = "attention";
		} else if (found.every(({ entry }) => ENDED.has(entry.phase))) {
			reason = "finished";
		} else if (left <= 0) {
			reason = "timeout";
		}
		if (reason) {
			return {
				reason,
				events: news.map(({ mark, entry }) => ({ ...entry, mark })),
				pending: found
					.filter(({ entry }) => !ENDED.has(entry.phase) && !news.some((n) => n.entry === entry))
					.map(({ entry }) => entry),
				cursor: notable.map(({ mark }) => mark).join(","),
			};
		}
		await delay(Math.min(POLL_MS, left), undefined, { signal });
	}
}
