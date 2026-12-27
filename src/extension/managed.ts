import { SessionManager } from "@earendil-works/pi-coding-agent";
import type {
	CustomEntry,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { JobError, readStatus, loadJob, verifyJob, writeStatus, launchFor } from "../jobs/jobs.mjs";
import type { Job } from "../jobs/jobs.mjs";
import { checkFreshness } from "../targets/targets.mjs";
import type { Outcome } from "./report.ts";
import type { registerReproduction, RunEvidence } from "./reproduction.ts";
import { currentSelection } from "./settings-ui.ts";

const marker = "pi-review-job";
const homeMarker = "pi-review-home";
const outcomeMarker = "pi-review-outcome";
/** A target that was read from GitHub this recently needs no second look before its review. The result gets one. */
const RECENT_MS = 60_000;
/** Runs kept in a result. The total is stored beside them. */
const RUN_LIMIT = 50;

type Launch = Awaited<ReturnType<typeof launchFor>>;

type SwitchOptions = NonNullable<Parameters<ExtensionCommandContext["switchSession"]>[1]>;

/** The conversation in which the user ran /review. Its file does not exist when nothing was said there. */
export type Home = { readonly cwd: string; readonly file: string; readonly empty?: boolean };

/** Display only; a launcher must pass argv directly, not a joined shell string. */
export function launchCommand(launch: Launch) {
	return commandText(launch, launch.argv);
}

function commandText(launch: Launch, argv: ReadonlyArray<string>) {
	const quote = (arg: string) => "'" + arg.replaceAll("'", String.raw`'\''`) + "'";
	return "cd " + quote(launch.cwd) + " && " + [launch.executable, ...argv].map(quote).join(" ");
}

/**
 * How to reopen the conversation of a review. It names the file and leaves out --session-dir: Pi would keep using that
 * private folder for the conversations that follow, also after /end-review has returned to the user's project.
 */
export function reopenCommand(launch: Launch, sessionFile: string) {
	const at = launch.argv.indexOf("--session-dir");
	const argv = launch.argv.filter((_arg, index) => index !== at && index !== at + 1);
	return commandText(launch, [...argv, "--session", sessionFile]);
}

/** The saved conversation of a review. Pi puts a date before the ID in the names of the files that it creates. */
export async function conversationFile(job: Job, sessionId: string) {
	const name = (await readdir(job.sessionDir)).find((file) => file.endsWith(sessionId + ".jsonl"));
	if (!name) {
		throw new Error("The conversation " + sessionId + " of review " + job.id + " is gone from " + job.sessionDir + ".");
	}
	return join(job.sessionDir, name);
}

function sessionJob(ctx: ExtensionContext) {
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type === "custom" && entry.customType === marker && typeof entry.data === "string") {
			return entry.data;
		}
	}
}

/**
 * Where /end-review returns to, or undefined for a review that was not started from another conversation. Also undefined
 * when Pi was started with the private folder of the review: it would save the user's later conversations there.
 */
export function homeOf(ctx: ExtensionContext) {
	const entry = ctx.sessionManager.getEntries().find(isHomeEntry);
	const flag = process.argv.indexOf("--session-dir");
	const file = ctx.sessionManager.getSessionFile();
	const inPrivateFolder = flag >= 0 && file !== undefined && resolve(process.argv[flag + 1] ?? "") === dirname(file);
	return inPrivateFolder ? undefined : entry?.data;
}

function isOutcomeEntry(entry: SessionEntry): entry is CustomEntry<Outcome> {
	return entry.type === "custom" && entry.customType === outcomeMarker;
}

function isHomeEntry(entry: SessionEntry): entry is CustomEntry<Home> {
	return entry.type === "custom" && entry.customType === homeMarker;
}

