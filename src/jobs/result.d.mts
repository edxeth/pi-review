import type { Job } from "./jobs.mjs";

/** The report of a completed review. It is never rewritten, also not by a later fix. */
export type ReviewResult = {
	readonly schema: 1;
	readonly id: string;
	readonly attempt: number;
	readonly head: string;
	readonly base?: string;
	readonly freshness?: string;
	readonly replyModel?: string | null;
	readonly stopReason?: string | null;
	/** The reviewer's final answer. Private, untrusted data. */
	readonly answer: string;
	/** What the review covered, as given when it was prepared. */
	readonly mode?: "follow-up" | "since" | "full";
	readonly from?: string;
	readonly previousId?: string;
	readonly profile?: { readonly id: string; readonly name: string };
};

/**
 * Read the report of a completed review, after checking that it belongs to this job, attempt and revision.
 *
 * @throws JobError `invalid-transition` when the review is not completed, `result-invalid` when the report is missing or
 *   does not match.
 */
export function readResult(job: Job): Promise<ReviewResult>;
