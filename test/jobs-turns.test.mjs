import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWorktree, removeWorktree } from "../src/jobs/checkout.mjs";
import { prepareJob } from "../src/jobs/jobs.mjs";
import { inTurn, lock } from "../src/targets/turn.mjs";
import { holdableGit, settled, until } from "./support/held-git.mjs";
import { git, makeRepository, options, runWorker, setup } from "./support/jobs.mjs";

const ADD = "git worktree add";
const commitRequest = (ref) => ({ kind: "commit", ref });

/** Two commits to review, a linked checkout, and a Git program that can be held. */
async function setupHeldGit(t) {
	const { base, repo } = await setup(t);
	const commits = ["first", "second"].map((message) => {
		git(repo, "commit", "-q", "--allow-empty", "-m", message);
		return git(repo, "rev-parse", "HEAD");
	});
	const linked = join(base, "linked");
	git(repo, "worktree", "add", "-q", "--detach", linked);
	return { base, repo, linked, commits, ...(await holdableGit(t, join(base, "bin"))) };
}

/** Prepare a commit, and return the revision that it got or the reason why it failed. */
const outcomeOf = (cwd, ref, signal) =>
	prepareJob(cwd, commitRequest(ref), { ...options, signal }).then(
		({ job }) => git(job.checkout.root, "rev-parse", "HEAD"),
		(error) => `${error.code}: ${error.cause?.message ?? error.message}`,
	);

test("git worktree add waits for another one in the same repository, not for one in another repository", async (t) => {
	const { base, repo, commits, started, hold, untilWaiting } = await setupHeldGit(t);
	const [first, second] = commits;
	const release = await hold(first, { partial: true });
	const holder = outcomeOf(repo, first);
	await until(async () => (await started()).includes(first), "the first git worktree add");

	const abort = new AbortController();
	const waiter = outcomeOf(repo, second, abort.signal);
	await untilWaiting(ADD, second, waiter);
	// Contract of `signal`: a preparation that has claimed its job finishes.
	abort.abort();
	const other = join(base, "other");
	await makeRepository(other);
	const elsewhere = await settled(outcomeOf(other, "feature"), "the preparation in another repository");
	assert.equal(elsewhere, git(other, "rev-parse", "feature"));

	await release();
	assert.deepEqual(await Promise.all([holder, waiter]), commits);
});

test("a finished worktree is removed only after another one is complete, and checked after that wait", async (t) => {
	const { repo, commits, started, hold, untilWaiting } = await setupHeldGit(t);
	const [first, second] = commits;
	const { job } = await prepareJob(repo, commitRequest(second), options);
	const { job: changed } = await prepareJob(repo, { kind: "branch", ref: "feature", base: "main" }, options);
	const release = await hold(first, { partial: true });
	const holder = outcomeOf(repo, first);
	await until(async () => (await started()).includes(first), "the git worktree add");
	const outcomes = [job, changed].map((each) =>
		removeWorktree(each).then(
			() => "removed",
			(error) => error.code,
		),
	);
	await untilWaiting("git worktree remove", "remove", Promise.race(outcomes));
	await writeFile(join(changed.checkout.root, "late.txt"), "written during the wait");
	await release();
	assert.deepEqual(await Promise.all([holder, ...outcomes]), [first, "removed", "checkout-changed"]);
});

test("a killed process does not hold back the next one, also from another checkout and home directory", async (t) => {
	const { base, repo, linked, commits, started, hold, untilWaiting } = await setupHeldGit(t);
	const [first, second] = commits;
	await hold(first);
	let worker;
	const killed = runWorker(
		{ prepare: [repo, commitRequest(first), options] },
		{
			home: join(base, "another home"),
			onSpawn: (child) => {
				worker = child;
			},
		},
	);
	await until(async () => (await started()).includes(first), "the first git worktree add");
	const waiter = outcomeOf(linked, second);
	await untilWaiting(ADD, second, waiter);

	worker.kill("SIGKILL");
	assert.deepEqual(await killed, { killed: "SIGKILL" });
	assert.equal(await settled(waiter, "the second preparation"), second);
});

/** Hold the first `git worktree add`, change the repository while the second one waits, and return what became of that. */
async function changeDuringWait({ repo, started, hold, untilWaiting }, [first, second], change) {
	const release = await hold(first);
	const holder = outcomeOf(repo, first);
	await until(async () => (await started()).includes(first), "the first git worktree add");
	const waiter = outcomeOf(repo, second);
	await untilWaiting(ADD, second, waiter);
	change();
	await release();
	assert.equal(await holder, first);
	return waiter;
}

test("a hook that is configured during the wait does not run", async (t) => {
	const held = await setupHeldGit(t);
	const { base, repo, commits } = held;
	// Git passes the new commit to the hook. The first one has started already, so its Git may run it.
	const log = join(base, "hook ran");
	await writeFile(log, "");
	const outcome = await changeDuringWait(held, commits, () => {
		git(repo, "config", "hook.late.event", "post-checkout");
		git(repo, "config", "hook.late.command", `echo >> '${log}'`);
	});
	assert.equal(outcome, commits[1]);
	assert.ok(!(await readFile(log, "utf8")).includes(commits[1]));
});

