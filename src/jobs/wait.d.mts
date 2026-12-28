import type { Job, Phase } from "./jobs.mjs";

/** What the wait needs to know about a fix. `requested` and `active` need no attention; `waiting` is an open question. */
export type FixStatus = {
	readonly id: string;
	readonly phase: "requested" | "active" | "waiting" | "completed" | "cancelled" | "failed" | "interrupted" | "refused";
	/** ISO 8601 time of the last change. It tells a second question from the first. */
	readonly at: string;
};

/**
 * Reads this fix of a review, or its newest without an ID, or null. It must not call a fix interrupted that ended just
 * before its process.
 */
export type ReadFix = (job: Job, fixId?: string) => Promise<FixStatus | null>;

/** IDs and states only: no text of the target, the report or the request. */
export type Entry =
	| {
			/** Job ID. */
			readonly id: string;
			readonly fix?: undefined;
			readonly phase: Phase;
			readonly attempt: number;
			/** Error code of the phase. */
			readonly code?: string;
	  }
	| { readonly id: string; readonly fix: string; readonly phase: FixStatus["phase"] };

export type JobEvent = Entry & {
	/** Names this state of this review or fix. A cursor is a list of marks. */
	readonly mark: string;
};

export type WaitResult = {
	/** `finished`: everything has ended, and `after` covers all of it. A longer wait would bring nothing. */
	readonly reason: "attention" | "finished" | "timeout";
	/** Everything new that needs attention: a review or fix that ended, or one with a question open for a person. */
	readonly events: Array<JobEvent>;
	/** What has not ended, except for `events`. A question that `after` covers is listed as `waiting`. */
	readonly pending: Array<Entry>;
	/** Pass it as `after` to wait for the next news of the same jobs. Repeating the old cursor repeats the events. */
	readonly cursor: string;
};

export type WaitOptions = {
	readonly after?: string;
	/** Default one minute, at most a day. 0 looks once. */
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
	/** Without it, only the reviews count. */
	readonly readFix?: ReadFix;
	/** Wait for this fix of a single review only, not for the review itself. Needs `readFix`. */
	readonly fixId?: string;
};

/**
 * Wait until any of these reviews needs attention. Reads their recorded state, so nothing that happened before the call
 * or between two calls is missed, and a reviewer whose process ended without a word is found as `interrupted`.
 *
 * @throws JobError "invalid-options", "invalid-cursor", "job-not-found" or, with `fixId`, "fix-not-found"; the reason of `signal` when it aborts.
 */
export function waitForJobs(jobs: ReadonlyArray<Job>, options?: WaitOptions): Promise<WaitResult>;
