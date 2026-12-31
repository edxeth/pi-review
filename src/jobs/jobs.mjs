import { readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	assertOutside,
	createWorktree,
	hasOwnWorktree,
	isLinkedWorktree,
	isUntrustedWorktree,
	planWorktree,
	preparedSnapshot,
	registerGitDir,
	releasePins,
	releaseWorktree,
	removeWorktree,
	repositoryName,
	verifyJob as verifyCheckout,
	verifyPlacement,
	worktreeJob,
} from "./checkout.mjs";
import { extensionArguments } from "./extensions.mjs";
import { resolveFollowUp, verifyFollowUp } from "./follow-up.mjs";
import { append, publishText, readLast } from "./journal.mjs";
import { processState } from "./process.mjs";
import { endConversation, openSessions } from "./sessions.mjs";
import {
	advance,
	agentDirOverride,
	commitJob,
	createJob,
	digest,
	discardJob,
	isKind,
	isLocalKind,
	JobError,
	lastStatus,
	loadJob,
	openState,
	requireState,
	pathsOf,
	PREPARING,
	readDraft,
	readJob,
	readStatus,
	RUNNING,
	statOf,
	writeDraft,
	writeStatus,
} from "./state.mjs";
import { findProgram } from "../targets/process.mjs";
import { cancellation, identify, resolveTarget, TargetError } from "../targets/targets.mjs";

/** Marks a Pi session as the conversation of the job whose file it names. */
export const JOB_ENTRY = "pi-review-job";

export {
	agentDirOverride,
	endConversation,
	hasOwnWorktree,
	isUntrustedWorktree,
	JobError,
	loadJob,
	readStatus,
	worktreeJob,
	writeStatus,
};

/** See jobs.d.mts. */
export async function verifyJob(job, options) {
	// Before the checkout: a resumed session goes on after "checkout-changed" and must not skip this check.
	try {
		await verifyFollowUp(job);
	} catch (error) {
		// An open conversation already has the earlier report, so losing the original does not close it. A launch or retry
		// still needs it, and every check of the checkout below still applies.
		if (!options?.resume || error?.code !== "follow-up-unavailable") {
			throw error;
		}
	}
	await verifyCheckout(job, options);
}

/** Refuse options that contradict each other or the target, before anything is stored or fetched. */
function checkOptions(kind, { instructions, extra, followUp, since, full }) {
	const refuse = (message) => {
		throw new JobError("invalid-options", message);
	};
	for (const [name, value] of Object.entries({ instructions, extra, since })) {
		if (value !== undefined && typeof value !== "string") {
			refuse(`The option ${name} must be text`);
		}
	}
	for (const [name, value] of Object.entries({ followUp, full })) {
		if (value !== undefined && typeof value !== "boolean") {
			refuse(`The option ${name} must be true or false`);
		}
	}
	if (instructions !== undefined && extra !== undefined) {
		refuse("Give either instructions or its older name extra, not both");
	}
	// An empty revision must not turn into a review of the whole pull request.
	if (since === "") {
		refuse("The option since needs a commit");
	}
	const scopes = [followUp, since !== undefined, full].filter(Boolean).length;
	if (scopes > 1) {
		refuse("Choose only one of followUp, since and full");
	}
	if (scopes > 0 && kind !== "pr") {
		refuse("followUp, since and full apply to pull requests only");
	}
}

/** Whether a review looks at the checkout that the caller is in. */
function isInPlace(kind, inPlace) {
	if (inPlace && kind !== "branch" && !isLocalKind(kind)) {
		throw new JobError("invalid-options", "inPlace applies to branches and local changes only");
	}
	return isLocalKind(kind) || inPlace === true;
}

/** Refuse to go on beside a process that prepares, or may still prepare, the same review. */
async function assertPreparerGone(id, record) {
	const state = await processState(record.writer);
	if (state === "alive") {
		throw new JobError("job-preparing", `Job ${id} is already being prepared for this target`, { jobId: id });
	}
	if (state === "unknown") {
		throw new JobError(
			"job-owner-unknown",
			`Job ${id} was being prepared by a process that cannot be checked from here`,
			{ jobId: id },
		);
	}
}

