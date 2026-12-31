import type { ListExtensions } from "./extensions.mjs";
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
	/** The checkout to review: a new worktree, or `origin` for a review in place. */
	readonly checkout: Identity;
	/** `snapshot(checkout.root)` when the job was prepared. */
	readonly snapshot: string;
	/** With the extensions that every launch of this job leaves out, whatever the settings say later. */
	readonly selection: Selection;
	/** One-off guidance for the reviewer. Read `job.instructions ?? job.extra`; a job has at most one of them. */
	readonly instructions?: string;
	/** The same guidance in jobs that were prepared with the older option name. */
	readonly extra?: string;
	/** PRs only: review the changes since `from`. Absent for a full review. Its report is private, untrusted data. */
	readonly followUp?: FollowUp;
	/** PRs only: a full review was asked for explicitly. */
	readonly full?: boolean;
	/** Private directory for the Pi sessions of this job, outside the checkout. */
	readonly sessionDir: string;
};

/** How to start Pi for a job. Pass `argv` as separate arguments, never through a shell. */
export type Launch = {
	/** The absolute path of `pi`, or its name when no absolute entry of PATH has it. */
	readonly executable: string;
	/** Names a session, which decides in which folder Pi works: the checkout to review. */
	readonly argv: Array<string>;
	/**
	 * Where to start the process: the private folder of the job. Never the checkout. There, Bun runs the bunfig.toml and
	 * reads the .env of the code under review before Pi can ask whether to trust it.
	 */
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
	/** Absolute directory for new worktrees, one folder per repository. Default: `~/.local/state/pi-review/worktrees`. */
	readonly worktreeRoot?: string;
	/** Branches at the caller's revision only: review in the caller's checkout, as for local changes. */
	readonly inPlace?: boolean;
	/** How to find the extensions for the launch when the selection excludes some. Default: ask the `pi` on PATH. */
	readonly listExtensions?: ListExtensions;
	/** Ask for a separate review of a target that already has one. */
	readonly secondOpinion?: boolean;
	/** Make an earlier job of this request that did not complete launchable again, or replace it when its files changed. */
	readonly retry?: boolean;
	/** Cancellation while reading or fetching rejects with CANCELLED. After claiming the job, preparation finishes. */
	readonly signal?: AbortSignal;
	/** Called when the fetch of the commits, and then the creation of the worktree, begins. */
	readonly onStep?: (step: "fetch" | "worktree") => void;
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
	/** A state or worktree directory is not safe to use. */
	| "unsafe-location"
	/** Git could not create or remove the worktree. */
	| "worktree-failed"
	/** The job reviews the user's own checkout, which is never removed. */
	| "own-checkout"
	/** Git gave up the worktree, but could not delete all of its files. */
	| "worktree-incomplete"
	/** A process still runs in the worktree, or another worktree lies inside it. */
	| "checkout-in-use"
	/** The worktree has commits that are on no remote branch. */
	| "unpublished-commits"
	/** The review never had a conversation, or its file is gone. */
	| "conversation-missing"
	/** The Pi that shows the review cannot close now, for a reason that its message names. */
	| "session-busy"
	/** The Pi that shows the review did not answer or did not close. */
	| "session-unreachable"
	/** The checkout is gone, or Git no longer has it registered. */
	| "checkout-missing"
	/** The checkout is at another revision or branch. */
	| "checkout-moved"
	/** Files in the checkout changed since preparation. */
	| "checkout-changed"
	/** The stored report is missing or belongs to something else. */
	| "result-invalid"
	/** No Pi shows the review, so it cannot take a request. */
	| "session-closed"
	/** An earlier fix in this checkout has not settled. */
	| "fix-active"
	| "fix-not-found"
	/** The user wrote in the review's conversation since its report or last fix. */
	| "conversation-changed"
	/** The model of the review cannot be used now. */
	| "model-unavailable"
	/** Pi did not say which extensions the user has. */
	| "extensions-unknown"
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
		context?: { jobId?: string; phase?: string; fixId?: string; cause?: unknown },
	);
	readonly code: JobErrorCode;
	readonly jobId?: string;
	/** The phase that refused the operation. */
	readonly phase?: string;
	/** The fix that was refused, or that is in the way. */
	readonly fixId?: string;
}

/**
 * Pin the target of a request and prepare its checkout, or return the job that already covers it.
 *
 * The same target, revision, local changes, model, thinking level, profile (its ID and instructions), excluded
 * extensions, guidance, mode and follow-up baseline give the same job (`reused: true`) in whatever phase it is: read its status before
 * offering a launch. `full` and `secondOpinion` reuse only a job that was not launched yet. With `retry`,
 * a job that failed, was cancelled or lost its process becomes `prepared` again when its checkout is
 * unchanged. When files in its own worktree changed, a new job with a new worktree replaces it (`reused: false`), and
 * the old worktree and conversation stay. A completed job is never reset. PRs, issues, branches and commits get a new worktree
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

/** Retry the same unfinished job after checking its owner and checkout. Changed files refuse it: see `prepareJob`. */
export function retryJob(job: Job): Promise<void>;

