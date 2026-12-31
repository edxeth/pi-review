import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { append, createExclusive, readLast } from "./journal.mjs";
import { currentProcess, isSameProcess, processState } from "./process.mjs";
import { home } from "../home.mjs";

// Private state, below ~/.local/state/pi-review/<agent directory hash>:
//   jobs/<id>/job.json     the immutable job, present once it is prepared
//   jobs/<id>/draft.json   the same without its snapshot, written before the worktree is made
//   jobs/<id>/status/      journal of phases
//   jobs/<id>/sessions/    Pi sessions of this job
//   jobs/<id>/open/        which processes have the job open, see sessions.mjs
//   jobs/<id>/return-<id>.json  what a review hands to the Pi that waits for it, see handover.mjs
//   fixes/<digest>/        journal of the requested fixes in one checkout, see fix.mjs
//   keys/<digest>/         journal that binds a request or a resolved target to its newest job
//   checkouts/<digest>.json  worktrees made for reviews, kept for good. Their project review settings are not used.
//
// Worktrees go to ~/.local/state/pi-review/worktrees/<repository>/ unless the caller names another root.
// ~/.local/state/pi-review/worktree-names/<digest>.json  worktree paths that were handed out, kept for good

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const LOCAL_KINDS = new Set(["uncommitted", "folder"]);
const KINDS = new Set(["issue", "pr", "branch", "commit", ...LOCAL_KINDS]);

/** Phases before a job can be launched. */
export const PREPARING = new Set(["reserved", "fetched"]);
/** Phases in which a Pi process works on the job, or may be about to. */
export const RUNNING = new Set(["launched", "accepted", "active", "waiting"]);

const BEFORE_ACCEPTANCE = {
	prepared: new Set(["launched", "accepted", "cancelled", "failed"]),
	launched: new Set(["accepted", "cancelled", "failed", "interrupted"]),
};
const ACCEPTED = new Set(["accepted", "active", "waiting", "completed", "cancelled", "failed", "interrupted"]);
const MAY_COMPLETE = new Set(["active", "waiting", "completed"]);
const TAKEOVER = new Set(["accepted", "active", "interrupted"]);

/** A failure with a stable `code` and a message that is safe to show. */
export class JobError extends Error {
	/**
	 * @param {string} code
	 * @param {string} message
	 * @param {{jobId?: string, phase?: string, fixId?: string, cause?: unknown}} [context]
	 */
	constructor(code, message, { jobId, phase, fixId, cause } = {}) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = "JobError";
		this.code = code;
		if (jobId !== undefined) {
			this.jobId = jobId;
		}
		if (phase !== undefined) {
			this.phase = phase;
		}
		if (fixId !== undefined) {
			this.fixId = fixId;
		}
	}
}

/** Stable key of any JSON value. */
export function digest(value) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Whether a target of this kind is reviewed in the user's own checkout. */
export function isLocalKind(kind) {
	return LOCAL_KINDS.has(kind);
}

/** Whether `kind` is a known target kind. */
export function isKind(kind) {
	return KINDS.has(kind);
}

/** `lstat`, or undefined when nothing is there. */
export async function statOf(path) {
	try {
		return await lstat(path);
	} catch (error) {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") {
			return undefined;
		}
		throw error;
	}
}

/** The agent directory that PI_CODING_AGENT_DIR names, or undefined for Pi's default. */
export function agentDirOverride() {
	const value = process.env.PI_CODING_AGENT_DIR;
	if (!value) {
		return undefined;
	}
	return resolve(value === "~" || value.startsWith("~/") ? join(home(), value.slice(1)) : value);
}

function isPrivate(stats) {
	return stats.uid === process.getuid() && (stats.mode & 0o022) === 0;
}

// The terminal host need not pass the preparer's XDG environment through.
async function stateRoots() {
	const configured = agentDirOverride() ?? join(home(), ".pi", "agent");
	const agent = await canonical(configured);
	return [join(home(), ".local", "state", "pi-review", digest(agent).slice(0, 20)), join(agent, "pi-review")];
}

async function canonical(path) {
	try {
		return await realpath(path);
	} catch (error) {
		if (error.code !== "ENOENT") {
			throw error;
		}
		return join(await canonical(dirname(path)), basename(path));
	}
}

/** Where new worktrees go by default: a short path that all agent directories share. */
export function defaultWorktreeRoot() {
	return join(home(), ".local", "state", "pi-review", "worktrees");
}

