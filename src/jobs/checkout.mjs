import { mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createExclusive } from "./journal.mjs";
import { workingDirectories } from "./process.mjs";
import { defaultWorktreeRoot, digest, findState, registries, JobError, statOf, worktreeNames } from "./state.mjs";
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
	return job.checkout.root !== job.origin.root;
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

/** The record of the prepared worktree that a directory is in, or undefined when it is in none. */
async function findRegistration(cwd) {
	const states = await registries();
	if (!states.length) {
		return undefined;
	}
	const recordOf = async (path) => {
		for (const state of path ? states : []) {
			const file = registration(state, path);
			if (await statOf(file)) {
				return file;
			}
		}
	};
	for (let directory = await canonical(resolve(cwd)); ; directory = dirname(directory)) {
		const file = (await recordOf(directory)) ?? (await recordOf(await linkedGitDir(directory)));
		if (file !== undefined || directory === dirname(directory)) {
			return file;
		}
	}
}

/** See jobs.d.mts. */
export async function isUntrustedWorktree(cwd) {
	return (await findRegistration(cwd)) !== undefined;
}

/** See jobs.d.mts. */
export async function worktreeJob(cwd) {
	const file = await findRegistration(cwd);
	return file && JSON.parse(await readFile(file, "utf8")).jobId;
}

/**
 * Whether Git has registered a directory as a linked worktree of a repository. `git worktree list` also reads all other
 * worktrees, and it fails while Git is still creating one of them, as in a batch of reviews.
 */
export async function isLinkedWorktree(root, commonDir) {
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

/** Other worktrees of the repository inside this one. Git does not list those in an ignored folder as changes. */
async function worktreesInside(root, commonDir) {
	const found = [];
	for (const name of await readdir(join(commonDir, "worktrees"))) {
		const gitDir = join(commonDir, "worktrees", name);
		const file = join(gitDir, "gitdir");
		if (!(await statOf(file))) {
			continue;
		}
		const path = await canonical(dirname(resolve(gitDir, (await readFile(file, "utf8")).trimEnd())));
		if (path !== root && isInside(root, path) && (await statOf(path))) {
			found.push(path);
		}
	}
	return found;
}

/** Refuse a worktree that is in use or holds work that exists nowhere else. */
async function assertDisposable(job, refuse) {
	const { root, commonDir } = job.checkout;
	await verifyPlacement(job, { resume: true });
	// Pi starts in the folder of the job. Until its trust question is answered, nothing else tells that it is open.
	const folders = [root, dirname(job.file)];
	const users = (await workingDirectories()).filter(({ cwd }) => folders.some((folder) => isInside(folder, cwd)));
	if (users.length) {
		const pids = users.map(({ pid }) => pid).join(", ");
		refuse("checkout-in-use", `These processes still run in ${folders.join(" or ")}: ${pids}`);
	}
	const others = await worktreesInside(root, commonDir);
	if (others.length) {
		refuse("checkout-in-use", `${root} contains other worktrees: ${others.join(", ")}`);
	}
	if (!(await inspect(root)).clean) {
		refuse("checkout-changed", `${root} has changed or untracked files. Save or remove them first`);
	}
	// The reviewed commit itself may never have been pushed, but it was there before the review.
	const unpublished = ["rev-list", "--count", "HEAD", "--not", job.target.head, "--remotes"];
	const count = Number(await git(root, unpublished));
	if (count > 0) {
		refuse("unpublished-commits", `${root} has ${count} commit(s) that no remote branch contains`);
	}
}

/** Remove the job's own worktree, but only when nothing in it can be lost. Its branch and records stay. */
export async function removeWorktree(job) {
	const { root, commonDir } = job.checkout;
	const refuse = (code, message, cause) => {
		throw new JobError(code, message, { jobId: job.id, cause });
	};
	if (!hasOwnWorktree(job)) {
		refuse("own-checkout", `${root} is your own checkout, not a worktree made for this review`);
	}
	// Git can fail while another worktree is only partly created. The checks come after the wait, which can be long.
	await inTurn(commonDir, "git worktree remove", async (onExit) => {
		await assertDisposable(job, refuse);
		try {
			// Not from the origin, which can be a worktree that is gone by now. Without --force, Git checks for changes again.
			await git(commonDir, ["worktree", "remove", "--", root], { onExit });
		} catch (error) {
			// Git gives up a worktree even when it cannot delete all of its files, such as a read-only cache.
			if (!(await isLinkedWorktree(root, commonDir))) {
				refuse(
					"worktree-incomplete",
					`Git no longer has the worktree ${root}, but could not delete all of its files. What is left there was committed or ignored. Delete it yourself`,
					error,
				);
			}
			refuse("worktree-failed", `Git could not remove ${root}. It may be locked or contain submodules`, error);
		}
	});
}

/** Take the snapshot that a prepared job keeps. Refuse a new worktree with changes, and a user's checkout that moved on. */
export async function preparedSnapshot(job) {
	const { root } = job.checkout;
	const { snapshot: seen, clean } = await inspect(root);
	if (hasOwnWorktree(job) && !clean) {
		throw new JobError("checkout-changed", `${root} has changes`, { jobId: job.id });
	}
	// A branch that is reviewed in place is a comparison of commits, and its target has no snapshot.
	if (!hasOwnWorktree(job) && job.target.snapshot !== undefined && seen !== job.target.snapshot) {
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