/** Read a prepared job. Only a file in pi-review's private state directory is accepted. */
export function loadJob(file: string): Promise<Job>;

/**
 * Check before a launch, and again before content goes to a model, that the job's checkout is
 * registered, at the pinned revision and branch and unchanged.
 * Placement is checked first, so `checkout-changed` means that only files differ, as
 * they do when a session with edits is resumed. The baseline of a follow-up is checked before all of these. Remote
 * changes are not checked: see `checkFreshness`.
 *
 * `resume` is only for reopening the job's own conversation, never for a launch or retry. It accepts a later commit in
 * the checkout, and a follow-up whose earlier review is no longer available. All other checks stay.
 *
 * @throws JobError, or an error of follow-up.mjs.
 */
export function verifyJob(job: Job, options?: { resume?: boolean }): Promise<void>;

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
 * its job is over. Do not use its project review settings when this is true or when it rejects: the
 * reviewed change must not choose the model that receives it.
 */
export function isUntrustedWorktree(cwd: string): Promise<boolean>;

/** The ID of the job that a directory's prepared worktree was made for, or undefined outside such a worktree. */
export function worktreeJob(cwd: string): Promise<string | undefined>;

/** A short, terminal-safe label for what is under review, for places where Pi already shows the repository. */
export function targetLabel(job: Pick<Job, "origin" | "target">): string;

/** The target label with the repository name, shared by tabs and messages. */
export function titleOf(job: Pick<Job, "origin" | "target">): string;

/** The type of the entry that marks a Pi session as the conversation of a job. Its data is the job file. */
export const JOB_ENTRY: "pi-review-job";

/** The absolute path of `pi`, never from a relative entry of PATH: that can lead into the code under review. */
export function findPi(): string | undefined;

/**
 * The command that starts Pi for this job. It names the session of the current attempt, which this call saves when it is
 * missing. Once the review has begun there, the command opens its conversation. With excluded extensions, it names every
 * other one that the user has now.
 *
 * @throws JobError, or an error of `listExtensions`, only for a job with excluded extensions.
 */
export function launchFor(job: Job, listExtensions?: ListExtensions): Promise<Launch>;

/** Whether the job has a worktree of its own, not the checkout that the user started from. */
export function hasOwnWorktree(job: Pick<Job, "checkout" | "origin">): boolean;

/** The agent directory that PI_CODING_AGENT_DIR names, or undefined for Pi's default. */
export function agentDirOverride(): string | undefined;

/**
 * The saved conversation of a review. Pi puts a date before the ID in the names of the files that it creates.
 *
 * @throws JobError `conversation-missing`.
 */
export function conversationFile(job: Pick<Job, "id" | "sessionDir">, sessionId: string): Promise<string>;

/**
 * How to open a saved conversation of a review. It leaves out --session-dir: Pi would keep using that private folder for
 * the conversations that follow, also after /end-review has returned to the user's project.
 *
 * @throws As `launchFor`.
 */
export function reopenLaunch(job: Job, sessionFile: string, listExtensions?: ListExtensions): Promise<Launch>;

/** The process, other than this one, that has the conversation of the job open. */
export function processWithConversation(job: Pick<Job, "id">): Promise<number | undefined>;

/**
 * How to reopen the conversation of the job's latest attempt. Changes nothing, and Pi does not review again.
 *
 * @throws JobError `job-active`, `conversation-missing` or `checkout-missing`.
 */
export function reopenFor(job: Job): Promise<Launch>;

/**
 * Ask the Pi that shows a completed review to close, and wait until it has. It refuses while it is working, runs a
 * command of the user, waits for an answer, holds an unsent draft or was opened for something else. Status, result and
 * conversation stay.
 *
 * @returns Whether the review was open.
 * @throws JobError `invalid-transition`, `session-busy`, `session-unreachable` or `job-owner-unknown`.
 */
export function endConversation(job: Pick<Job, "id">): Promise<boolean>;

/**
 * Remove the worktree of a completed review. The branch, report, conversation and private refs stay. It refuses when the
 * worktree is in use, moved to another branch or is the user's own checkout, and when it has changed or untracked files
 * or commits on no remote branch. Files that Git ignores are removed with it.
 *
 * @throws JobError, or an error of targets.mjs.
 */
export function cleanJob(job: Job): Promise<void>;