/** Claim a request before anything is fetched for it. */
async function reserve(state, key) {
	const id = await createJob(state);
	try {
		for (;;) {
			const bound = await readLast(key);
			const last = bound && (await lastStatus(state, bound.record.jobId));
			if (last && PREPARING.has(last.record.phase)) {
				await assertPreparerGone(bound.record.jobId, last.record);
			}
			if (await append(key, bound?.seq ?? 0, { jobId: id })) {
				return id;
			}
		}
	} catch (error) {
		await discardJob(state, id);
		throw error;
	}
}

/** Turn a planned job whose checkout exists into a prepared one. Safe to repeat after a crash. */
async function finish(state, draft) {
	await verifyPlacement(draft);
	const seen = await preparedSnapshot(draft);
	if (hasOwnWorktree(draft)) {
		await registerGitDir(state, draft);
	}
	const job = await commitJob(state, { ...draft, snapshot: seen });
	const last = await lastStatus(state, job.id);
	// Two recovering processes can both get here; the job is prepared once.
	if (last.record.phase === "fetched") {
		await advance(state, job.id, last, "prepared");
	}
	return job;
}

/** Complete a preparation whose process is gone, or give it up without touching its files. */
async function recover(state, id, last) {
	try {
		return await finish(state, await readDraft(state, id));
	} catch (error) {
		// An incomplete checkout is left for the user; the caller prepares a new one elsewhere.
		await advance(state, id, last, "interrupted", { code: codeOf(error) });
		return undefined;
	}
}

/** Make a job that did not complete launchable again. */
async function reopen(state, job, last) {
	const { phase, owner, writer } = last.record;
	const refuse = (code, reason) => {
		throw new JobError(code, `Job ${job.id} is ${phase} and ${reason}`, { jobId: job.id, phase });
	};
	if (RUNNING.has(phase)) {
		const process = await processState(owner ?? writer);
		if (process === "alive") {
			refuse("job-active", "its process still runs");
		}
		if (process === "unknown") {
			refuse("job-owner-unknown", "its process cannot be checked from here");
		}
	}
	await verifyJob(job);
	if (!(await advance(state, job.id, last, "prepared"))) {
		refuse("job-active", "another process has just changed it");
	}
}

/** Retry a specific unfinished job without resolving against a different checkout or branch. */
export async function retryJob(job) {
	const state = await requireState(job.id);
	const last = await lastStatus(state, job.id);
	if (
		!last ||
		!["launched", "accepted", "active", "waiting", "failed", "cancelled", "interrupted"].includes(last.record.phase)
	) {
		throw new JobError("invalid-transition", "Only an unfinished attempt can be retried", { jobId: job.id });
	}
	try {
		await reopen(state, job, last);
	} catch (error) {
		// This job is bound to its checkout, so only a new job can start over beside the files that were left there.
		if (error?.code !== "checkout-changed") {
			throw error;
		}
		throw new JobError(
			"checkout-changed",
			`${error.message}. Review the same target again with --retry instead of resuming this job: that keeps these files and starts over`,
			{ jobId: job.id, cause: error },
		);
	}
}

/** The job to hand out again instead of a new one, or undefined when a new one is due. */
async function reuse(state, id, { retry, another }) {
	const last = await lastStatus(state, id);
	if (last === undefined) {
		return undefined;
	}
	const { phase } = last.record;
	if (PREPARING.has(phase)) {
		await assertPreparerGone(id, last.record);
		return recover(state, id, last);
	}
	// It failed or was given up before it had a checkout to continue with.
	if ((await statOf(pathsOf(state, id).file)) === undefined) {
		return undefined;
	}
	const job = await readJob(state, id);
	const wantsAnother = another && !retry;
	if (wantsAnother && phase !== "prepared") {
		return undefined;
	}
	if (!RUNNING.has(phase) && (await statOf(job.checkout.root)) === undefined) {
		return undefined;
	}
	if (phase === "prepared") {
		try {
			await verifyJob(job);
		} catch (error) {
			if (wantsAnother && error instanceof JobError) {
				return undefined;
			}
			throw error;
		}
	} else if (retry && phase !== "completed") {
		try {
			await reopen(state, job, last);
		} catch (error) {
			// A review may run tests, which can leave files. They stay in the old worktree; the retry gets a new one.
			if (error?.code !== "checkout-changed" || !hasOwnWorktree(job)) {
				throw error;
			}
			return undefined;
		}
	}
	return job;
}