/** Records of every worktree path ever handed out. All agent directories share them, as they share the default root. */
export function worktreeNames() {
	return join(home(), ".local", "state", "pi-review", "worktree-names");
}

/** Check both registries even if a session running an earlier version writes a new record. */
export async function registries() {
	const found = [];
	for (const root of await stateRoots()) {
		if (await statOf(root)) {
			found.push(await realpath(root));
		}
	}
	return found;
}

/** Find a specific job, or the registry in use for new preparations. */
export async function findState(id) {
	const [current, legacy] = await stateRoots();
	if (id) {
		for (const state of await registries()) {
			if (await statOf(pathsOf(state, id).directory)) {
				return state;
			}
		}
		return undefined;
	}
	if (await statOf(current)) {
		return realpath(current);
	}
	// Old jobs embed absolute paths. Do not move a live registry or create a new legacy one.
	for (const key of ["jobs", "checkouts"]) {
		const dir = join(legacy, key);
		if ((await statOf(dir))?.isDirectory() && (await readdir(dir)).length) {
			return realpath(legacy);
		}
	}
	return undefined;
}

/** Canonical state directory; creates what is missing. */
export async function openState() {
	const path = (await findState()) ?? (await stateRoots())[0];
	await mkdir(path, { recursive: true, mode: 0o700 });
	const state = await realpath(path);
	for (const name of ["jobs", "keys", "checkouts"]) {
		const directory = join(state, name);
		await mkdir(directory, { recursive: true, mode: 0o700 });
		const stats = await lstat(directory);
		if (!stats.isDirectory() || !isPrivate(stats)) {
			throw new JobError("unsafe-location", `${directory} must be a directory that only you can write`);
		}
	}
	return state;
}

/** Paths of one job. The ID is checked, so the paths stay inside the state directory. */
export function pathsOf(state, id) {
	if (typeof id !== "string" || !ID.test(id)) {
		throw new JobError("job-invalid", "The job has no valid ID");
	}
	const directory = join(state, "jobs", id);
	return {
		directory,
		file: join(directory, "job.json"),
		draft: join(directory, "draft.json"),
		status: join(directory, "status"),
		sessionDir: join(directory, "sessions"),
		open: join(directory, "open"),
	};
}

export async function requireState(id) {
	const state = await findState(id);
	if (state === undefined) {
		throw new JobError("job-not-found", "There are no prepared review jobs");
	}
	return state;
}

/** Create the directory of a new job and record this process as its preparer. */
export async function createJob(state) {
	const id = randomUUID();
	const paths = pathsOf(state, id);
	for (const directory of [paths.directory, paths.sessionDir]) {
		await mkdir(directory, { mode: 0o700 });
	}
	await append(paths.status, 0, entry("reserved", await currentProcess(), 1, {}));
	return id;
}

/** Remove a job that this process created and that never got a checkout or a session. */
export async function discardJob(state, id) {
	await rm(pathsOf(state, id).directory, { recursive: true, force: true });
}

function entry(phase, writer, attempt, detail, owner) {
	return { phase, at: new Date().toISOString(), attempt, writer, ...(owner && { owner }), detail };
}

/** Newest status entry of a job with its sequence number, or undefined when the job is gone. */
export async function lastStatus(state, id) {
	return readLast(pathsOf(state, id).status);
}

/**
 * Move a job that is being prepared, or that is retried, to `phase`. Outside
 * writers cannot set these phases.
 *
 * @returns {Promise<boolean>} False when the job changed since `last` was read.
 */
export async function advance(state, id, last, phase, detail = {}) {
	const attempt = last.record.attempt + (phase === "prepared" && last.record.phase !== "fetched" ? 1 : 0);
	return append(pathsOf(state, id).status, last.seq, entry(phase, await currentProcess(), attempt, detail));
}

function parseDetail(detail) {
	const plain = detail !== null && typeof detail === "object" && !Array.isArray(detail);
	const flat =
		plain &&
		Object.values(detail).every(
			(value) =>
				value === null ||
				typeof value === "boolean" ||
				Number.isFinite(value) ||
				(typeof value === "string" && value.length <= 1024),
		);
	if (!flat) {
		throw new JobError("invalid-status", "Status detail takes only short strings, numbers, booleans and null");
	}
	return detail;
}

