import { realpath } from "node:fs/promises";
import { join } from "node:path";
import {
	assertLocalReviewAllowed,
	assertOutside,
	assertPristine,
	createWorktree,
	hasOwnWorktree,
	isUntrustedWorktree,
	planWorktree,
	registerGitDir,
	releasePins,
	repositoryName,
	verifyJob,
	verifyPlacement,
} from "./jobs-checkout.mjs";
import { append, readLast } from "./jobs-journal.mjs";
import { processState } from "./jobs-process.mjs";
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
} from "./jobs-state.mjs";
import { identify, resolveTarget, snapshot } from "./targets.mjs";

export { assertLocalReviewAllowed, isUntrustedWorktree, JobError, loadJob, readStatus, verifyJob, writeStatus };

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
			if (last && PREPARING.has(last.record.phase)) await assertPreparerGone(bound.record.jobId, last.record);
			if (await append(key, bound?.seq ?? 0, { jobId: id })) return id;
		}
	} catch (error) {
		await discardJob(state, id);
		throw error;
	}
}

/** Turn a planned job whose checkout exists into a prepared one. Safe to repeat after a crash. */
async function finish(state, draft) {
	await verifyPlacement(draft);
	const seen = await snapshot(draft.checkout.root);
	await assertPristine(draft);
	if (!hasOwnWorktree(draft) && seen !== draft.target.snapshot) {
		throw new JobError("checkout-changed", `Files in ${draft.checkout.root} changed during preparation`, { jobId: draft.id });
	}
	if (hasOwnWorktree(draft)) await registerGitDir(state, draft);
	const job = await commitJob(state, { ...draft, snapshot: seen });
	const last = await lastStatus(state, job.id);
	// Two recovering processes can both get here; the job is prepared once.
	if (last.record.phase === "fetched") await advance(state, job.id, last, "prepared");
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
		if (process === "alive") refuse("job-active", "its process still runs");
		if (process === "unknown") refuse("job-owner-unknown", "its process cannot be checked from here");
	}
	await verifyJob(job);
	if (!(await advance(state, job.id, last, "prepared"))) refuse("job-active", "another process has just changed it");
}

/** Retry a specific unfinished job without resolving against a different checkout or branch. */
export async function retryJob(job) {
	const state = await requireState(job.id);
	const last = await lastStatus(state, job.id);
	if (!last || !["launched", "accepted", "active", "waiting", "failed", "cancelled", "interrupted"].includes(last.record.phase)) {
		throw new JobError("invalid-transition", "Only an unfinished attempt can be retried", {jobId: job.id});
	}
	await reopen(state,job,last);
}

/** The job to hand out again instead of a new one, or undefined when a new one is due. */
async function reuse(state, id, { retry, secondOpinion }) {
	const last = await lastStatus(state, id);
	if (last === undefined) return undefined;
	const { phase } = last.record;
	if (PREPARING.has(phase)) {
		await assertPreparerGone(id, last.record);
		return recover(state, id, last);
	}
	// It failed or was given up before it had a checkout to continue with.
	if ((await statOf(pathsOf(state, id).file)) === undefined) return undefined;
	const job = await readJob(state, id);
	const wantsAnother = secondOpinion && !retry;
	if (wantsAnother && phase !== "prepared") return undefined;
	if (!RUNNING.has(phase) && (await statOf(job.checkout.root)) === undefined) return undefined;
	if (phase === "prepared") {
		try {
			await verifyJob(job);
		} catch (error) {
			if (wantsAnother && error instanceof JobError) return undefined;
			throw error;
		}
	} else if (retry && phase !== "completed") {
		await reopen(state, job, last);
	}
	return job;
}

function codeOf(error) {
	return typeof error?.code === "string" && /^[\w-]{1,64}$/.test(error.code) ? error.code : "unexpected-error";
}

/** What makes two resolved targets the same review. */
function targetKeyOf(origin, target, { selection, extra, secondOpinion }) {
	const { kind, head, base, mergeBase, paths, repo, number } = target;
	return digest({
		repository: origin.commonDir,
		target: { kind, head, base, mergeBase, paths, repo, number },
		// New discussion is new evidence for an issue, also at an unchanged revision.
		issue: kind === "issue" ? [target.title, target.body] : undefined,
		checkout: isLocalKind(kind) ? [origin.root, target.snapshot] : undefined,
		model: selection.model,
		thinking: selection.thinking,
		extra,
		secondOpinion,
	});
}