function codeOf(error) {
	return typeof error?.code === "string" && /^[\w-]{1,64}$/.test(error.code) ? error.code : "unexpected-error";
}

/**
 * The options that make reviews of one target different. Only the digest of this value is stored.
 *
 * Stored keys depend on the names and their order: `extra` holds the guidance under either name, and fields added
 * later are left undefined when unused, so that jobs of earlier versions are still found.
 */
function variantOf({ selection, instructions, extra, secondOpinion = false, full }) {
	const { model, thinking, profile, excludedExtensions } = selection;
	return {
		model,
		thinking,
		extra: instructions ?? extra,
		secondOpinion,
		// The name and description are labels for people; a new label is not a new review.
		profile: profile && { id: profile.id, instructions: profile.instructions },
		full: full || undefined,
		excludedExtensions,
	};
}

/** What makes two resolved targets the same review. */
function targetKeyOf(origin, target, variant, followUp, local) {
	const { kind, head, base, mergeBase, paths, repo, number } = target;
	return digest({
		repository: origin.commonDir,
		target: { kind, head, base, mergeBase, paths, repo, number },
		// New discussion is new evidence for an issue, also at an unchanged revision.
		issue: kind === "issue" ? [target.title, target.body] : undefined,
		checkout: local ? [origin.root, target.snapshot] : undefined,
		...variant,
		// The previous job never changes once it is completed, so its ID also stands for its report.
		followUp: followUp && { mode: followUp.mode, from: followUp.from, previousId: followUp.previousId },
	});
}

