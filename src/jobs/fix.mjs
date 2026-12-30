import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { verifyPlacement } from "./checkout.mjs";
import { append, findLast, readLast } from "./journal.mjs";
import { currentProcess, isSameProcess, processState } from "./process.mjs";
import { readResult } from "./result.mjs";
import { isGone, openSessions, poll } from "./sessions.mjs";
import { digest, JobError, readStatus, requireState } from "./state.mjs";
import { resolveSettings } from "../settings.mjs";
import { changesSince, git, identify, snapshot } from "../targets/targets.mjs";

// Private state beside the jobs:
//   fixes/<checkout digest>/   journal of the fixes in one checkout
//
// Every entry holds the whole fix as it then was. The journal belongs to the checkout, not to the job, because two
// reviews of local changes share the user's checkout. An entry for a new request is only appended after a settled one,
// and the append is a compare-and-swap. So there is one change at a time, and either the reviewer's Pi claims a request
// or its sender withdraws it, never both.

const UNSETTLED = new Set(["requested", "active", "waiting"]);
/** A session looks for requests twice a second. Then it waits for Pi to settle and reads the checkout. */
const CLAIM_MS = 30_000;

async function journalOf(job) {
	return join(await requireState(job.id), "fixes", digest(job.checkout.root));
}

const refusal = (job, code, message, fixId) => new JobError(code, message, { jobId: job.id, fixId });

/** What everyone may read of an entry, given what is known about the processes behind it. */
function published({ requester: _requester, owner: _owner, session: _session, ...fix }, ended) {
	return { ...fix, ...ended };
}

/** Whether the process that has to act on an unsettled entry has provably ended. */
const actorOf = ({ phase, requester, owner }) => processState(phase === "requested" ? requester : owner);

const WITHDRAWN = {
	phase: "refused",
	code: "requester-ended",
	message: "The request ended before the reviewer's Pi took it. Nothing was changed.",
};
const BROKEN_OFF = {
	phase: "interrupted",
	code: "process-ended",
	message: "The reviewer's Pi ended during the fix. Check the checkout before you request it again.",
};

/** See fix.d.mts. */
export async function fixResult(job, id) {
	const journal = await journalOf(job);
	const read = () => findLast(journal, (fix) => fix.jobId === job.id && (id === undefined || fix.id === id));
	for (let last = await read(); last;) {
		const { record } = last;
		if (!UNSETTLED.has(record.phase) || (await actorOf(record)) !== "dead") {
			return published(record);
		}
		// Its last entry can have been written between the reading and the end of the process.
		const again = await read();
		if (again.seq === last.seq) {
			return published(record, record.phase === "requested" ? WITHDRAWN : BROKEN_OFF);
		}
		last = again;
	}
	if (id !== undefined) {
		throw refusal(job, "fix-not-found", `Review ${job.id} has no fix ${id}`);
	}
	return null;
}

/** The one Pi that shows the review, when no other Pi has its worktree open and it can follow the `choice` of a request. */
async function reviewSession(job, choice) {
	const open = await openSessions(job.id);
	const refuse = (code, reason) => {
		throw refusal(job, code, `Review ${job.id} ${reason}`);
	};
	const unknown = open.find(({ state }) => state === "unknown");
	if (unknown) {
		refuse("job-owner-unknown", `was opened by process ${unknown.process.pid}, which cannot be checked from here`);
	}
	const session = open.find(({ conversation }) => conversation);
	if (!session) {
		refuse("session-closed", "is not open in Pi. Reopen it, then request the fix again");
	}
	const { pid } = session.process;
	if (session.id === undefined) {
		refuse("session-unreachable", `is open in process ${pid} of an earlier pi-review version. End and reopen it`);
	}
	if (choice && !session.fixChoice) {
		const reason = `is open in process ${pid} of an earlier pi-review version, which would ignore the model or thinking level of the request. End and reopen it`;
		refuse("session-unreachable", reason);
	}
	const other = open.find((one) => one.conversation && one !== session);
	const beside = other ?? open.find((one) => !isSameProcess(one.process, session.process));
	if (beside) {
		refuse("checkout-in-use", `or its worktree is open in two Pi sessions, processes ${pid} and ${beside.process.pid}`);
	}
	return session;
}

/** Refuse a request while an earlier one can still change the checkout. */
async function assertSettled(job, last) {
	if (!last || !UNSETTLED.has(last.record.phase)) {
		return;
	}
	const { id, jobId, phase } = last.record;
	const state = await actorOf(last.record);
	if (state !== "dead") {
		throw refusal(
			job,
			state === "alive" ? "fix-active" : "job-owner-unknown",
			`Fix ${id} of review ${jobId} is ${phase} in ${job.checkout.root}. Wait for its result`,
			id,
		);
	}
}

/** Where the checkout is now. */
async function captureCheckout(root) {
	const { head, branch } = await identify(root);
	return { head, branch, snapshot: await snapshot(root) };
}