/** Save a session that has no messages yet. Pi saves one only once it has, but it can switch only to a saved one. */
async function saveSession(session: SessionManager, sessionDir: string) {
	// Pi creates the folder of a project only with its first saved conversation.
	await mkdir(sessionDir, { recursive: true, mode: 0o700 });
	const file = join(sessionDir, session.getSessionId() + ".jsonl");
	const lines = [session.getHeader(), ...session.getEntries()].map((entry) => JSON.stringify(entry) + "\n");
	await writeFile(file, lines.join(""), { flag: "wx", mode: 0o600 });
	return file;
}

/**
 * Go back to the conversation in which the user ran /review. After a switch, `ctx` belongs to a closed session.
 *
 * @param arrive - Runs in that conversation.
 * @returns False when another extension kept Pi in the review.
 */
export async function returnHome(ctx: ExtensionCommandContext, home: Home, arrive: SwitchOptions["withSession"]) {
	const saved = existsSync(home.file);
	if (!saved && !home.empty) {
		throw new Error("Cannot return to the earlier conversation. Its file is missing: " + home.file);
	}
	const sessionDir = dirname(home.file);
	const file = saved ? home.file : await saveSession(SessionManager.create(home.cwd, sessionDir), sessionDir);
	ctx.ui.setWidget("review", ["Returning to your earlier conversation..."]);
	const { cancelled } = await ctx.switchSession(file, { withSession: arrive });
	if (cancelled && !saved) {
		await rm(file);
	}
	return !cancelled;
}

/** Why this Pi process must not open the worktree of a review, or undefined when it can. */
function reasonToStay({ sessionManager }: ExtensionContext) {
	// Pi applies this flag to every folder that the process opens, so it would run the extensions of the reviewed code.
	if (process.argv.includes("--approve") || process.argv.includes("-a")) {
		return "This Pi was started with --approve, which would also trust the code under review.";
	}
	const file = sessionManager.getSessionFile();
	const hasConversation = sessionManager.getEntries().some((entry) => entry.type === "message");
	if (hasConversation && !(file && existsSync(file))) {
		return "This conversation is not saved, so starting the review here would lose it.";
	}
}

/**
 * Continue in the worktree of a prepared job, in this terminal. The new session carries the marker of the job, so the
 * extension that Pi loads there starts the review. After a switch, `ctx` belongs to a closed session.
 *
 * @returns Why Pi stayed in the current session, or undefined after a switch.
 */
export async function switchToJob(ctx: ExtensionCommandContext, job: Job, launch: Launch) {
	const reason = reasonToStay(ctx);
	if (reason) {
		return reason;
	}
	const session = SessionManager.create(job.checkout.root, job.sessionDir);
	session.appendCustomEntry(marker, job.file);
	// Without a file, as with --no-session, Pi cannot come back. The review then ends in its own conversation.
	const origin = ctx.sessionManager.getSessionFile();
	if (origin) {
		session.appendCustomEntry(homeMarker, { cwd: ctx.cwd, file: origin, empty: !existsSync(origin) } satisfies Home);
	}
	const file = await saveSession(session, job.sessionDir);
	ctx.ui.setWidget("review", ["Opening the review..."]);
	const { cancelled } = await ctx.switchSession(file, {
		// Runs after the session_start handlers of the new session. A review that started or failed is not prepared anymore.
		withSession: async (next) => {
			if ((await readStatus(job)).phase !== "prepared") {
				return;
			}
			next.ui.notify(
				"The review has not started: pi-review is not loaded in " +
					job.checkout.root +
					". Install it for your user account, not only for one project. If you did not trust this folder, its settings" +
					" were not loaded either. Then start the review with:\n" +
					launchCommand(launch) +
					"\nTo return to an earlier conversation, use /resume and press Tab to show all folders.",
				"error",
			);
		},
	});
	if (!cancelled) {
		return;
	}
	ctx.ui.setWidget("review", undefined);
	await rm(file);
	return "Another extension kept Pi in this conversation.";
}

