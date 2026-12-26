/** Interactive review and investigation commands. Derived from Earendil Works' pi-review. */
import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerQueue } from "./queue.ts";
import { Text } from "@earendil-works/pi-tui";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { parseReview } from "./arguments.ts";
import { selectTarget } from "./selector.ts";
import { instructions, ISSUE_SUMMARY, REVIEW_FIX_FINDINGS_PROMPT, REVIEW_SUMMARY_PROMPT } from "./instructions.ts";
import { type Request, type Resolved, type Identity, identify, snapshot, resolveTarget } from "./lib/targets.mjs";
import { assertLocalReviewAllowed, isUntrustedWorktree, prepareJob, readStatus, type Job } from "./lib/jobs.mjs";
import { readSettings, settingsPath, resolveSettings, type Selection } from "./lib/settings.mjs";
import { currentSelection, applySelection, restoreSelection, configureSettings } from "./settings-ui.ts";
import { managedReview, launchCommand } from "./managed.ts";

const REVIEW_STATE_TYPE = "review-session";
const REVIEW_ANCHOR_TYPE = "review-anchor";
const REVIEW_SETTINGS_TYPE = "review-settings";

type ReviewSessionState = {
	active: boolean;
	originId?: string;
	mode?: "current" | "branch";
	original?: ReturnType<typeof currentSelection>;
	selection?: Selection;
	destination?: Identity;
	snapshot?: string;
	kind?: Request["kind"];
	jobId?: string;
};

type ReviewSettingsState = {
	customInstructions?: string;
};

function setReviewWidget(ctx: ExtensionContext, active: boolean) {
	if (!ctx.hasUI) return;
	if (!active) {
		ctx.ui.setWidget("review", undefined);
		return;
	}

	ctx.ui.setWidget("review", (_tui, theme) => {
		const message = "Review session active, return with /end-review";
		const text = new Text(theme.fg("warning", message), 0, 0);
		return {
			render(width: number) {
				return text.render(width);
			},
			invalidate() {
				text.invalidate();
			},
		};
	});
}

function getReviewState(ctx: ExtensionContext): ReviewSessionState | undefined {
	let state: ReviewSessionState | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === REVIEW_STATE_TYPE) {
			state = entry.data as ReviewSessionState | undefined;
		}
	}

	return state;
}

function getReviewSettings(ctx: ExtensionContext): ReviewSettingsState {
	let state: ReviewSettingsState | undefined;
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type === "custom" && entry.customType === REVIEW_SETTINGS_TYPE) {
			state = entry.data as ReviewSettingsState | undefined;
		}
	}

	return {
		customInstructions: state?.customInstructions?.trim() || undefined,
	};
}

