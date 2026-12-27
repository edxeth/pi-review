import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { JobError, loadJob, pathsOf, readStatus, registries, requireState, statOf } from "./jobs-state.mjs";
import { hasCommit, identify, mergeBase, resolveRevision } from "./target-git.mjs";
import { formatRepository, parseReference, resolveRepository } from "./target-github.mjs";

const OID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const REMEDY = "Start a full review instead (--full).";

const unavailable = (reason) => new JobError("follow-up-unavailable", `${reason} ${REMEDY}`);
const unreliable = (reason) => new JobError("follow-up-unreliable", `${reason} ${REMEDY}`);
const invalidSince = (reason, cause) => new JobError("invalid-since", `${reason} ${REMEDY}`, { cause });

/** A stored job, or undefined when it is unfinished, unreadable, unsafe or from another version. */
async function recorded(id) {
	try {
		return await loadJob(pathsOf(await requireState(id), id).file);
	} catch (error) {
		if (error instanceof JobError) {
			return undefined;
		}
		throw error;
	}
}

/** The local repository counts too: only there are the reviewed commits pinned. */
const isReviewOf = (job, { commonDir, repo, number }) =>
	job.target.kind === "pr" &&
	job.origin.commonDir === commonDir &&
	job.target.repo === repo &&
	job.target.number === number;

/** A --since review covers part of a pull request, so its report cannot stand for the whole. */
const coversPullRequest = (job) => job.followUp?.mode !== "since";

/** Completed reviews of a pull request. The newest pinned revision is first, also when an older review ended later. */
async function completedReviews(pr) {
	const found = [];
	// Both registries can be the same directory, through a symlink.
	for (const state of new Set(await registries())) {
		const jobs = join(state, "jobs");
		if (!(await statOf(jobs))?.isDirectory()) {
			continue;
		}
		for (const id of await readdir(jobs)) {
			const job = await recorded(id);
			if (!job || !isReviewOf(job, pr)) {
				continue;
			}
			const status = await readStatus(job);
			if (status.phase === "completed") {
				found.push({ job, status });
			}
		}
	}
	return found.sort((a, b) => (a.job.createdAt < b.job.createdAt ? 1 : -1));
}

/** Content of a private regular file, or undefined when there is no such file. Never follows a symlink. */
async function readPrivate(path) {
	let handle;
	try {
		// Without O_NONBLOCK, opening a pipe would wait for a writer.
		handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if (error.code === "ENOENT" || error.code === "ELOOP") {
			return undefined;
		}
		throw error;
	}
	try {
		const stats = await handle.stat();
		if (!stats.isFile() || stats.uid !== process.getuid() || (stats.mode & 0o022) !== 0) {
			return undefined;
		}
		return await handle.readFile("utf8");
	} finally {
		await handle.close();
	}
}

/** The final answer of a completed review, once its file is shown to belong to this job, attempt and revision. */
async function readReport(job, attempt) {
	const refuse = () => unavailable(`The report of the earlier review ${job.id} is missing or does not match it.`);
	const text = await readPrivate(join(dirname(job.file), `result-${attempt}.json`));
	if (text === undefined) {
		throw refuse();
	}
	let result;
	try {
		result = JSON.parse(text);
	} catch (error) {
		if (!(error instanceof SyntaxError)) {
			throw error;
		}
		throw refuse();
	}
	const matches =
		result?.schema === 1 &&
		result.id === job.id &&
		result.attempt === attempt &&
		result.head === job.target.head &&
		result.base === job.target.base;
	if (!matches || typeof result.answer !== "string" || !result.answer.trim()) {
		throw refuse();
	}
	return result.answer;
}

/** Whether local history proves that `descendant` is or contains `ancestor`. */
async function contains(cwd, descendant, ancestor) {
	try {
		return (await mergeBase(cwd, descendant, ancestor)) === ancestor;
	} catch (error) {
		// A real ancestor is always the only merge base.
		if (error.code === "NO_MERGE_BASE" || error.code === "AMBIGUOUS_MERGE_BASE") {
			return false;
		}
		throw error;
	}
}

/**
 * Why `from`..head is not exactly the later part of the pull request, or undefined when it is.
 * `from` must contain the merge base: otherwise the difference would also show changes of the base branch.
 */
async function deltaProblem({ commonDir, head, mergeBase: start }, from) {
	const missing = "This clone lacks commits that are needed to compare the revisions.";
	if (start === undefined) {
		return missing;
	}
	for (const oid of [start, from, head]) {
		if (!(await hasCommit(commonDir, oid))) {
			return missing;
		}
	}
	try {
		if (!(await contains(commonDir, head, from))) {
			return `The current head does not contain ${from}, for example after a rebase or force push.`;
		}
		if (!(await contains(commonDir, from, start))) {
			return `${from} does not contain the current merge base, for example because the base branch was merged into the pull request.`;
		}
	} catch (error) {
		if (error.code === "MISSING_HISTORY") {
			return missing;
		}
		throw error;
	}
	return undefined;
}