/** Facts stay with the job; `code` and `message` describe only the phase they were written with. */
function mergeDetail({ code, message, ...facts }, detail) {
	return Object.fromEntries(Object.entries({ ...facts, ...detail }).filter(([, value]) => value !== null));
}

/** The process that owns the job after this change, or a thrown reason why the change is refused. */
async function ownerAfter(id, record, phase, writer) {
	const refuse = (code, reason) => {
		throw new JobError(code, `Job ${id} is ${record.phase} and cannot become ${phase}${reason}`, {
			jobId: id,
			phase: record.phase,
		});
	};
	if (record.phase === "completed") {
		refuse("invalid-transition", ": start a second opinion instead");
	}
	if (record.owner === undefined) {
		if (!BEFORE_ACCEPTANCE[record.phase]?.has(phase)) {
			refuse("invalid-transition", "");
		}
		return phase === "accepted" ? writer : undefined;
	}
	if (!ACCEPTED.has(phase)) {
		refuse("invalid-transition", "");
	}
	if (phase === "completed" && !MAY_COMPLETE.has(record.phase)) {
		refuse("invalid-transition", ": no review was active");
	}
	if (isSameProcess(record.owner, writer)) {
		return record.owner;
	}
	if (!TAKEOVER.has(phase)) {
		refuse("job-active", ": it belongs to another Pi process");
	}
	const state = await processState(record.owner);
	if (state === "alive") {
		refuse("job-active", ": its Pi process still runs");
	}
	if (state === "unknown") {
		refuse("job-owner-unknown", ": it is not known whether its Pi process still runs");
	}
	return phase === "interrupted" ? record.owner : writer;
}

/** See jobs.d.mts. */
export async function writeStatus(job, phase, detail = {}) {
	const { status } = pathsOf(await requireState(job.id), job.id);
	parseDetail(detail);
	const writer = await currentProcess();
	for (;;) {
		const last = await readLast(status);
		if (last === undefined) {
			throw new JobError("job-not-found", `There is no job ${job.id}`, { jobId: job.id });
		}
		const owner = await ownerAfter(job.id, last.record, phase, writer);
		const merged = mergeDetail(last.record.detail, detail);
		if (await append(status, last.seq, entry(phase, writer, last.record.attempt, merged, owner))) {
			return;
		}
	}
}

/** See jobs.d.mts. */
export async function readStatus(job) {
	const last = await lastStatus(await requireState(job.id), job.id);
	if (last === undefined) {
		throw new JobError("job-not-found", `There is no job ${job.id}`, { jobId: job.id });
	}
	const { phase, at, attempt, detail, owner, writer } = last.record;
	if (RUNNING.has(phase) && (await processState(owner ?? writer)) === "dead") {
		return {
			phase: "interrupted",
			at,
			attempt,
			detail: {
				...detail,
				code: "PROCESS_ENDED",
				message: "The review process stopped. Retry to start a new attempt.",
			},
		};
	}
	return { phase, at, attempt, detail };
}

const isText = (value) => typeof value === "string";
const isOptionalText = (value) => value === undefined || isText(value);

function isIdentity(value) {
	return (
		isText(value?.root) &&
		isAbsolute(value.root) &&
		isText(value.commonDir) &&
		isAbsolute(value.commonDir) &&
		OID.test(value.head) &&
		(value.branch === null || isText(value.branch))
	);
}

/** The profile is a copy of the settings at preparation. Jobs of earlier versions have none. */
function isOptionalProfile(value) {
	return (
		value === undefined ||
		(isText(value?.id) && isText(value.name) && isOptionalText(value.description) && isOptionalText(value.instructions))
	);
}

/** A follow-up names the completed job whose report it checks; a plain range has neither. */
function isFollowUp(value) {
	if (!OID.test(value?.from)) {
		return false;
	}
	if (value.mode === "follow-up") {
		return isText(value.previousId) && ID.test(value.previousId) && isText(value.report) && value.report.trim() !== "";
	}
	return value.mode === "since" && value.report === undefined && value.previousId === undefined;
}

/** Names only: a launch must not take a path from a stored job. */
function isOptionalNames(value) {
	return value === undefined || (Array.isArray(value) && value.length > 0 && value.every((name) => isText(name)));
}

const isOptionalFlag = (value) => value === undefined || typeof value === "boolean";

