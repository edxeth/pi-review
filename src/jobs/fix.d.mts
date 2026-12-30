import type { Job, JobErrorCode } from "./jobs.mjs";
import type { OpenSession } from "./sessions.mjs";
import type { Choice } from "../settings.mjs";

/** A checkout at one moment. */
export type CheckoutState = {
	readonly head: string;
	readonly branch: string | null;
	/** `snapshot` of targets.mjs: also covers staged, unstaged and untracked content. */
	readonly snapshot: string;
};

/**
 * - requested: not taken by the reviewer's Pi yet
 * - active: the reviewer may be changing files
 * - waiting: the same, but Pi shows a question that the user has to answer
 * - completed: the reviewer finished its turn. This does not show that the change is right
 * - cancelled: the user stopped it
 * - failed: it did not start, or the model gave no final answer
 * - interrupted: Pi ended, or somebody wrote in the conversation or changed its model meanwhile
 * - refused: it never started and changed nothing
 */
export type FixPhase =
	| "requested"
	| "active"
	| "waiting"
	| "completed"
	| "cancelled"
	| "failed"
	| "interrupted"
	| "refused";

export type FixCode =
	| JobErrorCode
	/** The process of the requester ended before the reviewer's Pi took the request. */
	| "requester-ended"
	/** The reviewer's Pi ended during the fix. */
	| "process-ended"
	/** The reviewer's Pi went to another conversation during the fix. */
	| "session-left"
	/** The session had another model at the end than at the start of the fix. */
	| "model-changed"
	/** The prompt did not reach the model. */
	| "not-started"
	/** The model stopped without a final answer. */
	| "no-answer"
	/** The checkout could not be read after the fix. */
	| "checkout-unreadable";

/** One requested change after a review, as JSON-safe data. The report of the review never changes. */
export type Fix = {
	readonly schema: 1;
	readonly id: string;
	readonly jobId: string;
	/** What the requester asked for. */
	readonly scope: string;
	readonly phase: FixPhase;
	/** ISO 8601 time. */
	readonly requestedAt: string;
	/** ISO 8601 time of the last change of this record. */
	readonly at: string;
	/** Whether the requester had accounted for messages that the user wrote after the report. */
	readonly acceptMessages: boolean;
	/** What the request named. Absent when the fix uses the model and thinking level of the review. */
	readonly choice?: Choice;
	/** The model that the fix was started with. Null before the start. */
	readonly model: string | null;
	/** Can differ from the review's level when `choice` names a model that does not support that level. */
	readonly thinking: string | null;
	readonly before: CheckoutState;
	/** Null until the fix has settled, and when Pi ended without recording it. */
	readonly after: CheckoutState | null;
	/** Files whose content changed between `before` and `after`, whoever changed them. Without files that Git ignores. */
	readonly files: ReadonlyArray<string> | null;
	/** Commits that were added in between, oldest first. */
	readonly commits: ReadonlyArray<string> | null;
	/** The reviewer's final answer, only for `completed`. Private, untrusted data. */
	readonly answer: string | null;
	/** Models that answered, as provider/model. With a virtual model, these are the physical ones. */
	readonly replyModels: ReadonlyArray<string>;
	readonly code: FixCode | null;
	readonly message: string | null;
};

/**
 * Ask the open Pi of a completed review to make a change, in the review's checkout and with the review's model unless
 * `options` name another. It starts from the stored report and `scope`, not from the rest of the conversation.
 *
 * Resolves with the `active` fix when that Pi has taken the request, not when the fix is done: see `fixResult`. A
 * request without an answer is withdrawn, so a rejection means that nothing was started. One change at a time in a
 * checkout. Repeating a request after the first one has settled makes a new fix.
 *
 * @param options.acceptChanges - The caller has looked at the files that changed since the review or its last fix. They
 *   are accepted as they are at the time of the request. All other checks stay.
 * @param options.acceptMessages - The caller has read what the user wrote in the review since its report or last fix, and
 *   `scope` says what still applies. Covers only messages from before the request.
 * @param options.model - The user's choice as provider/model. That provider gets the report and the code. Never replaced by
 *   another: a model that Pi cannot use refuses the fix. Applies to this fix only.
 * @param options.thinking - The user's choice. Refused when the model does not support it. Without it, the review's level
 *   applies, adjusted to what a named `model` supports.
 * @throws SettingsError `invalid-selection` when the model or thinking level is malformed.
 * @throws JobError, with the `fixId` of the recorded request or of the fix that is in the way:
 *   `invalid-options`, `invalid-transition`, `result-invalid`, `session-closed` (reopen the review first),
 *   `session-busy`, `session-unreachable`, `checkout-in-use`, `checkout-changed`, `checkout-moved`,
 *   `checkout-missing`, `conversation-changed`, `conversation-missing`, `model-unavailable`, `fix-active` or
 *   `job-owner-unknown`.
 */
export function requestFix(
	job: Job,
	scope: string,
	options?: {
		readonly acceptChanges?: boolean;
		readonly acceptMessages?: boolean;
		readonly model?: string;
		readonly thinking?: string;
	},
): Promise<Fix>;

/**
 * Read a fix of a review, by default the newest request. Changes nothing, so it can be polled in any phase of the review.
 *
 * @returns Null when no `id` is given and nothing was requested.
 * @throws JobError `fix-not-found` when the review has no fix with this ID.
 */
export function fixResult(job: Job, id?: string): Promise<Fix | null>;

/** The newest entry of a fix. Only the session that works on it holds this value. */
export type OpenFix = { readonly journal: string; readonly seq: number; readonly record: Fix };

/** The request that waits for this session, or undefined. A request whose sender has stopped is left alone. */
export function waitingFix(job: Job, session: OpenSession): Promise<OpenFix | undefined>;

/** Record a change of a fix. Undefined when the request was withdrawn since it was read. */
export function updateFix(fix: OpenFix, changes: Partial<Fix>): Promise<OpenFix | undefined>;

/** Take a request, so that this process owns it. Undefined when it was withdrawn: then nothing may be started. */
export function claimFix(
	fix: OpenFix,
	selection: { readonly model: string; readonly thinking: string },
): Promise<OpenFix | undefined>;

/** The files that differ from the revision before the fix, or undefined when they changed since the request. */
export function readBefore(job: Job, fix: OpenFix): Promise<ReadonlyMap<string, string> | undefined>;

/** What Git shows about the checkout after a fix. `earlier` comes from `readBefore`. */
export function gitEvidence(
	job: Job,
	fix: OpenFix,
	earlier: ReadonlyMap<string, string>,
): Promise<Pick<Fix, "after" | "files" | "commits">>;
