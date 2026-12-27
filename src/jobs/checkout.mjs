import { mkdir, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createExclusive } from "./journal.mjs";
import {
	defaultWorktreeRoot,
	digest,
	findState,
	registries,
	isLocalKind,
	JobError,
	statOf,
	worktreeNames,
} from "./state.mjs";
import { assertSafeCheckout, git, identify, inspect, inTurn, snapshot } from "../targets/targets.mjs";

/** Canonical path, also for a path whose last parts do not exist yet. */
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

function isInside(parent, path) {
	const way = relative(parent, path);
	return way === "" || (way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way));
}

/** Refuse a directory whose files would show up as changes in the user's checkout. */
export async function assertOutside(origin, directory, what) {
	if (!isInside(origin.root, directory)) {
		return;
	}
	try {
		await git(origin.root, ["check-ignore", "-q", "--", `${directory}/`]);
	} catch (error) {
		throw new JobError(
			"unsafe-location",
			`The ${what} ${directory} is inside the repository ${origin.root}; choose one outside it or ignore it in Git`,
			{ cause: error },
		);
	}
}

function slug(text, length) {
	return (
		text
			.toLowerCase()
			.replaceAll(/[^a-z0-9]+/g, "-")
			.slice(0, length)
			.replaceAll(/^-|-$/g, "") || "x"
	);
}

/** Short name of the repository, for people only: identity is always the common Git directory. */
export function repositoryName(commonDir) {
	const name = basename(commonDir);
	return name === ".git" ? basename(dirname(commonDir)) : name.replace(/\.git$/, "");
}

/** Whether neither a file nor a branch has this name yet. */
async function isUnused(origin, root, branch) {
	if ((await statOf(root)) !== undefined) {
		return false;
	}
	// Also matches branches below this name, which Git cannot keep beside it.
	return !(await git(origin.root, ["for-each-ref", "--count=1", "--format=%(refname)", `refs/heads/${branch}`]));
}

/**
 * Reserve a readable place for a new worktree: <root>/<repository>/pr-31, or pr-31-2 when that name was used before.
 * A path is never handed out twice, also not to another agent directory, so an old job cannot mean a newer worktree.
 *
 * @returns {Promise<import("../targets/targets.mjs").Identity>} The checkout as it has to be once it exists.
 */
export async function planWorktree(state, origin, target, id, worktreeRoot) {
	if (worktreeRoot !== undefined && !isAbsolute(worktreeRoot)) {
		throw new JobError("invalid-options", "The worktree root must be an absolute path");
	}
	const repository = slug(repositoryName(origin.commonDir), 40);
	const directory = await canonical(join(worktreeRoot ?? defaultWorktreeRoot(), repository));
	await assertOutside(origin, directory, "worktree directory");
	await assertSafeCheckout(origin.root, target.head);
	for (const path of [directory, worktreeNames()]) {
		await mkdir(path, { recursive: true, mode: 0o700 });
	}

	const what = target.number ?? (target.kind === "commit" ? target.head.slice(0, 12) : (target.source ?? ""));
	const base = slug(`${target.kind}-${what}`, 40);
	for (let count = 1; ; count += 1) {
		const name = count === 1 ? base : `${base}-${count}`;
		const root = join(directory, name);
		const branch = `review-${name}`;
		if (!(await isUnused(origin, root, branch))) {
			continue;
		}
		if (!(await createExclusive(worktreeNames(), `${digest(root)}.json`, { jobId: id, path: root }))) {
			continue;
		}
		await register(state, id, root);
		return { root, commonDir: origin.commonDir, head: target.head, branch };
	}
}

/** Give back the place of a job that is not going to exist. */
export async function releaseWorktree(state, { root }) {
	await rm(registration(state, root), { force: true });
	await rm(join(worktreeNames(), `${digest(root)}.json`), { force: true });
}

/** Whether the job has a worktree of its own, not the checkout that the user started from. */
export function hasOwnWorktree(job) {
	return !isLocalKind(job.target.kind);
}

const registration = (state, path) => join(state, "checkouts", `${digest(path)}.json`);

/** @returns {Promise<boolean>} False when the path is registered already. */
async function register(state, jobId, path) {
	const file = registration(state, path);
	return createExclusive(dirname(file), basename(file), { jobId, path });
}

/** Drop the refs that `resolveTarget` pinned for a job that is not going to exist. */
export async function releasePins(origin, jobId) {
	const refs = await git(origin.root, [
		"for-each-ref",
		"--format=%(refname) %(objectname)",
		`refs/pi-review/${jobId}/`,
	]);
	for (const line of refs.split("\n").filter(Boolean)) {
		const [ref, oid] = line.split(" ");
		try {
			await git(origin.root, ["update-ref", "-d", ref, oid]);
		} catch (error) {
			// A leftover private ref does no harm, and another Git process may hold the lock for it now.
			if (error.code !== "GIT_FAILED") {
				throw error;
			}
		}
	}
}