/** See jobs.d.mts. */
export async function prepareJob(cwd, request, options) {
	const { selection, extra, worktreeRoot, secondOpinion = false, retry = false } = options;
	if (!isKind(request?.kind)) throw new JobError("invalid-request", "The review request has no known target kind");
	const state = await openState();
	const origin = await identify(cwd);
	await assertOutside(origin, state, "pi-review state directory");
	const local = isLocalKind(request.kind);
	if (local) await assertLocalReviewAllowed(origin.root);
	const { kind, ref, base, paths, repo } = request;
	const requestKey = digest({
		repository: origin.commonDir,
		checkout: origin.root,
		request: { kind, ref, base, paths, repo },
		directory: paths && (await realpath(cwd)),
		model: selection.model,
		thinking: selection.thinking,
		extra,
		secondOpinion,
	});

	const id = await reserve(state, join(state, "keys", requestKey));
	let claimed = false;
	try {
		const target = await resolveTarget(cwd, request, { jobId: id });
		if (local && target.head !== origin.head) {
			throw new JobError("checkout-moved", `${origin.root} changed its revision during preparation`, { jobId: id });
		}
		const { file, sessionDir, launchDir } = pathsOf(state, id);
		const isolated = !local;
		const checkout = local ? origin : await planWorktree(state, origin, target, id, worktreeRoot);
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
			...(extra !== undefined && { extra }),
			isolated,
			sessionDir,
			launchDir: isolated ? launchDir : checkout.root,
		};
		await writeDraft(state, draft);
		await advance(state, id, await lastStatus(state, id), "fetched");

		const targetKey = join(state, "keys", targetKeyOf(origin, target, { selection, extra, secondOpinion }));
		for (;;) {
			const bound = await readLast(targetKey);
			const existing = bound && (await reuse(state, bound.record.jobId, { retry, secondOpinion }));
			if (existing) return { job: existing, launch: await launchFor(existing), reused: true };
			claimed = await append(targetKey, bound?.seq ?? 0, { jobId: id });
			if (claimed) break;
		}

		if (!local) await createWorktree(state, draft);
		const job = await finish(state, draft);
		return { job, launch: await launchFor(job), reused: false };
	} catch (error) {
		const last = claimed && (await lastStatus(state, id));
		if (last && PREPARING.has(last.record.phase)) await advance(state, id, last, "failed", { code: codeOf(error) });
		throw error;
	} finally {
		// Without the claim this job has no checkout and nobody was told about it: another job is used, or none.
		if (!claimed) {
			await discardJob(state, id);
			await releasePins(origin, id);
		}
	}
}

function titleOf({ origin, target }) {
	const names = {
		pr: () => `PR #${target.number}`,
		issue: () => `Issue #${target.number}`,
		branch: () => `Branch ${target.source ?? target.head.slice(0, 12)}`,
		commit: () => `Commit ${target.head.slice(0, 12)}`,
		uncommitted: () => "Local changes",
		folder: () => `Folder ${(target.paths ?? []).join(", ")}`,
	};
	// Terminals show this text: no control or invisible formatting characters.
	const title = `${names[target.kind]()} · ${repositoryName(origin.commonDir)}`.replace(/\p{C}/gu, "");
	return Array.from(title).slice(0, 80).join("");
}

/** See jobs.d.mts. */
export async function launchFor(job) {
	const agentDir = agentDirOverride();
	return {
		executable: "pi",
		argv: [
			"--review-job",
			job.file,
			"--session-dir",
			job.sessionDir,
			...(job.isolated ? ["--no-approve", "--no-context-files", "--no-mcp", "--exclude-tools", "codemode"] : []),
			// A terminal host may not pass our environment on, and the job is only valid in this agent directory.
			...(agentDir === undefined ? [] : ["--agent-dir", agentDir]),
		],
		cwd: job.launchDir,
		title: titleOf(job),
		jobFile: job.file,
	};
}
