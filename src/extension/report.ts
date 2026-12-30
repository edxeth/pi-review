/** What a finished review hands over to the conversation that the user returns to. */
import { generateBranchSummary } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Job } from "../jobs/jobs.mjs";
import type { Request } from "../targets/targets.mjs";

/** A saved review can have a warning on reopen even if it was interrupted before it recorded an outcome. */
export type Outcome = {
	readonly phase?: string;
	readonly code?: string;
	readonly freshness?: string;
	readonly warning?: string;
};

/**
 * Whether Pi's turn ended on a tool call, without an answer. The reviewer then waits, for example for a helper that it
 * started in the background, and the result of that helper starts the next turn.
 */
export function isPause(reply: { readonly stopReason: string } | undefined) {
	return reply?.stopReason === "toolUse";
}

/**
 * The reviewer's final answer, when it says everything that there is. An answer that was cut off is returned as it is.
 *
 * @param entries - The conversation after the review prompt was sent.
 * @returns undefined when there is no answer, or when the conversation went on after one.
 */
export function finalReport(entries: ReadonlyArray<SessionEntry>) {
	let report: { text: string; complete: boolean } | undefined;
	for (const entry of entries) {
		const message = entry.type === "message" ? entry.message : undefined;
		if (message?.role === "assistant" && message.stopReason !== "toolUse") {
			const text = message.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n")
				.trim();
			report = text ? { text, complete: message.stopReason === "stop" } : undefined;
		} else if (
			report &&
			(message?.role === "user" || entry.type === "custom_message" || entry.type === "branch_summary")
		) {
			return undefined;
		}
	}
	return report;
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

/** What the user must know about a target that changed or could not be checked. A base that moved is routine. */
export function changeWarning(kind: Request["kind"] | undefined, state: string | undefined) {
	const subject = kind === "pr" ? "pull request" : kind === "issue" ? "issue" : "reviewed code";
	if (state === "stale") {
		return "The " + subject + " changed after this review started. Some findings may be outdated.";
	}
	if (state === "unknown") {
		return "Pi couldn't check whether the " + subject + " changed after this review started.";
	}
}

/**
 * Why the report needs care. The conversation that receives it does not show what Pi said in the review.
 *
 * @param complete - Whether the final answer is finished, or undefined when a new summary replaces it.
 */
export function reportCaveat(
	outcome: Outcome | undefined,
	complete: boolean | undefined,
	kind: Request["kind"] | undefined,
) {
	const { phase, code, freshness, warning } = outcome ?? {};
	const notes = [
		complete === false && "The reviewer's answer was cut off.",
		code === "NO_SOURCE_READ" && "The agent answered without looking at the code.",
		phase === "failed" && "This review is incomplete.",
		// The user can stop a review and then let the agent finish it.
		phase === "cancelled" && complete !== true && "This review was stopped before it was finished.",
		changeWarning(kind, freshness),
		warning,
	].filter(Boolean);
	return notes.length > 0 ? "**Warning:** " + notes.join(" ") : undefined;
}

/** Name what was reviewed. The conversation that receives the report does not say. */
export function reportTitle({ target, followUp }: Job) {
	const at = " at " + target.head.slice(0, 12);
	const from = followUp?.from.slice(0, 12);
	if (target.kind === "pr") {
		const name = "eview of pull request #" + target.number + at;
		if (!from) {
			return "R" + name;
		}
		return followUp?.mode === "since"
			? "R" + name + ", only the changes since " + from
			: "Follow-up r" + name + ", from " + from;
	}
	if (target.kind === "issue") {
		return "Investigation of issue #" + target.number + at;
	}
	return "Review of " + target.kind + at;
}
