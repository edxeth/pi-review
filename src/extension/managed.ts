import { SessionManager } from "@earendil-works/pi-coding-agent";
import type {
	CustomEntry,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { handoverFile, takeHandover } from "../jobs/handover.mjs";
import {
	agentDirOverride,
	conversationFile,
	hasOwnWorktree,
	isUntrustedWorktree,
	JOB_ENTRY,
	JobError,
	launchFor,
	loadJob,
	processWithConversation,
	readStatus,
	reopenLaunch,
	targetLabel,
	verifyJob,
	writeStatus,
} from "../jobs/jobs.mjs";
import type { Job, JobStatus, Launch } from "../jobs/jobs.mjs";
import type { Selection } from "../settings.mjs";
import { checkFreshness, checkTarget, freshnessOf, snapshot, TargetError } from "../targets/targets.mjs";
import { scopedFixes } from "./fix.ts";
import { runPi } from "./fresh-pi.ts";
import { reviewAt, reviewWidget } from "./previews.ts";
import { trackOpenSession } from "./open-session.ts";
import { changeWarning, isPause } from "./report.ts";
import type { Outcome } from "./report.ts";
import { currentSelection, mayUseProjectModel, replaceProjectModel } from "./settings-ui.ts";

const homeMarker = "pi-review-home";
const outcomeMarker = "pi-review-outcome";
/** Names the file through which a review gives its result to the Pi that waits in the same terminal. */
export const RETURN_FLAG = "review-return";
/** A target that was read from GitHub this recently needs no second look before its review. The result gets one. */
const RECENT_MS = 60_000;

type SwitchOptions = NonNullable<Parameters<ExtensionCommandContext["switchSession"]>[1]>;

/** The conversation in which the user ran /review. Its file does not exist when nothing was said there. */
export type Home = { readonly cwd: string; readonly file: string; readonly empty?: boolean };

const quote = (arg: string) => "'" + arg.replaceAll("'", String.raw`'\''`) + "'";

/** Display only; a launcher must pass argv directly, not a joined shell string. */
function launchCommand(launch: Launch) {
	return "cd " + quote(launch.cwd) + " && " + [launch.executable, ...launch.argv].map(quote).join(" ");
}

/** What the user types to start a prepared review, or to reopen a conversation of it. Display only. */
export async function commandFor(job: Job, sessionFile?: string) {
	if (!job.selection.excludedExtensions) {
		return launchCommand(await (sessionFile ? reopenLaunch(job, sessionFile) : launchFor(job)));
	}
	// Pi's own command would name every extension that stays, and only those of today. The CLI looks them up again.
	const cli = fileURLToPath(new URL("../../skills/review/scripts/review.mjs", import.meta.url));
	const agentDir = agentDirOverride();
	// A start can have failed, also after this was shown. With --retry, the command works before and after that.
	const action = sessionFile ? ["reopen", quote(job.file)] : ["resume", quote(job.file), "--retry"];
	const command = [quote(cli), ...action].join(" ");
	const inAgentDir = agentDir === undefined ? command : "PI_CODING_AGENT_DIR=" + quote(agentDir) + " " + command;
	// The CLI finds Bun on PATH, where a relative entry can lead into the code under review.
	return "cd " + quote(dirname(job.file)) + " && " + inAgentDir;
}

/** The names that a review excludes although this Pi was started with all extensions, or undefined. */
function loadedExclusions({ selection: { excludedExtensions } }: Job) {
	return process.argv.includes("--no-extensions") ? undefined : excludedExtensions?.join(", ");
}

/** The job file that a session belongs to, or undefined for a session that is no review. */
export function sessionJob(ctx: ExtensionContext) {
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type === "custom" && entry.customType === JOB_ENTRY && typeof entry.data === "string") {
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

/** Whether the earlier conversation has a file. Throws when it had one that is gone. */
function hasSavedHome(home: Home) {
	const saved = existsSync(home.file);
	if (!saved && !home.empty) {
		throw new Error("Cannot return to the earlier conversation. Its file is missing: " + home.file);
	}
	return saved;
}

/**
 * Go back to the conversation in which the user ran /review. After a switch, `ctx` belongs to a closed session.
 *
 * @param arrive - Runs in that conversation.
 * @returns False when another extension kept Pi in the review.
 */
export async function returnHome(ctx: ExtensionCommandContext, home: Home, arrive: SwitchOptions["withSession"]) {
	const saved = hasSavedHome(home);
	const sessionDir = dirname(home.file);
	const file = saved ? home.file : await saveSession(SessionManager.create(home.cwd, sessionDir), sessionDir);
	reviewWidget(ctx, "Returning to your conversation…");
	const { cancelled } = await ctx.switchSession(file, { withSession: arrive });
	if (cancelled && !saved) {
		await rm(file);
	}
	return !cancelled;
}

/**
 * Return from a review with excluded extensions that no Pi waits for, as after `pi-review reopen`. The conversation
 * opens in a Pi of its own, because the exclusions apply to the review only. This Pi closes after it.
 */
export async function returnHomeInFreshPi(
	ctx: ExtensionCommandContext,
	job: Job,
	home: Home,
	message: { readonly customType: string; readonly content: string } | undefined,
) {
	const saved = hasSavedHome(home);
	const sessionDir = dirname(home.file);
	const session = saved ? SessionManager.open(home.file) : SessionManager.create(home.cwd, sessionDir);
	if (!existsSync(session.getCwd())) {
		throw new Error("Cannot return to the earlier conversation. Its folder is missing: " + session.getCwd());
	}
	if (message) {
		session.appendCustomMessageEntry(message.customType, message.content, true);
	}
	const file = saved ? home.file : await saveSession(session, sessionDir);
	const agentDir = agentDirOverride();
	const argv = ["--session", file, ...(agentDir === undefined ? [] : ["--agent-dir", agentDir])];
	const { error } = await runPi(ctx, { argv, privateFolder: dirname(job.file) });
	if (error) {
		throw new Error("Could not start Pi for your conversation " + file + ": " + error.message, { cause: error });
	}
	ctx.shutdown();
}

/** Pi applies this flag to every folder that the process opens, so it would run the extensions of the reviewed code. */
function approvesAll() {
	return process.argv.includes("--approve") || process.argv.includes("-a")
		? "This Pi was started with --approve, which would also trust the code under review."
		: undefined;
}

/** Why this Pi process must not open the worktree of a review, or undefined when it can. */
function reasonToStay({ sessionManager }: ExtensionContext) {
	const reason = approvesAll();
	if (reason) {
		return reason;
	}
	const file = sessionManager.getSessionFile();
	const hasConversation = sessionManager.getEntries().some((entry) => entry.type === "message");
	if (hasConversation && !(file && existsSync(file))) {
		return "This conversation is not saved, so starting the review here would lose it.";
	}
}

/** Save the session of a prepared job. Its marker makes the extension that Pi loads there start the review. */
async function createReviewSession(ctx: ExtensionContext, job: Job) {
	const session = SessionManager.create(job.checkout.root, job.sessionDir);
	session.appendCustomEntry(JOB_ENTRY, job.file);
	// Without a file, as with --no-session, Pi cannot come back. The review then ends in its own conversation.
	const origin = ctx.sessionManager.getSessionFile();
	if (origin) {
		session.appendCustomEntry(homeMarker, { cwd: ctx.cwd, file: origin, empty: !existsSync(origin) } satisfies Home);
	}
	return saveSession(session, job.sessionDir);
}

/**
 * Review a prepared job in another Pi in this terminal, and wait until the user comes back.
 *
 * @returns Why the review was not opened, or how its Pi ended and what it hands over. Without a handover, `left` tells
 * where the review is now.
 * @throws When Pi could not start.
 */
export async function reviewInFreshPi(ctx: ExtensionCommandContext, job: Job, launch: Launch) {
	const reason =
		ctx.mode === "tui"
			? hasOwnWorktree(job) && approvesAll()
			: "The review excludes extensions, so it needs a Pi of its own, and this one has no terminal to share.";
	if (reason) {
		return { reason };
	}
	const session = await createReviewSession(ctx, job);
	const file = handoverFile(job);
	// Without the job file, `pi-review end` cannot close a review that the user opened from another conversation.
	const replaced = new Set(["--review-job", "--session-dir", "--session"]);
	const options = launch.argv.filter((arg, index, all) => !replaced.has(arg) && !replaced.has(all[index - 1] ?? ""));
	const ended = await runPi(ctx, {
		argv: [...options, "--session", session, "--" + RETURN_FLAG, file],
		privateFolder: dirname(job.file),
	});
	if (ended.error) {
		// The phase does not tell that the file is unused: a retry elsewhere makes a job with a conversation "prepared" again.
		await rm(session);
		const message = "Could not start Pi for the review: " + ended.error.message + "\nTo start it, run:\n";
		throw new Error(message + (await commandFor(job)), { cause: ended.error });
	}
	const handover = await takeHandover(file);
	if (handover) {
		return { ended, handover };
	}
	return { ended, left: await stateOf(job, session) };
}

/** A review whose Pi has ended. */
export type Left = {
	readonly status: JobStatus;
	/** False when the review never started in that Pi, or when a retry in another terminal has started over since. */
	readonly isLatest: boolean;
	/** The file of a conversation that the job no longer leads to. */
	readonly orphan: string | undefined;
};

async function stateOf(job: Job, session: string): Promise<Left> {
	const status = await readStatus(job);
	const isLatest = session.endsWith(status.detail.sessionId + ".jsonl");
	const entries = SessionManager.open(session).getEntries();
	const isUsed = entries.some((entry) => entry.type === "message");
	return { status, isLatest, orphan: isUsed && !isLatest ? session : undefined };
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
	const file = await createReviewSession(ctx, job);
	const trustedModels = [job.selection.model, ctx.model && ctx.model.provider + "/" + ctx.model.id];
	reviewWidget(ctx, "Opening " + targetLabel(job) + "…");
	const { cancelled } = await ctx.switchSession(file, {
		// Runs after the session_start handlers of the new session. A review that started or failed is not prepared anymore.
		withSession: async (next) => {
			// Without pi-review in the new session, nothing there replaced the model. This context cannot change it. The phase
			// does not tell: another terminal may have started the review.
			if (mayUseProjectModel(next, trustedModels)) {
				next.ui.notify(
					"Pi closes, because the settings of the reviewed change chose the model of this session.",
					"error",
				);
				next.shutdown();
			}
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

/** The job of a saved session, and whether it still has to start. A job that cannot be read is reported when it reopens. */
async function savedJob(file: string) {
	try {
		const job = await loadJob(file);
		return { job, prepared: (await readStatus(job)).phase === "prepared" };
	} catch {
		return { prepared: false };
	}
}

/** The other process that shows this very conversation. Two of them would each save their own continuation. */
async function openElsewhere(ctx: ExtensionContext, file: string) {
	try {
		const job = await loadJob(file);
		const { sessionId } = (await readStatus(job)).detail;
		return sessionId === ctx.sessionManager.getSessionId() ? await processWithConversation(job) : undefined;
	} catch (error) {
		// What is wrong with the job is reported when it starts or reopens.
		if (error instanceof JobError) {
			return undefined;
		}
		throw error;
	}
}

/**
 * Let the session file end with the conversation that another Pi saved in it after this Pi had read it, for example
 * while this one waited at the trust question. Pi continues at the last line, and saves its model there when it starts.
 */
function yieldConversation({ sessionManager: own }: ExtensionContext) {
	const file = own.getSessionFile();
	if (!file || !existsSync(file)) {
		return;
	}
	const saved = SessionManager.open(file);
	const last = saved
		.getEntries()
		.filter(({ id }) => !own.getEntry(id))
		.reverse()
		.find(({ id }) => saved.getBranch(id).some((entry) => entry.type === "message"));
	if (last) {
		saved.branch(last.id);
		saved.appendCustomEntry("pi-review-continue");
	}
}

/** What a result covers. IDs and names only: guidance and the earlier report stay in the private job. */
function provenance({ followUp, full, selection: { profile } }: Job) {
	return {
		mode: followUp?.mode ?? (full ? "full" : undefined),
		from: followUp?.from,
		previousId: followUp?.previousId,
		profile: profile && { id: profile.id, name: profile.name },
	};
}

/** The state of the checkout after a review, or null when it cannot be read. The report does not depend on it. */
async function leftBehind({ checkout }: Job) {
	try {
		return await snapshot(checkout.root);
	} catch (error) {
		if (error instanceof TargetError) {
			return null;
		}
		throw error;
	}
}

/** Tell the user when a review covers less than its target. */
function scopeNotice({ followUp, target }: Job) {
	if (followUp) {
		const range = followUp.from.slice(0, 12) + " to " + target.head.slice(0, 12);
		return followUp.mode === "since"
			? "Reviewing only the changes from " + range + ", not the full pull request."
			: "Following up on review " + followUp.previousId + ": its findings and the changes from " + range + ".";
	}
}

/**
 * Managed sessions start from an authenticated local job, never a slash command pasted as chat. The job comes from the
 * launch flag in a new terminal, or from the session that switchToJob made in this one.
 */
export function managedReview(pi: ExtensionAPI, begin: (ctx: ExtensionContext, job: Job) => Promise<void>) {
	let current: Job | undefined;
	let pending = false;
	let started = false;
	let usedTool = false;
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
	const fixes = scopedFixes(pi, outcomeMarker);
	// First, so that the record exists before a review starts.
	const tracker = trackOpenSession(
		pi,
		(event, ctx) => {
			const flag = pi.getFlag("review-job");
			const starts = event.reason === "startup" && !ctx.sessionManager.getEntries().some((e) => e.type === "message");
			return sessionJob(ctx) ?? (starts && typeof flag === "string" ? flag : undefined);
		},
		fixes,
	);
	pi.on("input", async () => (blocked ? { action: "handled" } : { action: "continue" }));
	const adopt = async (ctx: ExtensionContext, job: Job) => {
		current = job;
		const notice = scopeNotice(job);
		if (notice) {
			ctx.ui.notify(notice, "info");
		}
	};
	/**
	 * Pi takes the model of a session without messages from its settings, which include those of a trusted worktree.
	 *
	 * @throws When that model may still be the choice of the reviewed change.
	 */
	const useOwnModel = async (ctx: ExtensionContext, selection: Selection | undefined) => {
		if (ctx.isProjectTrusted() && (await isUntrustedWorktree(ctx.cwd))) {
			await replaceProjectModel(pi, ctx, selection);
		}
	};
	/**
	 * Make a session that stays open safe, with the user's default when the model of the review is not available.
	 *
	 * @returns Why the review must not start: the default is for the user's next message, not for the review.
	 * @throws When the session has no safe model.
	 */
	const useSafeModel = async (ctx: ExtensionContext, selection: Selection | undefined) => {
		try {
			await useOwnModel(ctx, selection);
		} catch (error) {
			if (selection?.model === undefined) {
				throw error;
			}
			const refusal = error instanceof Error ? error.message : String(error);
			try {
				await useOwnModel(ctx, undefined);
			} catch (error_) {
				const message = error_ instanceof Error ? error_.message : String(error_);
				throw new Error(message === refusal ? refusal : refusal + " " + message, { cause: error_ });
			}
			return refusal;
		}
	};
	/** A saved conversation always opens: the user may have fixed, committed or moved the reviewed files since. */
	const reopen = async (ctx: ExtensionContext, file: string) => {
		try {
			const job = await loadJob(file);
			await adopt(ctx, job);
			ctx.ui.notify("Reopened " + reviewAt(job), "info");
			// The command that Pi prints when it quits names the conversation only.
			const loaded = loadedExclusions(job);
			if (loaded) {
				const command = await commandFor(job, ctx.sessionManager.getSessionFile());
				const advice = ", but this Pi started with all extensions. To leave them out, quit and run:\n";
				ctx.ui.notify("This review excludes " + loaded + advice + command, "warning");
			}
			const freshness = await checkTarget(job.origin.root, job.target);
			reopened = { freshness };
			const changed = changeWarning(job.target.kind, freshness);
			if (changed) {
				ctx.ui.notify(changed, "warning");
			}
			await verifyJob(job, { resume: true });
		} catch (error) {
			// Fixing the findings changes these files, so that is no reason to doubt them.
			if (error instanceof JobError && error.code === "checkout-changed") {
				return;
			}
			const message = error instanceof Error ? error.message : String(error);
			const warning = "Recheck the findings before acting: " + message;
			reopened = { ...reopened, warning };
			ctx.ui.notify(warning, "warning");
		}
	};
	pi.on("session_start", async (event, ctx) => {
		const saved = sessionJob(ctx);
		const hasConversation = ctx.sessionManager.getEntries().some((e) => e.type === "message");
		const flag = pi.getFlag("review-job");
		// Pi was started for this job. The session that a launch names has the marker too, but was not switched to.
		const launched = event.reason === "startup" && typeof flag === "string";
		const elsewhere = launched ? await openElsewhere(ctx, flag) : undefined;
		if (elsewhere !== undefined) {
			blocked = true;
			ctx.ui.notify("This review is already open in process " + elsewhere + ". Return to its terminal.", "error");
			ctx.shutdown();
			return;
		}
		if (saved && hasConversation) {
			return reopen(ctx, saved);
		}
		const file = saved ?? flag;
		// The flag stays set for the whole process. A later /new in this terminal is an ordinary session.
		if (!file || (!saved && event.reason !== "startup")) {
			return;
		}
		// --continue opens the newest conversation of this folder, which can be such an ordinary session.
		if (hasConversation) {
			return;
		}
		let starting: Job | undefined;
		let staysOpen = false;
		let refusal: string | undefined;
		// The review, or the session_start handler that runs after this one, replaces it.
		if (ctx.hasUI) {
			reviewWidget(ctx, "Checking the review worktree…");
		}
		try {
			if (saved && !launched) {
				const { job, prepared } = await savedJob(saved);
				starting = prepared ? job : undefined;
				// Pi keeps the model on /reload. After a failed start, that can be one that the user chose since.
				const keepsModel = !prepared && event.reason === "reload";
				refusal = keepsModel ? undefined : await useSafeModel(ctx, job?.selection);
				// Pi was already open before switchToJob, so it stays open and usable when a later step fails. The user's next
				// message then goes to the model of this session, so not before that model is the user's own.
				staysOpen = true;
				if (!prepared) {
					return await reopen(ctx, saved);
				}
			}
			if (typeof file !== "string") {
				throw new Error("Missing review job file.");
			}
			const job = await loadJob(file);
			if (refusal) {
				throw new Error(refusal);
			}
			const status = await readStatus(job);
			const { sessionId } = status.detail;
			const session = typeof sessionId === "string" ? sessionId : undefined;
			const continuing = process.argv.includes("--continue") || process.argv.includes("-c");
			if (status.phase === "completed" || (continuing && session)) {
				throw new Error(
					"This review has a saved conversation. Open it with: " +
						(await commandFor(job, session && (await conversationFile(job, session)))),
				);
			}
			const loaded = loadedExclusions(job);
			if (loaded) {
				throw new Error(
					"It excludes " + loaded + ", but this Pi started with all extensions. Run: " + (await commandFor(job)),
				);
			}
			starting = job;
			if (resolve(ctx.cwd) !== resolve(job.checkout.root)) {
				throw new Error("This review belongs in another directory. Open it with: " + (await commandFor(job)));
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
						(await commandFor(job, await conversationFile(job, session))),
					{ cause: error },
				);
			}
			const age = Date.now() - Date.parse(job.createdAt);
			const justRead = !launched && age >= 0 && age < RECENT_MS;
			if (!justRead && (await checkFreshness(job.origin.root, job.target)) !== "current") {
				throw new Error("Review target changed or freshness cannot be established. Prepare the job again.");
			}
			await adopt(ctx, job);
			pending = true;
			if (!saved) {
				pi.appendEntry(JOB_ENTRY, job.file);
			}
			if (launched) {
				await useOwnModel(ctx, job.selection);
			}
			await begin(ctx, job);
		} catch (error) {
			blocked = !staysOpen;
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
				if (!staysOpen) {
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
		if (!current || !pending || !started || (!aborted && isPause(reply))) {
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
		const state = await checkTarget(job.origin.root, job.target);
		const changed = changeWarning(job.target.kind, state);
		if (changed) {
			ctx.ui.notify(changed, "warning");
		}
		const status = await readStatus(job);
		const conclude = async (
			ended: "completed" | "cancelled" | "failed",
			facts: { code: string | null; message?: string; snapshot?: string | null },
		) => {
			pi.appendEntry(outcomeMarker, {
				phase: ended,
				code: facts.code ?? undefined,
				freshness: state,
			} satisfies Outcome);
			await writeStatus(job, ended, { ...detail, ...facts });
		};
		const detail = {
			freshness: freshnessOf(state),
			replyModel: reply?.model ?? null,
			stopReason: reply?.stopReason ?? null,
		};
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
		// A review may leave files behind. A later fix must be able to tell them from edits that came afterwards.
		await conclude(phase, {
			code: phase === "failed" && noEvidence ? "NO_SOURCE_READ" : null,
			snapshot: phase === "completed" ? await leftBehind(job) : null,
		});
	});
	pi.on("session_shutdown", async (_event, ctx) => {
		if (blocked) {
			yieldConversation(ctx);
		}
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
				tracksOpen: tracker.isRecorded(),
				...selected,
			});
		},
		/** The requested fix that `/end-review` was called for, or undefined when a person called it. */
		takeFix: (args: string) => fixes.take(args),
		/** The job of this session, or undefined outside a managed review. */
		currentJob: () => current,
		/** How the review in this conversation ended, with what was found out when it was reopened. */
		outcome(ctx: ExtensionContext): Outcome {
			const ended = ctx.sessionManager.getEntries().filter(isOutcomeEntry).at(-1)?.data;
			return { ...ended, ...reopened };
		},
	};
}
