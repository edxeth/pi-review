import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolve, dirname, join } from "node:path";
import { writeFile } from "node:fs/promises";
import { JobError, readStatus, isUntrustedWorktree, loadJob, verifyJob, writeStatus, launchFor } from "./lib/jobs.mjs";
import type { Job } from "./lib/jobs.mjs";
import { checkFreshness } from "./lib/targets.mjs";
import type { registerReproduction, RunEvidence } from "./reproduction.ts";
import { registerSource } from "./source.ts";
import { currentSelection } from "./settings-ui.ts";

const marker = "pi-review-job";
/** Runs kept in a result. The total is stored beside them. */
const RUN_LIMIT = 50;

/** Display only; a launcher must pass argv directly, not a joined shell string. */
export function launchCommand(launch: Awaited<ReturnType<typeof launchFor>>, session?: string) {
	const quote = (arg: string) => "'" + arg.replaceAll("'", String.raw`'\''`) + "'";
	const args = [launch.executable, ...launch.argv];
	if (session) {
		args.push("--session", session);
	}
	return "cd " + quote(launch.cwd) + " && " + args.map(quote).join(" ");
}

function sessionJob(ctx: ExtensionContext) {
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type === "custom" && entry.customType === marker && typeof entry.data === "string") {
			return entry.data;
		}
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
		return "Reproduction is available. Nothing runs until you approve the exact command.";
	}
}

/**
 * Managed sessions start from an authenticated local job, never a slash command pasted as chat.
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
	let inspectedSource = false;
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
	let blocked = false;
	let reply: { model: string; stopReason: string; text: string } | undefined;
	pi.registerFlag("review-job", { type: "string", description: "Start a prepared pi-review job by absolute path." });
	pi.on("project_trust", async ({ cwd }) => {
		try {
			if (await isUntrustedWorktree(cwd)) {
				return { trusted: "no" };
			}
		} catch {
			// A broken checkout registry cannot establish trust.
			return { trusted: "no" };
		}
		return { trusted: "undecided" };
	});
	pi.on("tool_call", async (event) => {
		const allowed = event.toolName === "review_source" || (canReproduce && event.toolName === "review_reproduce");
		if (blocked || (current?.isolated && !allowed)) {
			return {
				block: true,
				reason: canReproduce
					? "Isolated review: only pinned source inspection and approved reproduction are enabled."
					: "Isolated review: only pinned source inspection is enabled.",
			};
		}
	});
	pi.on("input", async () => (blocked ? { action: "handled" } : { action: "continue" }));
	pi.on("session_start", async (event, ctx) => {
		const flag = pi.getFlag("review-job");
		const saved = sessionJob(ctx);
		let starting: Job | undefined;
		if (!flag && !saved) {
			return;
		}
		try {
			const file = saved ?? flag;
			if (typeof file !== "string") {
				throw new Error("Missing review job file.");
			}
			const job = await loadJob(file);
			const launch = await launchFor(job);
			if (!saved) {
				const status = await readStatus(job);
				if (status.phase === "completed") {
					throw new Error("Review already completed. Reopen with " + launchCommand(launch) + " --continue");
				}
				starting = job;
			}
			const reopen = () => launchCommand(launch, ctx.sessionManager.getSessionFile());
			if (
				flag !== job.file ||
				resolve(ctx.cwd) !== resolve(launch.cwd) ||
				(job.isolated &&
					(!process.argv.includes("--no-approve") ||
						!process.argv.includes("--no-context-files") ||
						!process.argv.includes("--no-mcp") ||
						resolve(ctx.sessionManager.getSessionDir()) !== resolve(job.sessionDir)))
			) {
				throw new Error("Unsafe review startup. Reopen with: " + reopen());
			}
			if (!ctx.hasUI || !pi.getCommands().some((c) => c.name === "review" && c.source === "extension")) {
				throw new Error("An interactive session and exactly one pi-review extension are required.");
			}
			try {
				await verifyJob(job, { resume: Boolean(saved) });
			} catch (error) {
				if (!saved || !(error instanceof JobError) || error.code !== "checkout-changed") {
					throw error;
				}
				ctx.ui.notify("The reviewed files have changed. Recheck the findings before acting.", "warning");
			}
			const freshness = await checkFreshness(job.origin.root, job.target);
			if (freshness !== "current") {
				if (!saved) {
					throw new Error("Review target changed or freshness cannot be established. Prepare the job again.");
				}
				ctx.ui.notify("Review freshness: " + freshness + ". Recheck the findings before acting.", "warning");
			}
			if (!saved && (event.reason !== "startup" || ctx.sessionManager.getEntries().some((e) => e.type === "message"))) {
				throw new Error("A managed review needs a fresh session.");
			}
			current = job;
			if (job.isolated) {
				registerSource(pi, job, () => {
					inspectedSource = true;
				});
			}
			if (job.isolated && job.target.kind === "issue" && job.reproduce) {
				// This only offers the tool. Each run still needs its own approval, also after a resume.
				const register = reproduction ?? (await import("./reproduction.ts")).registerReproduction;
				register(pi, job, (run) => {
					runs.push(run);
				});
				pi.setActiveTools(["review_source", "review_reproduce"]);
				canReproduce = true;
			}
			const notice = scopeNotice(job);
			if (notice) {
				ctx.ui.notify(notice, "info");
			}
			if (saved) {
				ctx.ui.notify("Reopened review " + job.id + " at " + job.target.head, "info");
				return;
			}
			pi.appendEntry(marker, job.file);
			pending = true;
			await begin(ctx, job);
		} catch (error) {
			blocked = true;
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
				ctx.shutdown();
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
		const noEvidence = job.isolated && !inspectedSource;
		const phase =
			aborted || reply?.stopReason === "aborted"
				? "cancelled"
				: reply?.stopReason === "stop" && !noEvidence
					? "completed"
					: "failed";
		if (phase === "failed" && noEvidence) {
			ctx.ui.notify("The agent never read the pinned source. Review incomplete.", "error");
		}
		const freshness = await checkFreshness(job.origin.root, job.target);
		if (freshness !== "current") {
			ctx.ui.notify("Review freshness: " + freshness + ". Verify before acting.", "warning");
		}
		const status = await readStatus(job);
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
				await writeStatus(job, "failed", {
					...detail,
					code: "EMPTY_REPLY",
					message: "The review returned no findings or verdict.",
				});
				return;
			}
			try {
				await writeFile(join(dirname(job.file), "result-" + status.attempt + ".json"), JSON.stringify(artifact), {
					flag: "wx",
					mode: 0o600,
				});
			} catch (error) {
				await writeStatus(job, "failed", {
					...detail,
					code: "RESULT_WRITE_FAILED",
					message: "Could not save the final review.",
				});
				throw error;
			}
		}
		await writeStatus(job, phase, { ...detail, code: phase === "failed" && noEvidence ? "NO_SOURCE_READ" : null });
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
		isolated: () => current?.isolated ?? false,
		/** The job of this session, or undefined outside a managed review. */
		currentJob: () => current,
	};
}