/** Whether the job of a saved session still has to start. A job that cannot be read is reported when it reopens. */
async function isPrepared(file: string) {
	try {
		return (await readStatus(await loadJob(file))).phase === "prepared";
	} catch {
		return false;
	}
}

/** What a result covers. IDs and names only: guidance and the earlier report stay in the private job. */
function provenance({ followUp, full, reproduce, selection: { profile } }: Job) {
	return {
		mode: followUp?.mode ?? (full ? "full" : reproduce ? "reproduce" : undefined),
		from: followUp?.from,
		previousId: followUp?.previousId,
		profile: profile && { id: profile.id, name: profile.name },
	};
}

/** Tell the user when a review covers less than its target, or can ask to run something. */
function scopeNotice({ followUp, reproduce, target }: Job) {
	if (followUp) {
		const range = followUp.from.slice(0, 12) + " to " + target.head.slice(0, 12);
		return followUp.mode === "since"
			? "Reviewing only the changes from " + range + ", not the full pull request."
			: "Following up on review " + followUp.previousId + ": its findings and the changes from " + range + ".";
	}
	if (reproduce) {
		return "Reproduction in Docker is available. Each container run needs your approval.";
	}
}

/**
 * Managed sessions start from an authenticated local job, never a slash command pasted as chat. The job comes from the
 * launch flag in a new terminal, or from the session that switchToJob made in this one.
 *
 * @param reproduction - Registers review_reproduce. Tests replace it, because the real one needs Docker.
 */
