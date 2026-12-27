import type { ExtensionAPI, ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { setTimeout as delay } from "node:timers/promises";
import { JobError, loadJob, worktreeJob } from "../jobs/jobs.mjs";
import { answerCloseRequest, forgetSession, recordSession, takeCloseRequest } from "../jobs/sessions.mjs";
import type { OpenSession } from "../jobs/sessions.mjs";

const CHECK_MS = 500;
/** The result is readable a moment before Pi has settled. Do not refuse a request that comes right then. */
const SETTLE_MS = 3000;

/**
 * Record which job this Pi session has open, and let `pi-review end` close it. Closing goes through Pi itself, so it
 * works in any terminal and can be refused while the user is in the middle of something.
 *
 * @param conversationOf - The job file of the review whose conversation this session shows.
 */
export function trackOpenSession(
	pi: ExtensionAPI,
	conversationOf: (event: SessionStartEvent, ctx: ExtensionContext) => string | undefined,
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

	const refusal = async (ctx: ExtensionContext, jobFile: string) => {
		// Both the launch and the reopening command name the job. Without it, the user opened this Pi for something else.
		if (!process.argv.includes(jobFile)) {
			return "it was opened from another Pi conversation. Use /end-review there, or close that Pi yourself";
		}
		for (const end = Date.now() + SETTLE_MS; !ctx.isIdle() && Date.now() < end;) {
			await delay(100);
		}
		if (!ctx.isIdle() || ctx.hasPendingMessages()) {
			return "Pi is still working on a later message";
		}
		return userActivity(ctx);
	};

	const check = async (ctx: ExtensionContext, session: OpenSession, jobFile: string) => {
		const request = await takeCloseRequest(session);
		// The session can end during each wait. Its context is unusable then, and the sender sees that it is gone.
		if (!request || !timer) {
			return;
		}
		const reason = await refusal(ctx, jobFile);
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
			const session = await record((await loadJob(jobFile)).id, true);
			timer = setInterval(() => {
				if (checking) {
					return;
				}
				checking = true;
				check(ctx, session, jobFile)
					.catch((error: unknown) => {
						if (timer) {
							clearInterval(timer);
							ctx.ui.notify("pi-review can no longer close this review from outside: " + String(error), "warning");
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
