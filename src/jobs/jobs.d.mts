import type { FollowUp, FollowUpErrorCode } from "./follow-up.mjs";
import type { Selection } from "../settings.mjs";
import type { Identity, Request, Resolved } from "../targets/targets.mjs";

/** One prepared review. It never changes after it is stored; progress is in its status. */
export type Job = {
	readonly schema: 1;
	readonly id: string;
	/** Absolute path of the stored job, inside pi-review's private state directory. */
	readonly file: string;
	/** ISO 8601 time. */
	readonly createdAt: string;
	/** The checkout that the user started from. */
	readonly origin: Identity;
	readonly request: Request;
	/** Pinned target. Titles and bodies are private, untrusted data. */
	readonly target: Resolved;
	/** The checkout to review: a new worktree, or `origin` for uncommitted and folder reviews. */
	readonly checkout: Identity;
	/** `snapshot(checkout.root)` when the job was prepared. */
	readonly snapshot: string;
	readonly selection: Selection;
	/** One-off guidance for the reviewer. Read `job.instructions ?? job.extra`; a job has at most one of them. */
	readonly instructions?: string;
	/** The same guidance in jobs that were prepared with the older option name. */
	readonly extra?: string;
	/** PRs only: review the changes since `from`. Absent for a full review. Its report is private, untrusted data. */
	readonly followUp?: FollowUp;
	/** PRs only: a full review was asked for explicitly. */
	readonly full?: boolean;
	/** Issues only: a reproduction may be proposed. It permits no command: each run needs its own approval. */
	readonly reproduce?: boolean;
	/**
	 * The checkout is untrusted: start Pi in `launchDir` without project trust and context files.
	 * False only for uncommitted and folder reviews of a checkout that pi-review did not prepare.
	 */
	readonly isolated: boolean;
	/** Private directory for the Pi sessions of this job, outside the checkout. */
	readonly sessionDir: string;
	/** Working directory of Pi: a neutral directory when `isolated`, else the checkout. */
	readonly launchDir: string;
};

/** How to start Pi for a job. Pass `argv` as separate arguments, never through a shell. */
export type Launch = {
	readonly executable: string;
	readonly argv: string[];
	readonly cwd: string;
	/** Display title without control characters or remote text. */
	readonly title: string;
	readonly jobFile: string;
};

/** Phases that callers write. */
export type WritablePhase =
	| "launched"
	| "accepted"
	| "active"
	| "waiting"
	| "completed"
	| "cancelled"
	| "failed"
	| "interrupted";

/** All phases, in their normal order; only `prepareJob` writes the first three. */
export type Phase = "reserved" | "fetched" | "prepared" | WritablePhase;

/** Small facts about a phase, for example an error code. Never session text or credentials. */
export type StatusDetail = Readonly<Record<string, string | number | boolean | null>>;

export type JobStatus = {
	readonly phase: Phase;
	/** ISO 8601 time of the last change. */
	readonly at: string;
	/** 1, and one more for each retry. */
	readonly attempt: number;
	/** Facts collected in this attempt. `code` and `message` belong to the current phase only. */
	readonly detail: StatusDetail;
};

export type PrepareOptions = {
	readonly selection: Selection;
	/** One-off guidance for the reviewer. */
	readonly instructions?: string;
	/** Older name of `instructions`. Giving both is refused. */
	readonly extra?: string;
	/** PRs only: check the findings of the last compatible review and review what changed since. */
	readonly followUp?: boolean;
	/** PRs only: review what changed since this commit. */
	readonly since?: string;
	/** PRs only: start a fresh full review, also when one exists. At most one of followUp, since and full. */
	readonly full?: boolean;
	/** Issues only: allow the reviewer to propose a reproduction. It permits no command. */
	readonly reproduce?: boolean;
	/** Absolute directory for new worktrees. Default: `worktrees` in pi-review's state directory. */
	readonly worktreeRoot?: string;
	/** Ask for a separate review of a target that already has one. */
	readonly secondOpinion?: boolean;
	/** Make an earlier job of this request that did not complete launchable again. */
	readonly retry?: boolean;
};