export function managedReview(
	pi: ExtensionAPI,
	begin: (ctx: ExtensionContext, job: Job) => Promise<void>,
	reproduction?: typeof registerReproduction,
) {
	let current: Job | undefined;
	let pending = false;
	let started = false;
	let usedTool = false;
	let canReproduce = false;
	const runs: Array<RunEvidence> = [];
	let progress = Promise.resolve();
	// Pi does not wait for prompt handlers. Keep their writes in order, and never after the final phase.
	const report = (phase: "active" | "waiting") => {
		const job = current;
		if (!job || !pending || !started) {
			return;
		}
		const written = progress.then(async () => {
			if (pending) {
				await writeStatus(job, phase);
			}
		});
		progress = written.catch(() => {});
		return written;
	};
	let reopened: Pick<Outcome, "freshness" | "warning"> = {};
	let blocked = false;
	let reply: { model: string; stopReason: string; text: string } | undefined;
	pi.registerFlag("review-job", { type: "string", description: "Start a prepared pi-review job by absolute path." });
	pi.on("input", async () => (blocked ? { action: "handled" } : { action: "continue" }));
	const adopt = async (ctx: ExtensionContext, job: Job) => {
		current = job;
		if (job.target.kind === "issue" && job.reproduce) {
			// This only offers the tool. Each run still needs its own approval, also after a resume.
			const register = reproduction ?? (await import("./reproduction.ts")).registerReproduction;
			register(pi, job, (run) => {
				runs.push(run);
			});
			canReproduce = true;
		}
		const notice = scopeNotice(job);
		if (notice) {
			ctx.ui.notify(notice, "info");
		}
	};
	/** A saved conversation always opens: the user may have fixed, committed or moved the reviewed files since. */
	const reopen = async (ctx: ExtensionContext, file: string) => {
		try {
			const job = await loadJob(file);
			await adopt(ctx, job);
			ctx.ui.notify("Reopened review " + job.id + " of " + job.target.head, "info");
			const freshness = await checkFreshness(job.origin.root, job.target);
			reopened = { freshness };
			if (freshness !== "current") {
				ctx.ui.notify("Review freshness: " + freshness + ". Recheck the findings before acting.", "warning");
			}
			await verifyJob(job, { resume: true });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const warning = "Recheck the findings before acting: " + message;
			reopened = { ...reopened, warning };
			ctx.ui.notify(warning, "warning");
		}
	};
	pi.on("session_start", async (event, ctx) => {
		const saved = sessionJob(ctx);
		const hasConversation = ctx.sessionManager.getEntries().some((e) => e.type === "message");
		if (saved && (hasConversation || !(await isPrepared(saved)))) {
			return reopen(ctx, saved);
		}
		const file = saved ?? pi.getFlag("review-job");
		// The flag stays set for the whole process. A later /new in this terminal is an ordinary session.
		if (!file || (!saved && event.reason !== "startup")) {
			return;
		}
		// --continue opens the newest conversation of this folder, which can be such an ordinary session.
		if (hasConversation) {
			return;
		}
		let starting: Job | undefined;
		// The review, or the session_start handler that runs after this one, replaces it.
		if (ctx.hasUI) {
			ctx.ui.setWidget("review", ["Checking the worktree before the review starts..."]);
		}
		try {
			if (typeof file !== "string") {
				throw new Error("Missing review job file.");
			}
			const job = await loadJob(file);
			const launch = await launchFor(job);
			const sessionFile = ctx.sessionManager.getSessionFile();
			if (saved && sessionFile && event.previousSessionFile && existsSync(event.previousSessionFile)) {
				// Pi replaces an info notice with the next one. A warning stays in the conversation.
				ctx.ui.notify(
					"Your earlier conversation is saved. Use /end-review to return to it." +
						"\n/resume does not list this review. To reopen it later, run:\n" +
						reopenCommand(launch, sessionFile),
					"warning",
				);
			}
			const status = await readStatus(job);
			const { sessionId } = status.detail;
			const session = typeof sessionId === "string" ? sessionId : undefined;
			const continuing = process.argv.includes("--continue") || process.argv.includes("-c");
			if (status.phase === "completed" || (continuing && session)) {
				throw new Error(
					"This review has a saved conversation. Open it with: " +
						(session ? reopenCommand(launch, await conversationFile(job, session)) : launchCommand(launch)),
				);
			}
			starting = job;
			if (resolve(ctx.cwd) !== resolve(launch.cwd)) {
				throw new Error("This review belongs in another directory. Open it with: " + launchCommand(launch));
			}
			if (!ctx.hasUI || !pi.getCommands().some((c) => c.name === "review" && c.source === "extension")) {
				throw new Error("An interactive session and exactly one pi-review extension are required.");
			}
			try {
				await verifyJob(job);
			} catch (error) {
				// A review can leave files behind before it stops. Name both ways on, because this command cannot continue.
				if (!session || !(error instanceof JobError) || error.code !== "checkout-changed") {
					throw error;
				}
				throw new Error(
					error.message +
						". Review the same target again with --retry for a new worktree, or open the saved conversation with: " +
						reopenCommand(launch, await conversationFile(job, session)),
					{ cause: error },
				);
			}
			const age = Date.now() - Date.parse(job.createdAt);
			const justRead = saved !== undefined && age >= 0 && age < RECENT_MS;
			if (!justRead && (await checkFreshness(job.origin.root, job.target)) !== "current") {
				throw new Error("Review target changed or freshness cannot be established. Prepare the job again.");
			}
			await adopt(ctx, job);
			if (!saved) {
				pi.appendEntry(marker, job.file);
			}
			pending = true;
			await begin(ctx, job);
		} catch (error) {
			// Pi was already open before switchToJob, so it stays open and usable.
			blocked = !saved;
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify("Review blocked: " + message, "error");
			pending = false;
			try {
				if (starting) {
					const status = await readStatus(starting);
					const ownAttempt =
						["accepted", "active", "waiting"].includes(status.phase) && status.detail.pid === process.pid;
					if (status.phase === "prepared" || status.phase === "launched" || ownAttempt) {
						await writeStatus(starting, "failed", { code: "START_FAILED", message: message.slice(0, 512) });
					}
				}
			} finally {
				if (!saved) {
					ctx.shutdown();
				}
			}
		}
	});
	pi.on("agent_start", async () => {
		if (!current || !pending) {
			return;
		}
		started = true;
		await report("active");
	});
	pi.on("tool_execution_end", ({ durationMs }) => {
		// Absent when the tool did not run. A command that ran and failed, such as a failing test, is evidence too.
		if (durationMs !== undefined) {
			usedTool = true;
		}
	});
	pi.on("ui_prompt_start", () => report("waiting"));
	pi.on("ui_prompt_end", () => report("active"));
	pi.on("message_end", async ({ message }) => {
		if (pending && message.role === "assistant") {
			reply = {
				model: message.provider + "/" + message.model,
				stopReason: message.stopReason,
				text: message.content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join("\n"),
			};
		}
	});
	pi.on("agent_settled", async ({ aborted }, ctx) => {
		if (!current || !pending || !started) {
			return;
		}
		const job = current;
		pending = false;
		await progress;
		// The prompt holds no code, so an answer without a single tool call cannot be a review.
		const noEvidence = !usedTool;
		const phase =
			aborted || reply?.stopReason === "aborted"
				? "cancelled"
				: reply?.stopReason === "stop" && !noEvidence
					? "completed"
					: "failed";
		if (phase === "failed" && noEvidence) {
			ctx.ui.notify("The agent answered without looking at the code. Review incomplete.", "error");
		}
		const freshness = await checkFreshness(job.origin.root, job.target);
		if (freshness !== "current") {
			ctx.ui.notify("Review freshness: " + freshness + ". Verify before acting.", "warning");
		}
		const status = await readStatus(job);
		const conclude = async (
			ended: "completed" | "cancelled" | "failed",
			facts: { code: string | null; message?: string },
		) => {
			pi.appendEntry(outcomeMarker, { phase: ended, code: facts.code ?? undefined, freshness } satisfies Outcome);
			await writeStatus(job, ended, { ...detail, ...facts });
		};
		const detail = { freshness, replyModel: reply?.model ?? null, stopReason: reply?.stopReason ?? null };
		if (phase === "completed" && reply) {
			// Only the visible final answer is shared with the coordinator. A retry gets its own file.
			const artifact = {
				schema: 1,
				id: job.id,
				attempt: status.attempt,
				head: job.target.head,
				base: job.target.base,
				...provenance(job),
				...detail,
				...(canReproduce && { runs: runs.slice(-RUN_LIMIT), runCount: runs.length }),
				answer: reply.text,
			};
			if (!reply.text.trim()) {
				await conclude("failed", { code: "EMPTY_REPLY", message: "The review returned no findings or verdict." });
				return;
			}
			try {
				await writeFile(join(dirname(job.file), "result-" + status.attempt + ".json"), JSON.stringify(artifact), {
					flag: "wx",
					mode: 0o600,
				});
			} catch (error) {
				await conclude("failed", { code: "RESULT_WRITE_FAILED", message: "Could not save the final review." });
				throw error;
			}
		}
		await conclude(phase, { code: phase === "failed" && noEvidence ? "NO_SOURCE_READ" : null });
	});
	pi.on("session_shutdown", async () => {
		const interrupted = pending;
		pending = false;
		await progress;
		if (interrupted && current) {
			await writeStatus(current, "interrupted");
		}
	});
	return {
		async accept(ctx: ExtensionContext, job: Job) {
			const selected = currentSelection(ctx, pi);
			await writeStatus(job, "accepted", {
				pid: process.pid,
				sessionId: ctx.sessionManager.getSessionId(),
				...selected,
			});
		},
		/** The job of this session, or undefined outside a managed review. */
		currentJob: () => current,
		/** How the review in this conversation ended, with what was found out when it was reopened. */
		outcome(ctx: ExtensionContext): Outcome {
			const ended = ctx.sessionManager.getEntries().filter(isOutcomeEntry).at(-1)?.data;
			return { ...ended, ...reopened };
		},
	};
}