/** Check a stored job against its own location. `paths` come from the ID, never from the file. */
function parseJob(value, id, paths) {
	const invalid = (what) => new JobError("job-invalid", `Job ${id} has an invalid ${what}`, { jobId: id });
	if (value?.schema !== 1) {
		throw new JobError("job-version", `Job ${id} was written by an incompatible version of pi-review`, { jobId: id });
	}
	if (value.id !== id) {
		throw invalid("ID");
	}
	for (const name of ["file", "sessionDir"]) {
		if (value[name] !== paths[name]) {
			throw invalid(name);
		}
	}
	if (!isIdentity(value.origin)) {
		throw invalid("origin");
	}
	if (!isIdentity(value.checkout) || value.checkout.commonDir !== value.origin.commonDir) {
		throw invalid("checkout");
	}
	if (!KINDS.has(value.request?.kind) || value.target?.kind !== value.request.kind) {
		throw invalid("target kind");
	}
	if (value.target.head !== value.checkout.head) {
		throw invalid("target revision");
	}
	const { selection } = value;
	if (
		!isText(selection?.modelSource) ||
		!isText(selection.thinkingSource) ||
		typeof selection.strictThinking !== "boolean" ||
		!isOptionalText(selection.model) ||
		!isOptionalText(selection.thinking) ||
		!isOptionalProfile(selection.profile)
	) {
		throw invalid("model selection");
	}
	if (!isOptionalNames(selection.excludedExtensions)) {
		throw invalid("list of excluded extensions");
	}
	const { instructions, extra, followUp, full } = value;
	if (!isOptionalText(instructions) || !isOptionalText(extra) || (instructions !== undefined && extra !== undefined)) {
		throw invalid("reviewer guidance");
	}
	const { kind } = value.target;
	if (followUp !== undefined && (kind !== "pr" || full || !isFollowUp(followUp))) {
		throw invalid("follow-up");
	}
	if (!isOptionalFlag(full) || (full && kind !== "pr")) {
		throw invalid("full review mode");
	}
	return value;
}

async function readPrivateJson(path, id) {
	const stats = await statOf(path);
	if (stats === undefined) {
		throw new JobError("job-not-found", `There is no prepared job ${id}`, { jobId: id });
	}
	if (!stats.isFile() || !isPrivate(stats)) {
		throw new JobError("job-invalid", `${path} must be a regular file that only you can write`, { jobId: id });
	}
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch (error) {
		if (!(error instanceof SyntaxError)) {
			throw error;
		}
		throw new JobError("job-invalid", `${path} is not valid JSON`, { jobId: id, cause: error });
	}
}

/** Read the job with this ID. */
export async function readJob(state, id) {
	const paths = pathsOf(state, id);
	const job = parseJob(await readPrivateJson(paths.file, id), id, paths);
	if (!isText(job.snapshot)) {
		throw new JobError("job-invalid", `Job ${id} has no snapshot`, { jobId: id });
	}
	return job;
}

/** Read what an interrupted preparation had planned. */
export async function readDraft(state, id) {
	const paths = pathsOf(state, id);
	return parseJob(await readPrivateJson(paths.draft, id), id, paths);
}

/** Store the plan of a job before its checkout is made. */
export async function writeDraft(state, draft) {
	const { directory } = pathsOf(state, draft.id);
	await createExclusive(directory, "draft.json", draft);
}

/** Store the finished job. The first of several recovering processes wins; all read the same job back. */
export async function commitJob(state, job) {
	await createExclusive(pathsOf(state, job.id).directory, "job.json", job);
	return readJob(state, job.id);
}

/** See jobs.d.mts. */
export async function loadJob(file) {
	if (!isText(file) || !isAbsolute(file)) {
		throw new JobError("job-invalid", "A job file needs an absolute path");
	}
	const id = basename(dirname(file));
	const state = await requireState(id);
	const { file: expected } = pathsOf(state, id);
	// The directory may be reached through a symlink (for example a linked ~/.pi), the file itself may not be one.
	const directory = (await statOf(file)) && (await realpath(dirname(file)));
	if (directory === undefined) {
		throw new JobError("job-not-found", `There is no prepared job ${id}`, { jobId: id });
	}
	if (join(directory, basename(file)) !== expected) {
		throw new JobError("job-invalid", "The job file is outside pi-review's private state directory");
	}
	return readJob(state, id);
}
