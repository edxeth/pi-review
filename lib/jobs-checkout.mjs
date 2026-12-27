import { mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createExclusive } from "./jobs-journal.mjs";
import { digest, findState, registries, isLocalKind, JobError, pathsOf, statOf } from "./jobs-state.mjs";
import { assertSafeCheckout, git, identify, isClean, snapshot } from "./targets.mjs";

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

/**
 * Choose where a new worktree goes. Nothing is created except the root directory.
 *
 * @returns {Promise<import("./targets.mjs").Identity>} The checkout as it has to be once it exists.
 */
export async function planWorktree(state, origin, target, id, worktreeRoot) {
	if (worktreeRoot !== undefined && !isAbsolute(worktreeRoot)) {
		throw new JobError("invalid-options", "The worktree root must be an absolute path");
	}
	const wanted = await canonical(worktreeRoot ?? join(state, "worktrees"));
	await assertOutside(origin, wanted, "worktree root");
	await assertSafeCheckout(origin.root, target.head);
	await mkdir(wanted, { recursive: true, mode: 0o700 });

	const what = target.number ?? (target.kind === "commit" ? target.head.slice(0, 12) : (target.source ?? ""));
	const suffix = digest([origin.commonDir, target.kind, target.head, id]).slice(0, 12);
	const name = `${slug(`${target.kind}-${what}`, 40)}-${suffix}`;
	const root = join(await realpath(wanted), `${slug(repositoryName(origin.commonDir), 40)}-${name}`);
	if ((await statOf(root)) !== undefined) {
		throw new JobError("unsafe-location", `${root} already exists`);
	}
	return { root, commonDir: origin.commonDir, head: target.head, branch: `pi-review-${name}` };
}

/** Whether the job has a worktree of its own, not the checkout that the user started from. */
export function hasOwnWorktree(job) {
	return !isLocalKind(job.target.kind);
}

async function register(state, jobId, path) {
	await createExclusive(join(state, "checkouts"), `${digest(path)}.json`, { jobId, path });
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

/** Create the planned worktree. Its path is registered as untrusted before any file appears there. */
export async function createWorktree(state, job) {
	const { root, head, branch } = job.checkout;
	await register(state, job.id, root);
	try {
		// Quiet: when this process is killed, Git can still finish. Its message would fail on the closed pipe, and Git
		// would then remove the worktree again, perhaps after another process has found it complete.
		await git(job.origin.root, ["worktree", "add", "--quiet", "--no-track", "-b", branch, "--", root, head]);
	} catch (error) {
		throw new JobError("worktree-failed", `Git could not create the worktree ${root}`, { jobId: job.id, cause: error });
	}
}

/** Keep the isolation of a finished worktree also when the user moves it. */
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
			if (await statOf(join(state, "checkouts", `${digest(path)}.json`))) {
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
		// Line format: "worktree <path>". A path with a line break never matches, which refuses it.
		const worktrees = (await git(job.origin.commonDir, ["worktree", "list", "--porcelain"])).split("\n");
		if (!worktrees.includes(`worktree ${root}`)) {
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

/** Whether the checkout of a job that has its own worktree has no changes at all. */
export async function assertPristine(job) {
	if (hasOwnWorktree(job) && !(await isClean(job.checkout.root))) {
		throw new JobError("checkout-changed", `${job.checkout.root} has changes`, { jobId: job.id });
	}
}

/** A pinned Git reader cannot see working files, index entries or untracked changes. */
export async function assertLocalReviewAllowed(cwd) {
	if (await isUntrustedWorktree(cwd)) {
		throw new JobError(
			"local-in-isolated",
			"This isolated review checkout exposes committed Git objects only. Review local files in your trusted development checkout, or commit the changes on a separate branch and review that commit.",
		);
	}
}

/** See jobs.d.mts. */
export async function verifyJob(job, options) {
	const state = await findState(job.id);
	if (state === undefined) {
		throw new JobError("job-not-found", "There are no prepared review jobs");
	}
	const paths = pathsOf(state, job.id);
	if (isLocalKind(job.target.kind)) {
		await assertLocalReviewAllowed(job.checkout.root);
	}
	const fail = (code, message) => {
		throw new JobError(code, message, { jobId: job.id });
	};
	if (job.isolated) {
		if (job.launchDir !== paths.launchDir || job.sessionDir !== paths.sessionDir) {
			fail("job-invalid", `Job ${job.id} has an unexpected launch or session directory`);
		}
		if (!(await isUntrustedWorktree(job.checkout.root))) {
			fail("unsafe-location", `${job.checkout.root} is not registered as an untrusted checkout`);
		}
		for (const directory of [job.launchDir, job.sessionDir]) {
			if (!(await statOf(directory))?.isDirectory()) {
				fail("unsafe-location", `${directory} is not a directory`);
			}
		}
		const names = await readdir(job.launchDir);
		if (names.includes(".pi") || names.includes(".agents")) {
			fail("unsafe-location", `${job.launchDir} contains project settings; it must stay neutral`);
		}
	}
	await verifyPlacement(job, options);
	if ((await snapshot(job.checkout.root)) !== job.snapshot) {
		fail("checkout-changed", `Files in ${job.checkout.root} changed after the review was prepared`);
	}
}