/** See jobs.d.mts. */
export async function prepareJob(cwd, request, options) {
	const { selection, instructions, extra, worktreeRoot, secondOpinion = false, retry = false } = options;
	const { followUp: wantsFollowUp, since, full, inPlace, signal, onStep, listExtensions } = options;
	if (!isKind(request?.kind)) {
		throw new JobError("invalid-request", "The review request has no known target kind");
	}
	checkOptions(request.kind, options);
	const local = isInPlace(request.kind, inPlace);
	const variant = variantOf(options);
	// First, because an exclusion that cannot work must not leave a prepared review behind.
	const extensions = await extensionArguments(selection.excludedExtensions, listExtensions);
	const state = await openState();
	const origin = await identify(cwd);
	await assertOutside(origin, state, "pi-review state directory");
	const { kind, ref, base, paths, repo } = request;
	const requestKey = digest({
		repository: origin.commonDir,
		checkout: origin.root,
		request: { kind, ref, base, paths, repo },
		directory: paths && (await realpath(cwd)),
		...variant,
		followUp: wantsFollowUp || undefined,
		since,
		inPlace: (inPlace && !isLocalKind(kind)) || undefined,
	});

	const id = await reserve(state, join(state, "keys", requestKey));
	let claimed = false;
	let planned;
	try {
		// Only the reading stops at once. What follows is short, and stopping it could leave half a worktree.
		const target = await cancellation.run(signal, () =>
			resolveTarget(cwd, request, { jobId: id, onFetch: () => onStep?.("fetch") }),
		);
		if (local && target.head !== origin.head) {
			throw new JobError("checkout-moved", `${origin.root} changed its revision during preparation`, { jobId: id });
		}
		const followUp =
			request.kind === "pr" ? await resolveFollowUp(cwd, target, { followUp: wantsFollowUp, since, full }) : undefined;
		if ((wantsFollowUp || since !== undefined) && followUp === undefined) {
			throw new JobError("invalid-options", "The requested changes could not be determined; use a full review", {
				jobId: id,
			});
		}
		const { file, sessionDir } = pathsOf(state, id);
		if (!local) {
			planned = await planWorktree(state, origin, target, id, worktreeRoot);
		}
		const checkout = planned ?? origin;
		const draft = {
			schema: 1,
			id,
			file,
			createdAt: new Date().toISOString(),
			origin,
			request,
			target,
			checkout,
			selection,
			// Kept under the name that the caller used. Readers accept both, because stored jobs have both.
			...(instructions !== undefined && { instructions }),
			...(extra !== undefined && { extra }),
			...(followUp && { followUp }),
			...(full && { full }),
			sessionDir,
		};
		await writeDraft(state, draft);
		await advance(state, id, await lastStatus(state, id), "fetched");

		if (signal?.aborted) {
			throw new TargetError("CANCELLED", "Cancelled.");
		}
		const targetKey = join(state, "keys", targetKeyOf(origin, target, variant, followUp, local));
		const another = secondOpinion || full;
		for (;;) {
			const bound = await readLast(targetKey);
			const existing = bound && (await reuse(state, bound.record.jobId, { retry, another }));
			if (existing) {
				return { job: existing, launch: await startLaunch(existing, extensions), reused: true };
			}
			claimed = await append(targetKey, bound?.seq ?? 0, { jobId: id });
			if (claimed) {
				break;
			}
		}

		if (!local) {
			onStep?.("worktree");
			await createWorktree(draft);
		}
		const job = await finish(state, draft);
		return { job, launch: await startLaunch(job, extensions), reused: false };
	} catch (error) {
		const last = claimed && (await lastStatus(state, id));
		if (last && PREPARING.has(last.record.phase)) {
			await advance(state, id, last, "failed", { code: codeOf(error) });
		}
		throw error;
	} finally {
		// Without the claim this job has no checkout and nobody was told about it: another job is used, or none.
		if (!claimed) {
			await discardJob(state, id);
			if (planned) {
				await releaseWorktree(state, planned);
			}
			await releasePins(origin, id);
		}
	}
}

/** Terminals show these texts: no control or invisible formatting characters, and a limited length. */
function terminalLabel(text) {
	return Array.from(text.replaceAll(/\p{C}/gu, "")).slice(0, 80).join("");
}

/** See jobs.d.mts. */
export function targetLabel({ origin, target }) {
	// A review of the current branch records its source as HEAD.
	const source = target.source === "HEAD" ? origin.branch : target.source;
	const names = {
		pr: () => `PR #${target.number}`,
		issue: () => `Issue #${target.number}`,
		branch: () => `Branch ${source ?? target.head.slice(0, 12)}`,
		commit: () => `Commit ${target.head.slice(0, 12)}`,
		uncommitted: () => "Local changes",
		folder: () => `Folder ${(target.paths ?? []).join(", ")}`,
	};
	return terminalLabel(names[target.kind]());
}

/** See jobs.d.mts. */
export function titleOf(job) {
	return terminalLabel(`${targetLabel(job)} · ${repositoryName(job.origin.commonDir)}`);
}

/** See jobs.d.mts. */
export async function launchFor(job, listExtensions) {
	return startLaunch(job, await extensionArguments(job.selection.excludedExtensions, listExtensions));
}

/** See jobs.d.mts. */
export const findPi = () => findProgram("pi");

/**
 * The session in which the current attempt starts. Pi works in the folder that it names, wherever Pi itself starts.
 * Each attempt has one, however often its launch is asked for. An existing file is left alone: it can hold the review.
 */
