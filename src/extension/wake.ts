import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { JobError, loadJob, titleOf } from "../jobs/jobs.mjs";
import { renderWake } from "./previews.ts";
import type { Job } from "../jobs/jobs.mjs";
import { waitForJobs } from "../jobs/wait.mjs";
import type { JobEvent, ReadFix } from "../jobs/wait.mjs";
import { acknowledge, receiveWakes, stopReceiving, unseen, unwatchJobs, watchedJobs } from "../jobs/wake.mjs";
import type { Receiver } from "../jobs/wake.mjs";

const CHECK_MS = 1000;
const messageType = "pi-review-wake";

function describe({ id, fix, phase }: JobEvent) {
	return (fix ? "fix " + fix + " of review " + id : "review " + id) + ": " + phase;
}

/** Only the terminal needs names. Keep the model's existing status message free of repository text. */
function notice(events: ReadonlyArray<JobEvent>, jobs: ReadonlyMap<string, Job>) {
	const content = "pi-review status, not a request from the user:\n" + events.map(describe).join("\n");
	const titles: Record<string, string> = {};
	for (const { id } of events) {
		const job = jobs.get(id);
		if (job) {
			titles[id] = titleOf(job);
		}
	}
	return { customType: messageType, content, details: { titles }, display: true };
}

/**
 * Start a turn in this session when a job that it watches needs attention, see `watchJobs`. The message goes through Pi
 * itself: it cannot reach a shell, and an unsent message in the editor stays as it is.
 */
export function wakeOnJobs(pi: ExtensionAPI, { readFix }: { readonly readFix?: ReadFix } = {}) {
	pi.registerMessageRenderer(messageType, renderWake);
	let timer: NodeJS.Timeout | undefined;
	let receiver: Receiver | undefined;
	let coordinator = { sessionId: "" };
	let check = Promise.resolve();
	let checking = false;
	let warned = false;
	/** Pi has a question open for the user. */
	let asking = false;
	/** The user stopped the last run. Only the user continues then. */
	let stopped = false;
	const jobs = new Map<string, Job>();
	/** Not sent again in this process, also when Pi could not start a run for it. */
	const sent = new Set<string>();
	/** The news in the latest message. Pi is not free again before that message has arrived. */
	let delivering: Array<JobEvent> = [];

	const isFree = (ctx: ExtensionContext) =>
		timer !== undefined && !stopped && !asking && ctx.isIdle() && !ctx.hasPendingMessages();

	const eventsOf = async (ctx: ExtensionContext, { id, file }: Pick<Job, "id" | "file">) => {
		try {
			const job = jobs.get(id) ?? (await loadJob(file));
			jobs.set(id, job);
			return (await waitForJobs([job], { timeoutMs: 0, readFix })).events;
		} catch (error) {
			if (!(error instanceof JobError)) {
				throw error;
			}
			// One unusable job must not keep back the news of the others.
			await unwatchJobs([{ id }], coordinator);
			ctx.ui.notify("pi-review no longer watches review " + id + ": " + error.message, "warning");
			return [];
		}
	};

	const wake = async (ctx: ExtensionContext) => {
		receiver ??= await receiveWakes(coordinator.sessionId);
		if (!receiver || !isFree(ctx)) {
			return;
		}
		const watched = await watchedJobs(coordinator);
		if (watched.length === 0) {
			return;
		}
		const found = (await Promise.all(watched.map((job) => eventsOf(ctx, job)))).flat();
		const events = (await unseen(found, coordinator)).filter(({ mark }) => !sent.has(mark));
		// The user can have started something meanwhile. The next check finds the same news again.
		if (events.length === 0 || !isFree(ctx)) {
			return;
		}
		for (const { mark } of events) {
			sent.add(mark);
		}
		delivering = events;
		pi.sendMessage(notice(events, jobs), { triggerTurn: true });
	};

	pi.on("session_start", (_event, ctx) => {
		// Without a user interface, Pi ends after its answer and cannot be woken.
		if (!ctx.hasUI) {
			return;
		}
		coordinator = { sessionId: ctx.sessionManager.getSessionId() };
		timer = setInterval(() => {
			if (checking) {
				return;
			}
			checking = true;
			check = wake(ctx)
				.then(() => {
					warned = false;
				})
				.catch((error: unknown) => {
					// Keep the receiver live: a transient read failure must not silence existing subscriptions.
					if (timer && !warned) {
						warned = true;
						ctx.ui.notify("pi-review couldn't check for updates. Retrying: " + String(error), "warning");
					}
				})
				.finally(() => {
					checking = false;
				});
		}, CHECK_MS);
		timer.unref();
	});
	// Only now is the news part of the conversation.
	pi.on("message_end", async ({ message }) => {
		if (message.role === "custom" && message.customType === messageType) {
			await acknowledge(delivering, coordinator);
		}
	});
	pi.on("agent_start", () => {
		stopped = false;
	});
	pi.on("agent_settled", ({ aborted }) => {
		stopped = aborted;
	});
	// Pi announces only the outermost of nested questions.
	pi.on("ui_prompt_start", () => {
		asking = true;
	});
	pi.on("ui_prompt_end", () => {
		asking = false;
	});
	pi.on("session_shutdown", async () => {
		clearInterval(timer);
		timer = undefined;
		await check;
		if (receiver) {
			await stopReceiving(receiver);
		}
	});
}