function errorText(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

async function canFix(ctx: ExtensionContext, state: ReviewSessionState) {
	const before = state.destination;
	if (!before?.branch || !state.snapshot) return false;
	const now = await identify(ctx.cwd);
	return (
		before.root === now.root &&
		before.commonDir === now.commonDir &&
		before.branch === now.branch &&
		before.head === now.head &&
		state.snapshot === (await snapshot(ctx.cwd))
	);
}

/** Install one pair of commands, with state scoped to this Pi instance. */
export default function reviewExtension(pi: ExtensionAPI) {
	let active: ReviewSessionState | undefined;
	let busy = false;
	let navigating = false;
	registerQueue(pi);

	function record(ctx: ExtensionContext, state: ReviewSessionState) {
		pi.appendEntry(REVIEW_STATE_TYPE, state);
		active = state.active ? state : undefined;
		setReviewWidget(ctx, state.active);
	}

	const managed = managedReview(pi, async (ctx, job) => {
		await start(ctx, job.target, job.selection, job.extra, job);
	});

	pi.on("session_start", (_event, ctx) => {
		const saved = getReviewState(ctx);
		active = saved?.active ? saved : undefined;
		setReviewWidget(ctx, !!active);
	});

	pi.on("session_tree", async (_event, ctx) => {
		if (navigating) return;
		const previous = active;
		const saved = getReviewState(ctx);
		active = saved?.active ? saved : undefined;
		setReviewWidget(ctx, !!active);
		if (previous && !active && previous.original) await restoreSelection(pi, ctx, previous.original);
		if (active?.selection && !previous) await applySelection(pi, ctx, active.selection);
	});

	async function start(
		ctx: ExtensionContext,
		target: Resolved,
		selection: Selection,
		extra?: string,
		job?: Job,
		mode: "current" | "branch" = "branch",
		originId?: string,
	) {
		const destination = job?.checkout ?? (await identify(ctx.cwd));
		if (target.head !== destination.head)
			throw new Error("The working revision differs from the requested review. Prepare a clean review job.");
		for (const notice of target.notices) ctx.ui.notify(notice, "warning");
		const original = currentSelection(ctx, pi);
		const before = await snapshot(destination.root);
		if (target.snapshot && target.snapshot !== before) throw new Error("The requested snapshot changed. Start again.");
		const prompt = await instructions(destination.root, target, job?.isolated ?? false, extra);
		if (!originId && mode === "branch") {
			originId = ctx.sessionManager.getLeafId() ?? undefined;
			if (!originId) {
				pi.appendEntry(REVIEW_ANCHOR_TYPE, { createdAt: new Date().toISOString() });
				originId = ctx.sessionManager.getLeafId() ?? undefined;
			}
			if (!originId) throw new Error("Cannot establish review origin.");
		}
		try {
			await applySelection(pi, ctx, selection);
			if (before !== (await snapshot(destination.root)))
				throw new Error("The checkout changed while starting this review.");
			if (job) await managed.accept(ctx, job);
			record(ctx, {
				active: true,
				original,
				selection,
				mode,
				originId,
				kind: target.kind,
				destination,
				snapshot: before,
				jobId: job?.id,
			});
			ctx.ui.notify("Starting " + target.kind + " review at " + target.head.slice(0, 12), "info");
			pi.sendUserMessage(prompt);
		} catch (error) {
			if (active) record(ctx, { active: false });
			await restoreSelection(pi, ctx, original);
			throw error;
		}
	}

	async function direct(ctx: ExtensionCommandContext, args: string) {
		if (active) throw new Error("Already reviewing. Use /end-review first.");
		if (args.trim() === "settings") return configureSettings(pi, ctx);
		if (managed.isolated()) throw new Error("Start a separate session for another review.");
		// Use the caller's trusted checkout only. Never let a PR select the provider
		// that will receive its code, even when Pi normally trusts every project.
		const editingProject = args.trim() === "settings project";
		let project: string | undefined;
		if (ctx.isProjectTrusted() && !(await isUntrustedWorktree(ctx.cwd))) {
			const root = (await identify(ctx.cwd)).root;
			if (editingProject || existsSync(settingsPath(root))) {
				// Pi can return true without ever asking about a folder that has only pi-review.json.
				const saved = new ProjectTrustStore(dirname(settingsPath())).getEntry(root);
				if (
					saved?.decision !== false &&
					((saved?.decision && saved.path === root) ||
						(await ctx.ui.confirm(
							"Use project review settings?",
							settingsPath(root) +
								" can change the model provider that receives your code. Only allow settings you trust.",
						)))
				)
					project = root;
			}
		}
		if (editingProject) {
			if (!project) throw new Error("Open a trusted development checkout to edit project settings.");
			return configureSettings(pi, ctx, project);
		}
		const parsed = parseReview(args);
		let custom = getReviewSettings(ctx).customInstructions;
		const request =
			parsed.request ??
			(await selectTarget(pi, ctx, custom, (text) => {
				custom = text;
				pi.appendEntry(REVIEW_SETTINGS_TYPE, { customInstructions: text });
			}));
		if (!request) return;
		const extra = [custom, parsed.extra].filter(Boolean).join("\n\n");
		const selection = resolveSettings(readSettings(project), request.kind, parsed.overrides, currentSelection(ctx, pi));
		if (request.kind === "pr" || request.kind === "issue" || request.kind === "commit") {
			// A checkout of submitted code always belongs in the registered review workspace.
			if (parsed.checkout)
				ctx.ui.notify("Checking out this PR in an isolated worktree, not over your current branch.", "info");
			const options = { selection, extra: extra || undefined };
			let prepared = await prepareJob(ctx.cwd, request, options);
			const status = await readStatus(prepared.job);
			if (status.phase !== "prepared") {
				const choices = ["Keep existing review", "Start a second opinion"];
				if (["failed", "cancelled", "interrupted"].includes(status.phase)) choices.push("Retry");
				const choice = await ctx.ui.select(
					"Existing review: " + status.phase + " at " + prepared.job.checkout.root,
					choices,
				);
				if (!choice || choice === "Keep existing review") return;
				prepared = await prepareJob(ctx.cwd, request, {
					...options,
					retry: choice === "Retry",
					secondOpinion: choice === "Start a second opinion",
				});
				if ((await readStatus(prepared.job)).phase !== "prepared")
					throw new Error("This review is not ready to launch.");
			}
			const { job, launch, reused } = prepared;
			ctx.ui.notify(
				(reused ? "Existing" : "Prepared") +
					" isolated " +
					request.kind +
					" review: " +
					job.checkout.root +
					"\n" +
					launchCommand(launch),
				"info",
			);
			return;
		}
		if (request.kind === "folder" || request.kind === "uncommitted") await assertLocalReviewAllowed(ctx.cwd);
		const target = await resolveTarget(ctx.cwd, request, { jobId: randomUUID() });
		const entries = ctx.sessionManager.getEntries();
		const first = entries.find((e) => e.type === "message" && e.message.role === "user");
		let mode: "current" | "branch" = "branch";
		let origin: string | undefined;
		if (first) {
			const choice = await ctx.ui.select("Start review in:", ["Empty branch", "Current session"]);
			if (!choice) return;
			if (choice === "Current session") mode = "current";
			else {
				origin = ctx.sessionManager.getLeafId() ?? undefined;
				if (!origin) throw new Error("Cannot establish the original session position.");
				navigating = true;
				const result = await ctx.navigateTree(first.id, { summarize: false, label: "code-review" }).finally(() => {
					navigating = false;
				});
				if (result.cancelled) return;
				ctx.ui.setEditorText("");
			}
		}
		try {
			await start(ctx, target, selection, extra, undefined, mode, origin);
		} catch (error) {
			if (origin) await ctx.navigateTree(origin, { summarize: false });
			throw error;
		}
	}

	async function finish(ctx: ExtensionCommandContext) {
		const state = active;
		if (!state) throw new Error("Not in a review. Use /review first.");
		const issue = state.kind === "issue";
		const branch = state.mode !== "current";
		const options = ["Return only"];
		if (branch) options.push(issue ? "Return with investigation summary" : "Return and summarize");
		const fix = issue ? "Return and implement proposal" : "Return and fix findings";
		if (!managed.isolated() && (await canFix(ctx, state))) options.push(fix);
		const choice = await ctx.ui.select(issue ? "Finish issue investigation:" : "Finish review:", options);
		if (!choice) return;
		if (branch) {
			if (!state.originId) throw new Error("No saved review origin. Stay in this session.");
			const nav = await ctx.navigateTree(state.originId, {
				summarize: choice !== "Return only",
				replaceInstructions: true,
				customInstructions: issue ? ISSUE_SUMMARY : REVIEW_SUMMARY_PROMPT,
			});
			if (nav.cancelled) return;
		}
		// Tree navigation normally restored the model in session_tree. Current mode has no navigation.
		if (active && state.original) await restoreSelection(pi, ctx, state.original);
		record(ctx, { active: false });
		if (choice === fix) {
			if (managed.isolated() || !(await canFix(ctx, state)))
				throw new Error("Checkout changed. No implementation was queued.");
			pi.sendUserMessage(
				issue
					? "Implement the verified proposal locally. Do not write to the tracker or publish."
					: REVIEW_FIX_FINDINGS_PROMPT,
				{ deliverAs: "followUp" },
			);
		}
	}

	async function run(ctx: ExtensionCommandContext, action: () => Promise<void>) {
		if (!ctx.hasUI) throw new Error("Review commands require interactive Pi.");
		if (!ctx.isIdle()) return ctx.ui.notify("Wait for the current response to finish.", "warning");
		if (busy) return ctx.ui.notify("A review command is already running.", "warning");
		busy = true;
		try {
			await action();
		} catch (error) {
			ctx.ui.notify(errorText(error), "error");
		} finally {
			busy = false;
		}
	}

	pi.registerCommand("review", {
		description: "Review changes or investigate an issue (pr, issue, branch, commit, folder, uncommitted, settings)",
		handler: (args, ctx) => run(ctx, () => direct(ctx, args)),
	});
	pi.registerCommand("end-review", {
		description: "Finish a review or investigation and return to your original model",
		handler: (_args, ctx) => run(ctx, () => finish(ctx)),
	});
}