async function startSession(job) {
	const { attempt } = await readStatus(job);
	const id = `${job.id}-${attempt}`;
	const timestamp = new Date().toISOString();
	const entries = [
		// Pi's session format, which later versions of Pi convert when they open it.
		{ type: "session", version: 3, id, timestamp, cwd: job.checkout.root },
		{ type: "custom", customType: JOB_ENTRY, data: job.file, id: "00000001", parentId: null, timestamp },
	];
	await publishText(job.sessionDir, `${id}.jsonl`, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
	return join(job.sessionDir, `${id}.jsonl`);
}

async function startLaunch(job, extensions) {
	return launchWith(job, extensions, ["--session-dir", job.sessionDir, "--session", await startSession(job)]);
}

function launchWith(job, extensions, session) {
	const agentDir = agentDirOverride();
	return {
		// An absolute path, because a relative entry of PATH can lead into the code under review. Without one, the name is
		// left for the host to report. A relative entry then starts from the folder below, which has no programs.
		executable: findPi() ?? "pi",
		argv: [
			"--review-job",
			job.file,
			// A terminal host may not pass our environment on, and the job is only valid in this agent directory.
			...(agentDir === undefined ? [] : ["--agent-dir", agentDir]),
			...extensions,
			...session,
		],
		cwd: dirname(job.file),
		title: titleOf(job),
		jobFile: job.file,
	};
}

/** See jobs.d.mts. */
export async function conversationFile(job, sessionId) {
	const name = (await readdir(job.sessionDir)).find((file) => file.endsWith(`${sessionId}.jsonl`));
	if (!name) {
		throw new JobError(
			"conversation-missing",
			`The conversation ${sessionId} of review ${job.id} is gone from ${job.sessionDir}`,
			{ jobId: job.id },
		);
	}
	return join(job.sessionDir, name);
}

/** See jobs.d.mts. */
export async function reopenLaunch(job, sessionFile, listExtensions) {
	const extensions = await extensionArguments(job.selection.excludedExtensions, listExtensions);
	return launchWith(job, extensions, ["--session", sessionFile]);
}

/** See jobs.d.mts. */
export async function processWithConversation(job) {
	const isElsewhere = ({ conversation, state, process: { pid } }) =>
		conversation && state === "alive" && pid !== process.pid;
	return (await openSessions(job.id)).find(isElsewhere)?.process.pid;
}

/** See jobs.d.mts. */
export async function reopenFor(job) {
	const refuse = (code, reason) => {
		throw new JobError(code, `Job ${job.id} ${reason}`, { jobId: job.id });
	};
	const { phase, detail } = await readStatus(job);
	if (RUNNING.has(phase)) {
		refuse("job-active", `is ${phase}. Return to its terminal`);
	}
	if (typeof detail.sessionId !== "string") {
		refuse("conversation-missing", `is ${phase} and has no conversation yet. Use resume to start it`);
	}
	// Two terminals would each save their own continuation. An unknown process is not a reason to lock the user out.
	const pid = await processWithConversation(job);
	if (pid !== undefined) {
		refuse("job-active", `is already open in process ${pid}. Return to its terminal`);
	}
	const file = await conversationFile(job, detail.sessionId);
	const { root, branch, commonDir } = job.checkout;
	const isOwn = hasOwnWorktree(job);
	if (isOwn ? !(await isLinkedWorktree(root, commonDir)) : (await statOf(root)) === undefined) {
		const restore = isOwn
			? `. Restore it, after moving away any files left there, with these arguments: ${JSON.stringify(["git", "-C", commonDir, "worktree", "add", root, branch])}`
			: "";
		refuse("checkout-missing", `needs its checkout ${root}, which is gone or no longer a worktree${restore}`);
	}
	return reopenLaunch(job, file);
}

/** See jobs.d.mts. */
export async function cleanJob(job) {
	const { phase } = await readStatus(job);
	if (phase !== "completed") {
		throw new JobError("invalid-transition", `Job ${job.id} is ${phase}. Only a completed review can be cleaned`, {
			jobId: job.id,
			phase,
		});
	}
	const [open] = await openSessions(job.id);
	if (open) {
		const { pid } = open.process;
		throw new JobError(
			open.state === "alive" ? "job-active" : "job-owner-unknown",
			open.state === "alive"
				? `Job ${job.id} or its worktree is open in Pi, process ${pid}. End the review first`
				: `Job ${job.id} was opened by process ${pid}, which cannot be checked from here`,
			{ jobId: job.id },
		);
	}
	await removeWorktree(job);
}