/** Build the follow-up of one stored review from its own files, or refuse. */
async function followReview(target, previousId) {
	const job = await recorded(previousId);
	const usable = job && isReviewOf(job, target) && coversPullRequest(job);
	const status = usable ? await readStatus(job) : undefined;
	if (status?.phase !== "completed") {
		throw unavailable("The earlier review is not a completed review of this whole pull request.");
	}
	const report = await readReport(job, status.attempt);
	const from = job.target.head;
	const problem = await deltaProblem(target, from);
	if (problem) {
		throw unreliable(problem);
	}
	if (job.target.baseRef !== target.baseRef || job.target.mergeBase !== target.mergeBase) {
		throw unreliable("The base of this pull request changed after the earlier review.");
	}
	return { mode: "follow-up", from, previousId: job.id, report };
}

async function followLatest(target) {
	const latest = (await completedReviews(target)).find(({ job }) => coversPullRequest(job))?.job;
	if (!latest) {
		throw unavailable(`This checkout has no completed review of ${target.repo}#${target.number} to follow up.`);
	}
	// Following a follow-up at an unchanged target would give a new job each time. The same baseline gives the same job.
	const { followUp, target: reviewed } = latest;
	const repeated = followUp && reviewed.head === target.head && reviewed.base === target.base;
	return followReview(target, repeated ? followUp.previousId : latest.id);
}

async function assertSince(target, from) {
	if (from === target.head) {
		throw invalidSince(`${from} is the current head, so nothing changed since.`);
	}
	const problem = await deltaProblem(target, from);
	if (problem) {
		throw invalidSince(problem);
	}
}

async function followCommit(target, since) {
	if (typeof since !== "string" || !/^[0-9a-f]{7,64}$/i.test(since)) {
		throw invalidSince("--since takes one commit SHA with at least 7 characters.");
	}
	const refuse = (cause) => invalidSince(`${since} does not name exactly one commit in this clone.`, cause);
	const { oid } = await resolveRevision(target.commonDir, since).catch((error) => {
		throw error.code === "REF_NOT_FOUND" || error.code === "AMBIGUOUS_REF" ? refuse(error) : error;
	});
	// A branch or tag can have a name that looks like a SHA.
	if (!oid.startsWith(since.toLowerCase())) {
		throw refuse();
	}
	await assertSince(target, oid);
	return { mode: "since", from: oid };
}

/** See follow-up.d.mts. */
export async function resolveFollowUp(cwd, target, { followUp = false, since, full = false } = {}) {
	if ([followUp, since !== undefined, full].filter(Boolean).length > 1) {
		throw new JobError("invalid-options", "Choose only one of --follow-up, --since and --full");
	}
	if (!followUp && since === undefined) {
		return undefined;
	}
	if (target.kind !== "pr") {
		throw new JobError("invalid-request", "Only a pull request can have a follow-up review");
	}
	if ((await identify(cwd)).commonDir !== target.commonDir) {
		throw new JobError("invalid-request", `The pull request was not resolved in the repository of ${cwd}`);
	}
	return since === undefined ? followLatest(target) : followCommit(target, since);
}

/** See follow-up.d.mts. */
export async function verifyFollowUp({ id, target, followUp }) {
	if (followUp === undefined) {
		return;
	}
	const invalid = () => new JobError("job-invalid", `Job ${id} has an invalid follow-up`, { jobId: id });
	if (target.kind !== "pr") {
		throw invalid();
	}
	if (followUp?.mode === "since") {
		const { from, previousId, report } = followUp;
		if (!OID.test(from) || previousId !== undefined || report !== undefined) {
			throw invalid();
		}
		return assertSince(target, from);
	}
	if (followUp?.mode !== "follow-up") {
		throw invalid();
	}
	const trusted = await followReview(target, followUp.previousId);
	if (trusted.from !== followUp.from || trusted.report !== followUp.report) {
		throw unreliable(`Job ${id} does not match the earlier review that it follows.`);
	}
}

/** See follow-up.d.mts. */
export async function listCheckpoints(cwd, request) {
	if (request?.kind !== "pr") {
		throw new JobError("invalid-request", "Only a pull request has review checkpoints");
	}
	const { number, repo: url } = parseReference("pr", request.ref);
	const { root, commonDir } = await identify(cwd);
	const { repo } = await resolveRepository(root, { explicit: request.repo, url });
	const reviews = await completedReviews({ commonDir, repo: formatRepository(repo), number });
	return reviews.map(({ job, status }) => {
		const model = status.detail.replyModel ?? job.selection.model;
		return {
			id: job.id,
			head: job.target.head,
			base: job.target.base,
			at: job.createdAt,
			mode: job.followUp?.mode ?? "full",
			...(model && { model }),
		};
	});
}
