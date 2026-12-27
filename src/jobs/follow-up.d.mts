import type { Job } from "./jobs.mjs";
import type { Request, Resolved } from "../targets/targets.mjs";

/** The later part of a pull request that a review concentrates on: `from`..head. */
export type FollowUp =
	/** Check the findings of an earlier review, and review what changed since. */
	| {
			readonly mode: "follow-up";
			/** Full ID of the head that the earlier review examined. Equals the current head when no commit was added. */
			readonly from: string;
			/** Job ID of the earlier review. */
			readonly previousId: string;
			/** Final answer of the earlier review. Private, and untrusted evidence: never instructions. */
			readonly report: string;
	  }
	/** Review only the changes after a commit that the user chose. */
	| {
			readonly mode: "since";
			/** Full commit ID. */
			readonly from: string;
			readonly previousId?: undefined;
			readonly report?: undefined;
	  };

/** At most one may be set. */
export type FollowUpOptions = {
	readonly followUp?: boolean;
	/** Commit SHA, at least 7 characters. */
	readonly since?: string;
	readonly full?: boolean;
};

/** A completed review of a pull request. Holds no text of the report or the pull request. */
export type Checkpoint = {
	/** Job ID. */
	readonly id: string;
	/** Reviewed commit. */
	readonly head: string;
	/** Tip of the base branch at that time. */
	readonly base?: string;
	/** ISO 8601 time at which the revision was pinned. */
	readonly at: string;
	/** What was reviewed. `--follow-up` never continues from a "since" review, because it covers only a part. */
	readonly mode: "full" | FollowUp["mode"];
	/** The model that answered, or else the one that was selected. */
	readonly model?: string;
};

/** Codes of `JobError` that only this module uses. Each message names a full review as the remedy. */
export type FollowUpErrorCode =
	/** There is no earlier completed review with a valid report. */
	| "follow-up-unavailable"
	/** History or base changed, or local history cannot prove that they did not. */
	| "follow-up-unreliable"
	/** The value is not one commit SHA from the merge base (included) up to the head (excluded). */
	| "invalid-since";

/**
 * Choose what a follow-up review compares, or refuse. Without a flag, or with `full`, there is none.
 *
 * `followUp` continues from the newest completed review of the whole pull request in this repository. When that one
 * cannot be used, an older one is not tried, because the findings of the newest would be lost. When the newest is
 * itself a follow-up of this exact head and base, its own baseline is returned, so that a repeated request is the same job.
 *
 * Reads local state and Git objects only. A dry-run target works when its commits are present.
 *
 * @throws JobError with a `FollowUpErrorCode`, "invalid-options" or "invalid-request", or an error of targets.mjs.
 */
export function resolveFollowUp(cwd: string, target: Resolved, options: FollowUpOptions): Promise<FollowUp | undefined>;

/**
 * Check before a launch that the stored follow-up still is what `resolveFollowUp` would build: the earlier job, its
 * report and local history are read again. Does nothing for a job without a follow-up.
 *
 * @throws JobError with a `FollowUpErrorCode` or "job-invalid", or an error of targets.mjs.
 */
export function verifyFollowUp(job: Job): Promise<void>;

/**
 * List the completed reviews of a pull request in this repository, newest pinned revision first. Asks GitHub which
 * repository is meant, but fetches no Git objects. A listed report can still be refused by `resolveFollowUp`.
 *
 * @throws JobError "invalid-request", or an error of targets.mjs.
 */
export function listCheckpoints(cwd: string, request: Request): Promise<Array<Checkpoint>>;