/** The last state of the files that a recorded review or fix accounts for. */
async function knownSnapshot(job, journal) {
	const last = await findLast(journal, (fix) => fix.jobId === job.id && fix.phase !== "refused");
	if (last) {
		return (last.record.after ?? last.record.before).snapshot;
	}
	// Reviews of earlier versions did not record what they left behind.
	return (await readStatus(job)).detail.snapshot ?? job.snapshot;
}

/** The model and thinking level that a request names, or undefined when it names neither. */
function parseChoice(job, { model, thinking }) {
	if (model === undefined && thinking === undefined) {
		return undefined;
	}
	// Without saved settings, so that only the request itself can choose.
	const choice = resolveSettings({ version: 1 }, job.target.kind, { model, thinking });
	return { model: choice.model, thinking: choice.thinking };
}

/** See fix.d.mts. */
export async function requestFix(job, scope, { acceptChanges = false, acceptMessages = false, model, thinking } = {}) {
	if (typeof scope !== "string" || !scope.trim()) {
		throw refusal(job, "invalid-options", "A fix needs a scope: say what to change");
	}
	const choice = parseChoice(job, { model, thinking });
	await readResult(job);
	await verifyPlacement(job, { resume: true });
	const journal = await journalOf(job);
	const last = await readLast(journal);
	await assertSettled(job, last);
	const session = await reviewSession(job, choice);
	const { root } = job.checkout;
	const before = await captureCheckout(root);
	if (!acceptChanges && before.snapshot !== (await knownSnapshot(job, journal))) {
		throw refusal(
			job,
			"checkout-changed",
			`Files in ${root} changed since the review or its last fix. Look at the changes first, then accept them with the request`,
		);
	}
	const requestedAt = new Date().toISOString();
	const request = {
		schema: 1,
		id: randomUUID(),
		jobId: job.id,
		scope: scope.trim(),
		phase: "requested",
		requestedAt,
		at: requestedAt,
		acceptMessages,
		...(choice && { choice }),
		model: null,
		thinking: null,
		before,
		after: null,
		files: null,
		commits: null,
		answer: null,
		replyModels: [],
		code: null,
		message: null,
		requester: await currentProcess(),
		session: session.id,
	};
	const seq = last?.seq ?? 0;
	if (!(await append(journal, seq, request))) {
		throw refusal(job, "fix-active", `Another fix was requested in ${root} at the same time. Read its result first`);
	}
	return claimed(job, session, { journal, seq: seq + 1, record: request });
}

/** Wait until the session has taken the request or refused it. Without an answer, withdraw it. */
async function claimed(job, session, request) {
	const { id } = request.record;
	const answered = async () => {
		const { record } = await findLast(request.journal, (fix) => fix.id === id);
		return record.phase === "requested" ? undefined : record;
	};
	const answer = await poll(CLAIM_MS, async () => (await answered()) ?? ((await isGone(session)) ? null : undefined));
	const message = `The Pi that shows review ${job.id}, process ${session.process.pid}, did not take the request. Nothing was changed`;
	if (!answer && (await updateFix(request, { phase: "refused", code: "session-unreachable", message }))) {
		throw refusal(job, "session-unreachable", message, id);
	}
	// When it could not be withdrawn, the session had just answered.
	const record = answer ?? (await answered());
	if (record.phase === "refused") {
		throw refusal(job, record.code, record.message, id);
	}
	return published(record);
}

/** See fix.d.mts. */
export async function waitingFix(job, session) {
	const journal = await journalOf(job);
	const last = await readLast(journal);
	if (last?.record.phase !== "requested" || last.record.session !== session.id) {
		return undefined;
	}
	// Nobody expects the change of a sender that was stopped.
	return (await processState(last.record.requester)) === "alive" ? { journal, ...last } : undefined;
}

/** See fix.d.mts. */
export async function updateFix({ journal, seq, record }, changes) {
	const next = { ...record, ...changes, at: new Date().toISOString() };
	return (await append(journal, seq, next)) ? { journal, seq: seq + 1, record: next } : undefined;
}

/** See fix.d.mts. */
export async function claimFix(fix, selection) {
	return updateFix(fix, { phase: "active", ...selection, owner: await currentProcess() });
}

/** See fix.d.mts. */
export async function readBefore(job, { record: { before } }) {
	const { root } = job.checkout;
	const changes = await changesSince(root, before.head);
	// Read last, so that an edit during the reading is noticed too.
	return (await snapshot(root)) === before.snapshot ? changes : undefined;
}

/** See fix.d.mts. */
export async function gitEvidence(job, { record: { before } }, earlier) {
	const { root } = job.checkout;
	const after = await captureCheckout(root);
	const now = await changesSince(root, before.head);
	const files = [...new Set([...earlier.keys(), ...now.keys()])]
		.filter((file) => earlier.get(file) !== now.get(file))
		.sort((a, b) => (a < b ? -1 : 1));
	const commits =
		after.head === before.head ? "" : await git(root, ["rev-list", "--reverse", after.head, `^${before.head}`]);
	return { after, files, commits: commits.split("\n").filter(Boolean) };
}