/** Git's private directory of a linked worktree. It keeps its name when the worktree is moved or copied. */
async function linkedGitDir(directory) {
	const file = join(directory, ".git");
	if (!(await statOf(file))?.isFile()) {
		return undefined;
	}
	const [, target] = (await readFile(file, "utf8")).match(/^gitdir: (.+)/) ?? [];
	return target && canonical(resolve(directory, target));
}

/** Create the planned worktree. */
export async function createWorktree(job) {
	const { root, head, branch } = job.checkout;
	const { origin } = job;
	await inTurn(origin.commonDir, "git worktree add", async (onExit) => {
		// Checked for the plan too, but filters can have been configured during the wait.
		await assertSafeCheckout(origin.root, head);
		const args = ["worktree", "add", "--quiet", "--no-track", "-b", branch, "--", root, head];
		try {
			// Quiet: when this process is killed, Git can still finish. Its message would fail on the closed pipe, and Git
			// would then remove the worktree again, perhaps after another process has found it complete.
			// Accepted limit: that Git no longer has the turn, so a command that starts while it registers the worktree can fail.
			await git(origin.root, args, { onExit });
		} catch (error) {
			throw new JobError("worktree-failed", `Git could not create the worktree ${root}`, {
				jobId: job.id,
				cause: error,
			});
		}
	});
}

/** Recognize a finished worktree also when the user moves it. */
export async function registerGitDir(state, job) {
	await register(state, job.id, await linkedGitDir(job.checkout.root));
}

/** See jobs.d.mts. */
export async function isUntrustedWorktree(cwd) {
	const states = await registries();
	if (!states.length) {
		return false;
	}
	const isRegistered = async (path) => {
		if (!path) {
			return false;
		}
		for (const state of states) {
			if (await statOf(registration(state, path))) {
				return true;
			}
		}
		return false;
	};
	for (let directory = await canonical(resolve(cwd)); ; directory = dirname(directory)) {
		if ((await isRegistered(directory)) || (await isRegistered(await linkedGitDir(directory)))) {
			return true;
		}
		if (directory === dirname(directory)) {
			return false;
		}
	}
}

/**
 * Whether Git has registered a directory as a linked worktree of a repository. `git worktree list` also reads all other
 * worktrees, and it fails while Git is still creating one of them, as in a batch of reviews.
 */
async function isLinkedWorktree(root, commonDir) {
	const gitDir = await linkedGitDir(root);
	if (!gitDir || dirname(gitDir) !== join(commonDir, "worktrees")) {
		return false;
	}
	const file = join(gitDir, "gitdir");
	if (!(await statOf(file))?.isFile()) {
		return false;
	}
	// Relative to Git's directory with worktree.useRelativePaths. A copy of a worktree names the original here.
	return resolve(gitDir, (await readFile(file, "utf8")).trimEnd()) === join(root, ".git");
}

/** Check that the job's checkout is the one Git has registered, at the exact revision and branch. */
export async function verifyPlacement(job, { resume = false } = {}) {
	const { root, commonDir, head, branch } = job.checkout;
	const fail = (code, message) => {
		throw new JobError(code, message, { jobId: job.id });
	};
	if (!(await statOf(root))?.isDirectory()) {
		fail("checkout-missing", `The checkout ${root} is gone`);
	}
	if (hasOwnWorktree(job)) {
		if (!(await isLinkedWorktree(root, job.origin.commonDir))) {
			fail("checkout-missing", `${root} is not a registered worktree of this repository`);
		}
	}
	const actual = await identify(root);
	if (actual.root !== root || actual.commonDir !== commonDir) {
		fail("checkout-moved", `${root} is no longer a checkout of the job's repository`);
	}
	if ((!resume && actual.head !== head) || actual.branch !== branch) {
		fail("checkout-moved", `${root} is at another revision or branch than the job; prepare the review again`);
	}
}

/** Take the snapshot that a prepared job keeps. Refuse a new worktree with changes, and a user's checkout that moved on. */
export async function preparedSnapshot(job) {
	const { root } = job.checkout;
	const { snapshot: seen, clean } = await inspect(root);
	if (hasOwnWorktree(job) && !clean) {
		throw new JobError("checkout-changed", `${root} has changes`, { jobId: job.id });
	}
	if (!hasOwnWorktree(job) && seen !== job.target.snapshot) {
		throw new JobError("checkout-changed", `Files in ${root} changed during preparation`, { jobId: job.id });
	}
	return seen;
}

/** See jobs.d.mts. */
export async function verifyJob(job, options) {
	if ((await findState(job.id)) === undefined) {
		throw new JobError("job-not-found", "There are no prepared review jobs");
	}
	await verifyPlacement(job, options);
	if ((await snapshot(job.checkout.root)) !== job.snapshot) {
		throw new JobError("checkout-changed", `Files in ${job.checkout.root} changed after the review was prepared`, {
			jobId: job.id,
		});
	}
}