export type JobErrorCode =
	/** The request or an option is not usable. */
	| "invalid-request"
	| "invalid-options"
	/** Another process prepares the same review now. */
	| "job-preparing"
	/** The job's Pi process, or its launcher, still runs. */
	| "job-active"
	/** It cannot be proved that the job's process has ended, for example on another machine. */
	| "job-owner-unknown"
	/** A state, worktree or launch directory is not safe to use. */
	| "local-in-isolated"
	| "unsafe-location"
	| "worktree-failed"
	/** The checkout is gone, or Git no longer has it registered. */
	| "checkout-missing"
	/** The checkout is at another revision or branch. */
	| "checkout-moved"
	/** Files in the checkout changed since preparation. */
	| "checkout-changed"
	| "job-not-found"
	| "job-invalid"
	| "job-version"
	| "invalid-status"
	/** The baseline of a follow-up or range cannot be used. */
	| FollowUpErrorCode
	/** The job's current phase does not allow the requested one. */
	| "invalid-transition";

/** Failure of this module. Failures of targets.mjs pass through with their own codes. */
export class JobError extends Error {
	constructor(
		code: JobErrorCode,
		message: string,
		context?: { jobId?: string; phase?: string; cause?: unknown },
	);
	readonly code: JobErrorCode;
	readonly jobId?: string;
	/** The phase that refused the operation. */
	readonly phase?: string;
}

/**
 * Pin the target of a request and prepare its checkout, or return the job that already covers it.
 *
 * The same target, revision, local changes, model, thinking level, profile (its ID and instructions), guidance,
 * mode and follow-up baseline give the same job (`reused: true`) in whatever phase it is: read its status before
 * offering a launch. `full` and `secondOpinion` reuse only a job that was not launched yet. With `retry`,
 * a job that failed, was cancelled or lost its process becomes `prepared` again when its checkout is
 * unchanged. A completed job is never reset. PRs, issues, branches and commits get a new worktree
 * and branch; no existing checkout, branch or file is changed or removed, also after a failure.
 *
 * Preparing does not start Pi. Call `writeStatus(job, "launched")` before starting it.
 *
 * @throws JobError, or an error of targets.mjs or follow-up.mjs.
 */
export function prepareJob(
	cwd: string,
	request: Request,
	options: PrepareOptions,
): Promise<{ job: Job; launch: Launch; reused: boolean }>;

/** Retry the same unfinished job after checking its owner and checkout. */
export function retryJob(job: Job): Promise<void>;

/** Refuse local targets in isolated review worktrees: their tools see only pinned objects. */
export function assertLocalReviewAllowed(cwd: string): Promise<void>;

/** Read a prepared job. Only a file in pi-review's private state directory is accepted. */
export function loadJob(file: string): Promise<Job>;

/**
 * Check before a launch, and again before content goes to a model, that the job's checkout is
 * registered, at the pinned revision and branch and unchanged, and that its isolation is intact.
 * Isolation and placement are checked first, so `checkout-changed` means that only files differ, as
 * they do when a session with edits is resumed. The baseline of a follow-up is checked before all of these. Remote
 * changes are not checked: see `checkFreshness`.
 *
 * `resume` is only for reopening the job's own conversation, never for a launch or retry. It accepts a later commit in
 * the checkout, and a follow-up whose earlier review is no longer available. All other checks stay.
 *
 * @throws JobError, or an error of follow-up.mjs.
 */
export function verifyJob(job: Job, options?: {resume?:boolean}): Promise<void>;

/**
 * Record progress of a job.
 *
 * `launched` is the claim to start Pi: write it before the start, and do not start when it throws.
 * Exactly one of several launchers succeeds. `accepted` is the same claim for the started Pi process,
 * which then owns the job: only it can write later phases, until it has provably ended. Then another
 * process can resume the job with `accepted` or `active`, or record `interrupted`.
 *
 * Facts in `detail` are kept in later phases of the attempt; null removes one.
 *
 * @throws JobError `invalid-transition`, `job-active` or `job-owner-unknown` when the change is refused.
 */
export function writeStatus(job: Pick<Job, "id">, phase: WritablePhase, detail?: StatusDetail): Promise<void>;

/** Read the current phase of a job. */
export function readStatus(job: Pick<Job, "id">): Promise<JobStatus>;

/**
 * Whether a directory is in a checkout that pi-review prepared, also when it was moved or copied, or
 * its job is over. Deny project trust when this is true or when it rejects.
 */
export function isUntrustedWorktree(cwd: string): Promise<boolean>;

/** The command that starts Pi for this job. Add `--continue` to reopen its last session. */
export function launchFor(job: Job): Promise<Launch>;
