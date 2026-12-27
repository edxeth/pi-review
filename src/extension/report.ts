/** What a finished review hands over to the conversation that the user returns to. */
import { generateBranchSummary } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Job, JobStatus } from "../jobs/jobs.mjs";

/**
 * The reviewer's final answer, when it still says everything.
 *
 * @param entries - The conversation after the review prompt was sent.
 * @returns undefined when there is no finished answer, or when the conversation went on after it.
 */
export function finishedReport(entries: ReadonlyArray<SessionEntry>) {
	let report: string | undefined;
	for (const entry of entries) {
		const message = entry.type === "message" ? entry.message : undefined;
		if (message?.role === "assistant" && message.stopReason === "stop") {
			report = message.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n")
				.trim();
		} else if (
			report &&
			(message?.role === "user" || entry.type === "custom_message" || entry.type === "branch_summary")
		) {
			return undefined;
		}
	}
	return report || undefined;
}

/** Let the current model summarize this conversation without changing it. */
export async function summarizeConversation(ctx: ExtensionContext, instructions: string, signal: AbortSignal) {
	if (!ctx.model) {
		throw new Error("Choose a model with /model to summarize this review.");
	}
	const { summary, error } = await generateBranchSummary(ctx.sessionManager.getBranch(), {
		model: ctx.model,
		signal,
		customInstructions: instructions,
		replaceInstructions: true,
		// Uses the sign-in and the provider extensions of this session.
		streamFn: (model, context, options) => ctx.modelRegistry.streamSimple(model, context, options),
	});
	if (error) {
		throw new Error("The review could not be summarized: " + error);
	}
	return summary;
}

/** Why the report needs care, as Pi said in the review. The conversation that receives it does not show that. */
export function reportCaveat({ phase, detail }: JobStatus) {
	const notes = [
		detail.code === "NO_SOURCE_READ" && "The agent answered without looking at the code.",
		phase !== "completed" && "This review is incomplete (" + phase + ").",
		detail.freshness !== undefined &&
			detail.freshness !== "current" &&
			"Review freshness: " + String(detail.freshness) + ". Verify before acting.",
	].filter(Boolean);
	return notes.length > 0 ? "**Warning:** " + notes.join(" ") : undefined;
}

/** Name what was reviewed. The conversation that receives the report does not say. */
export function reportTitle({ target }: Job) {
	const at = " at " + target.head.slice(0, 12);
	if (target.kind === "pr") {
		return "Review of pull request #" + target.number + at;
	}
	if (target.kind === "issue") {
		return "Investigation of issue #" + target.number + at;
	}
	return "Review of " + target.kind + at;
}