test("a checkout filter that is configured during the wait is refused", async (t) => {
	const held = await setupHeldGit(t);
	const { repo, commits } = held;
	await writeFile(join(repo, ".gitattributes"), "*.txt filter=late\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "attributes");
	const filtered = git(repo, "rev-parse", "HEAD");
	const outcome = await changeDuringWait(held, [commits[0], filtered], () =>
		git(repo, "config", "filter.late.smudge", "cat"),
	);
	assert.match(outcome, /^UNSAFE_CHECKOUT: /);
	assert.ok(!(await held.started()).includes(filtered));
});

test("a file that somebody else put in the Git directory stays as it is", async (t) => {
	const { repo, feature } = await setup(t);
	const foreign = join(repo, ".git", ".pi-review-turn");
	await writeFile(foreign, "not from pi-review\n");
	await prepareJob(repo, feature, options);
	assert.equal(await readFile(foreign, "utf8"), "not from pi-review\n");
});

test("a process that git worktree add leaves behind does not hold back the next one", async (t) => {
	const { repo, commits, started, leaveDescendant } = await setupHeldGit(t);
	const [first, second] = commits;
	const endDescendant = await leaveDescendant(first);
	const parent = outcomeOf(repo, first);
	await until(async () => (await started()).includes(first), "the first git worktree add");
	assert.equal(await settled(outcomeOf(repo, second), "the second preparation"), second);
	await endDescendant();
	assert.equal(await parent, first);
});

test("a failed git worktree add reports Git's failure and lets the next one start", async (t) => {
	const { repo, commits } = await setupHeldGit(t);
	const [first, second] = commits;
	// Git cannot create a branch that another process has locked.
	await writeFile(join(repo, ".git", "refs", "heads", `review-commit-${first.slice(0, 12)}.lock`), "");
	await assert.rejects(prepareJob(repo, commitRequest(first), options), (error) => {
		assert.deepEqual([error.code, error.cause?.code], ["worktree-failed", "GIT_FAILED"]);
		return true;
	});
	assert.equal(await settled(outcomeOf(repo, second), "the second preparation"), second);
});

/** A clock that only the test moves, and work that must not start. */
function endedWait(commonDir) {
	let time = 0;
	const rejection = (attempt) =>
		assert.rejects(
			inTurn(commonDir, "git fetch", () => assert.fail("the command was started"), { now: () => time, attempt }),
			(error) => {
				assert.equal(error.code, "REPOSITORY_BUSY", error.stack);
				assert.ok(error.message.includes("git fetch") && error.message.includes(commonDir), error.message);
				return true;
			},
		);
	return {
		rejection,
		endWait: () => {
			time += 24 * 60 * 60_000;
		},
	};
}

test("a turn that is taken only after the wait has ended is given back, and the command is not started", async (t) => {
	const { repo } = await setup(t);
	const commonDir = join(repo, ".git");
	const { rejection, endWait } = endedWait(commonDir);
	await rejection(async (...args) => {
		const turn = await lock(...args);
		assert.ok(turn, "the turn was free");
		endWait();
		return turn;
	});
	assert.equal(
		await settled(
			inTurn(commonDir, ADD, async () => "next"),
			"the next command",
		),
		"next",
	);
});

test("no attempt to take the turn begins after the wait has ended", async (t) => {
	const { repo } = await setup(t);
	const { rejection, endWait } = endedWait(join(repo, ".git"));
	// The wait ends while the command sleeps between two attempts.
	subscribe("pi-review:turn-taken", endWait);
	t.after(() => unsubscribe("pi-review:turn-taken", endWait));
	let attempts = 0;
	await rejection(async () => {
		attempts += 1;
	});
	assert.equal(attempts, 1);
});

/** A turn whose lock cannot be released. */
const stuckTurn = async () => ({ close: () => Promise.reject(new Error("EIO: i/o error, close")) });

test("a turn that cannot be given back is reported, also when Git has ended before the work", async () => {
	const work = async (endTurn) => {
		endTurn();
		// Long enough for a rejection that nobody handles to be noticed.
		await delay(10);
		return "done";
	};
	await assert.rejects(inTurn("/repo/.git", ADD, work, { attempt: stuckTurn }), (error) => {
		assert.equal(error.code, "TURN_NOT_RELEASED", error.stack);
		assert.ok(error.message.includes("/repo/.git") && error.message.includes("EIO"), error.message);
		return true;
	});
});

test("a turn that cannot be given back does not hide an earlier failure", async () => {
	const earlier = Object.assign(new Error("Git could not fetch"), { code: "FETCH_FAILED" });
	const work = () => Promise.reject(earlier);
	await assert.rejects(inTurn("/repo/.git", "git fetch", work, { attempt: stuckTurn }), (error) => {
		assert.equal(error.code, "TURN_NOT_RELEASED", error.stack);
		assert.equal(error.cause, earlier);
		assert.ok(error.message.includes("EIO") && error.message.includes(earlier.message), error.message);
		return true;
	});
});

test("a turn that is taken too late and cannot be given back is reported", async () => {
	let time = 0;
	const attempt = () => {
		time += 24 * 60 * 60_000;
		return stuckTurn();
	};
	const work = () => assert.fail("the command was started");
	await assert.rejects(inTurn("/repo/.git", "git fetch", work, { now: () => time, attempt }), (error) => {
		assert.deepEqual([error.code, error.cause?.code], ["TURN_NOT_RELEASED", "REPOSITORY_BUSY"]);
		return true;
	});
});

test("a turn that cannot be taken is not reported as a failure of Git", async (t) => {
	const { base, repo } = await setup(t);
	const origin = { root: repo, commonDir: join(base, "missing") };
	const checkout = { root: join(base, "worktree"), head: git(repo, "rev-parse", "HEAD"), branch: "review" };
	await assert.rejects(createWorktree({ id: "job", origin, checkout }), { code: "TURN_FAILED" });
});
