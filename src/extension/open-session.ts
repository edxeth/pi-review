import type { ExtensionAPI, ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { setTimeout as delay } from "node:timers/promises";
import { JobError, loadJob, worktreeJob } from "../jobs/jobs.mjs";
import type { Job } from "../jobs/jobs.mjs";
import { answerCloseRequest, forgetSession, recordSession, takeCloseRequest } from "../jobs/sessions.mjs";
import type { OpenSession } from "../jobs/sessions.mjs";
import type { scopedFixes } from "./fix.ts";

const CHECK_MS = 500;
/** The result is readable a moment before Pi has settled. Do not refuse a request that comes right then. */
const SETTLE_MS = 3000;

/**
 * Record which job this Pi session has open, let `pi-review end` close it, and pass on requested fixes. Both go through
 * Pi itself, so they work in any terminal and can be refused while the user is in the middle of something.
 *
 * @param conversationOf - The job file of the review whose conversation this session shows.
 */
export function trackOpenSession(
	pi: ExtensionAPI,
	conversationOf: (event: SessionStartEvent, ctx: ExtensionContext) => string | undefined,
	fixes: ReturnType<typeof scopedFixes>,
) {
	const open: Array<OpenSession> = [];
	let timer: NodeJS.Timeout | undefined;
	let checking = false;
	let prompts = 0;
	/** How many "!" commands the conversation holds once all that were started have ended. */
	let expectedCommands = 0;

	const savedCommands = (ctx: ExtensionContext) =>
		ctx.sessionManager.getEntries().filter((e) => e.type === "message" && e.message.role === "bashExecution").length;

	/** What the user is in the middle of while Pi itself is idle. */
	const userActivity = (ctx: ExtensionContext) => {
		if (savedCommands(ctx) < expectedCommands) {
			return "a command that the user started with ! is still running";
		}
		if (prompts > 0) {
			return "Pi has a question open for the user";
		}
		if (ctx.ui.getEditorText().trim()) {
			return "the user has an unsent message in the editor";
		}
	};

	const activity = (ctx: ExtensionContext) =>
		!ctx.isIdle() || ctx.hasPendingMessages() ? "Pi is still working on a later message" : userActivity(ctx);

	const settledActivity = async (ctx: ExtensionContext) => {
		for (const end = Date.now() + SETTLE_MS; !ctx.isIdle() && Date.now() < end;) {
			await delay(100);
		}
		return activity(ctx);
	};

	const refusal = async (ctx: ExtensionContext, jobFile: string) => {
		// Both the launch and the reopening command name the job. Without it, the user opened this Pi for something else.
		if (!process.argv.includes(jobFile)) {
			return "it was opened from another Pi conversation. Use /end-review there, or close that Pi yourself";
		}
		return fixes.isActive() ? "a requested fix is not finished" : settledActivity(ctx);
	};

	const check = async (ctx: ExtensionContext, session: OpenSession, job: Job) => {
		const request = await takeCloseRequest(session);
		// The session can end during each wait. Its context is unusable then, and the sender sees that it is gone.
		if (!timer) {
			return;
		}
		if (!request) {
			return fixes.check(job, session, () => settledActivity(ctx), activity);
		}
		const reason = await refusal(ctx, job.file);
		if (!timer) {
			return;
		}
		await answerCloseRequest(request, reason);
		if (reason === undefined) {
			ctx.shutdown();
		}
	};

	const record = async (jobId: string, conversation: boolean) => {
		const session = await recordSession(jobId, { conversation });
		open.push(session);
		return session;
	};

	pi.on("session_start", async (event, ctx) => {
		const jobFile = conversationOf(event, ctx);
		try {
			const surrounding = await worktreeJob(ctx.cwd);
			if (surrounding) {
				await record(surrounding, false);
			}
			if (!jobFile) {
				return;
			}
			const job = await loadJob(jobFile);
			const session = await record(job.id, true);
			timer = setInterval(() => {
				if (checking) {
					return;
				}
				checking = true;
				check(ctx, session, job)
					.catch((error: unknown) => {
						if (timer) {
							clearInterval(timer);
							ctx.ui.notify(
								"pi-review can no longer close or fix this review from outside: " + String(error),
								"warning",
							);
						}
					})
					.finally(() => {
						checking = false;
					});
			}, CHECK_MS);
			timer.unref();
		} catch (error) {
			// The review itself reports a job that is gone or unusable. Its conversation still opens.
			if (!(error instanceof JobError)) {
				ctx.ui.notify("pi-review could not record that this review is open: " + String(error), "warning");
			}
		}
	});
	pi.on("user_bash", (_event, ctx) => {
		// Pi runs one at a time. While the model works, it saves those that have ended only when the model stops.
		const saved = savedCommands(ctx);
		expectedCommands = (ctx.isIdle() ? saved : Math.max(saved, expectedCommands)) + 1;
	});
	pi.on("ui_prompt_start", () => {
		prompts += 1;
	});
	pi.on("ui_prompt_end", () => {
		prompts -= 1;
	});
	pi.on("session_shutdown", async () => {
		clearInterval(timer);
		timer = undefined;
		await Promise.all(open.splice(0).map(forgetSession));
	});
	return {
		/** Whether other processes can see that this session has the conversation of a review open. */
		isRecorded: () => timer !== undefined,
	};
}
