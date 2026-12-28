import type { Job } from "./jobs.mjs";
import type { JobEvent } from "./wait.mjs";

/**
 * The Pi session that coordinates. Pi gives its ID to the commands of its own shell tool as PI_SESSION_ID. Another
 * coordinator has none; nothing is recorded for it.
 */
export type Coordinator = { readonly sessionId: string | undefined };

/** A Pi process that can wake a session. Only that process holds this value. */
export type Receiver = { readonly file: string };

/** Announce that this process can wake the session. Undefined while no review was ever prepared here. */
export function receiveWakes(sessionId: string): Promise<Receiver | undefined>;

export function stopReceiving(receiver: Receiver): Promise<void>;

/**
 * Wake this session when one of the jobs needs attention, also when that has already happened. Call it only when the
 * caller asked for it. Repeating it changes nothing, and it never repeats news that the session has.
 *
 * @returns `notifies: false` when no running Pi with pi-review has the session open, or without a session ID. Nothing is
 *   recorded then. Tell the caller to wait instead.
 */
export function watchJobs(jobs: ReadonlyArray<Job>, coordinator: Coordinator): Promise<{ readonly notifies: boolean }>;

/** Stop waking this session for these jobs. Other sessions keep their own watches. */
export function unwatchJobs(jobs: ReadonlyArray<Pick<Job, "id">>, coordinator: Coordinator): Promise<void>;

/**
 * Whether another session watches the job and still has its Pi open, or may have. A session that only waits, without a
 * watch, is not known here.
 */
export function isWatchedByOthers(job: Job, coordinator?: Coordinator): Promise<boolean>;

export function watchedJobs(coordinator: { readonly sessionId: string }): Promise<Array<Pick<Job, "id" | "file">>>;

/** The events that this session does not have yet. */
export function unseen(
	events: ReadonlyArray<JobEvent>,
	coordinator: { readonly sessionId: string },
): Promise<Array<JobEvent>>;

/** Record that this session has these events, so that they do not wake it. */
export function acknowledge(events: ReadonlyArray<JobEvent>, coordinator: Coordinator): Promise<void>;
