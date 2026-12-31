import type { Job } from "./jobs.mjs";

/** What a review gives back to the Pi that waits for it in the same terminal. */
export type Handover = {
	/** The findings as the conversation shows them. Absent when the user left them behind. */
	readonly report?: string;
	/** Fix the findings there, with this model and thinking level. */
	readonly fix?: { readonly model?: string; readonly thinking?: string };
};

/** A new path in the private folder of the job, for one handover. */
export function handoverFile(job: Pick<Job, "file">): string;

/** @throws JobError `result-invalid` when the file exists already: the waiting Pi would take that one. */
export function handOver(file: string, handover: Handover): Promise<void>;

/** Read and remove a handover. Undefined when the review ended without one, as after /quit or a crash. */
export function takeHandover(file: string): Promise<Handover | undefined>;
