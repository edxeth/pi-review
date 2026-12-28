import { randomUUID } from "node:crypto";
import {
	commitComparison,
	gitRaw,
	hasCommit,
	identify,
	inspect,
	mergeBase,
	pinRemoteRefs,
	remoteRefs,
	resolvePaths,
	resolveRevision,
	snapshot,
	upstreamDrift,
} from "./git.mjs";
import {
	formatRepository,
	listOpen,
	parseReference,
	readIssue,
	readPullRequest,
	resolveRepository,
} from "./github.mjs";
import { TargetError } from "./process.mjs";

export { assertSafeCheckout, changesSince, git, identify, inspect, snapshot } from "./git.mjs";
export { cancellation, TargetError } from "./process.mjs";
export { inTurn } from "./turn.mjs";

/** A fact, not a problem, so Pi does not show it as a warning. */
export const MERGED_NOTICE = "This pull request is merged. It is compared with the base commit that GitHub recorded.";

const DEFAULT_COMMIT_LIMIT = 200;

// Request fields that each kind accepts. Any other field is refused, because ignoring it would change the scope.
const FIELDS = {
	issue: { required: ["ref"], optional: ["base", "repo"] },
	pr: { required: ["ref"], optional: ["repo"] },
	branch: { required: ["base"], optional: ["ref"] },
	commit: { required: ["ref"], optional: [] },
	uncommitted: { required: [], optional: [] },
	folder: { required: ["paths"], optional: [] },
};

function checkRequest(request) {
	const fields = Object.hasOwn(FIELDS, request?.kind) ? FIELDS[request.kind] : undefined;
	if (!fields) {
		throw new TargetError("INVALID_KIND", "Unknown review target kind.");
	}
	for (const name of ["ref", "base", "paths", "repo"]) {
		const present = request[name] !== undefined;
		if (!present && fields.required.includes(name)) {
			throw new TargetError("INVALID_REQUEST", `A ${request.kind} target needs ${name}.`);
		}
		if (present && !fields.required.includes(name) && !fields.optional.includes(name)) {
			throw new TargetError("INVALID_REQUEST", `A ${request.kind} target does not accept ${name}.`);
		}
	}
	if (request.kind === "folder" && !(Array.isArray(request.paths) && request.paths.length > 0)) {
		throw new TargetError("INVALID_REQUEST", "A folder target needs at least one path.");
	}
}

const defined = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
const remoteSource = (repo, remote) => remote ?? `https://${formatRepository(repo)}.git`;

/** See targets.d.mts. */
export async function resolveTarget(cwd, request, { jobId, dryRun = false, onFetch } = {}) {
	checkRequest(request);
	if (!dryRun && (typeof jobId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(jobId))) {
		throw new TargetError("INVALID_JOB_ID", "A job ID must use letters, digits, - and _.");
	}
	const identity = await identify(cwd);
	const context = { cwd, identity, request, jobId, dryRun, onFetch };
	const target = await RESOLVERS[request.kind](context);
	const { notices = [], unresolved = [], ...fields } = target;
	return defined({
		kind: request.kind,
		...fields,
		commonDir: identity.commonDir,
		notices: notices.filter(Boolean),
		...(dryRun ? { dryRun: true, unresolved } : null),
	});
}

const RESOLVERS = {
	uncommitted: async ({ identity: { root, head } }) => {
		const { snapshot: seen, clean } = await inspect(root);
		if (clean) {
			throw new TargetError("NO_CHANGES", "This checkout has no uncommitted changes.");
		}
		return { head, snapshot: seen };
	},

	folder: async ({ cwd, identity: { root, commonDir, head }, request }) => {
		const paths = await resolvePaths(cwd, root, commonDir, request.paths);
		return {
			head,
			paths,
			snapshot: await snapshot(root),
		};
	},

	commit: async ({ identity: { root }, request }) => {
		const { oid } = await resolveRevision(root, request.ref);
		return { head: oid, ...(await commitComparison(root, oid)), source: request.ref };
	},

	branch: async ({ identity: { root }, request }) => {
		const source = await resolveRevision(root, request.ref ?? "HEAD");
		const base = await resolveRevision(root, request.base);
		const pinned = await mergeBase(root, source.oid, base.oid);
		if (pinned === source.oid) {
			throw new TargetError("NO_CHANGES", "The source has no commits that the base lacks.");
		}
		return {
			head: source.oid,
			base: base.oid,
			mergeBase: pinned,
			source: request.ref ?? "HEAD",
			sourceRef: source.ref,
			baseRef: base.ref,
			notices: [await upstreamDrift(root, source.ref), await upstreamDrift(root, base.ref)],
		};
	},

	pr: async (context) => {
		const { root, number, repo, from, remote, notices } = await locate(context);
		const pr = await readPullRequest(root, repo, number);
		const sourceRef = `refs/pull/${number}/head`;
		const baseRef = `refs/heads/${pr.baseBranch}`;
		const live = await liveRefs(context, root, from, {
			head: { ref: sourceRef, oid: pr.head },
			base: { ref: baseRef },
		});
		if (live.head !== pr.head) {
			throw new TargetError(
				"REVISION_CHANGED",
				"GitHub and the remote report different head commits for this pull request. Try again.",
			);
		}
		const liveBase = live.base;
		if (!liveBase) {
			throw new TargetError("BASE_NOT_FOUND", "The base branch of this pull request no longer exists.");
		}
		// A merged base branch contains the head, so its live tip would hide every change.
		const merged = pr.state === "merged";
		const base = merged ? pr.reportedBase : liveBase;
		if (merged) {
			notices.push(MERGED_NOTICE);
		}
		const complete = (await hasCommit(root, pr.head)) && (await hasCommit(root, base));
		if (!complete && !context.dryRun) {
			throw new TargetError("MISSING_HISTORY", "The recorded base commit of this pull request is no longer available.");
		}
		const pinned = complete ? await mergeBase(root, pr.head, base) : undefined;
		if (pinned === pr.head) {
			throw new TargetError("NO_CHANGES", "This pull request has no commits that its base lacks.");
		}
		return {
			head: pr.head,
			base,
			mergeBase: pinned,
			repo: formatRepository(repo),
			number,
			title: pr.title,
			body: pr.body,
			url: pr.url,
			state: pr.state,
			draft: pr.draft,
			source: pr.source,
			sourceRef,
			baseRef,
			remoteName: remote,
			remote: true,
			notices,
			unresolved: complete ? [] : ["mergeBase"],
		};
	},

	issue: async (context) => {
		const { root, number, repo, from, remote, defaultBranch, notices } = await locate(context);
		const { notices: issueNotices, ...issue } = await readIssue(root, repo, number);
		const details = {
			...issue,
			repo: formatRepository(repo),
			number,
			remoteName: remote,
			notices: [...notices, ...issueNotices],
		};
		if (context.request.base !== undefined) {
			const baseline = await resolveRevision(root, context.request.base);
			return { ...details, head: baseline.oid, source: context.request.base, sourceRef: baseline.ref, remote: false };
		}
		const sourceRef = `refs/heads/${defaultBranch}`;
		const { head } = await liveRefs(context, root, from, { head: { ref: sourceRef } });
		if (!head) {
			throw new TargetError("BASE_NOT_FOUND", "The default branch of this repository does not exist.");
		}
		return { ...details, head, source: defaultBranch, sourceRef, remote: true };
	},
};

/**
 * Read the current commits of remote refs by name, and pin them unless this is a dry run. A missing ref has no entry.
 */
async function liveRefs({ dryRun, jobId, onFetch }, root, from, wanted) {
	const read = async () => {
		const live = await remoteRefs(
			root,
			from.source,
			Object.values(wanted).map(({ ref }) => ref),
		);
		return Object.fromEntries(Object.entries(wanted).map(([name, { ref }]) => [name, live.get(ref)]));
	};
	if (dryRun) {
		return read();
	}
	onFetch?.();
	try {
		return await pinRemoteRefs(root, from, jobId, randomUUID(), wanted);
	} catch (error) {
		if (error.code !== "FETCH_FAILED") {
			throw error;
		}
		// git fetch does not say whether a ref is missing. Ask, so that the caller can name it.
		const live = await read();
		if (Object.values(live).every(Boolean)) {
			throw error;
		}
		return live;
	}
}

async function locate({ identity: { root }, request }) {
	const { number, repo: url } = parseReference(request.kind, request.ref);
	const found = await resolveRepository(root, { explicit: request.repo, url });
	const from = { source: remoteSource(found.repo, found.remote), url: found.remoteUrl };
	return { root, number, ...found, from };
}

/** See targets.d.mts. */
export async function checkFreshness(cwd, resolved) {
	return freshnessOf(await checkTarget(cwd, resolved));
}

/** See targets.d.mts. */
export const freshnessOf = (state) => (state === "base-moved" ? "stale" : state);

/** See targets.d.mts. */
export async function checkTarget(cwd, resolved) {
	try {
		const { root, commonDir } = await identify(cwd);
		if (commonDir !== resolved.commonDir) {
			return "unknown";
		}
		return await compareTarget(root, resolved);
	} catch (error) {
		if (error instanceof TargetError) {
			return "unknown";
		}
		throw error;
	}
}

const unlessBaseMoved = (same) => (same ? "current" : "base-moved");

async function compareTarget(root, resolved) {
	const { kind, head, base, sourceRef, baseRef } = resolved;
	if (kind === "uncommitted" || kind === "folder") {
		return (await snapshot(root)) === resolved.snapshot ? "current" : "stale";
	}
	if (!(await hasCommit(root, head))) {
		throw new TargetError("MISSING_HISTORY", "The reviewed commit is not in this repository.");
	}
	if (kind === "commit") {
		return "current";
	}
	if (kind === "branch") {
		return (await localRefIs(root, sourceRef, head)) ? unlessBaseMoved(await localRefIs(root, baseRef, base)) : "stale";
	}

	const [host, owner, name] = resolved.repo.split("/");
	const repo = { host, owner, name };
	const source = remoteSource(repo, resolved.remoteName);
	return kind === "issue"
		? compareIssue(root, repo, source, resolved)
		: comparePullRequest(root, repo, source, resolved);
}

async function compareIssue(root, repo, source, { number, body, remote, head, sourceRef }) {
	if ((await readIssue(root, repo, number)).body !== body) {
		return "stale";
	}
	// The code that an issue is checked against is its base, usually the default branch.
	return unlessBaseMoved(
		remote
			? (await remoteRefs(root, source, [sourceRef])).get(sourceRef) === head
			: await localRefIs(root, sourceRef, head),
	);
}

async function comparePullRequest(root, repo, source, { number, state, head, base, sourceRef, baseRef }) {
	const [pr, live] = await Promise.all([
		readPullRequest(root, repo, number),
		remoteRefs(root, source, [sourceRef, baseRef]),
	]);
	const wasMerged = state === "merged";
	if (pr.head !== head || `refs/heads/${pr.baseBranch}` !== baseRef || (pr.state === "merged") !== wasMerged) {
		return "stale";
	}
	if (live.get(sourceRef) !== head) {
		return "stale";
	}
	return unlessBaseMoved(wasMerged || live.get(baseRef) === base);
}

// Without a ref the revision was a commit ID, which cannot move.
async function localRefIs(root, ref, oid) {
	if (!ref) {
		return true;
	}
	const refs = (
		await gitRaw(root, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(*objectname)", ref])
	).toString("utf8");
	const [, object, peeled] =
		refs
			.split("\n")
			.map((line) => line.split("\0"))
			.find(([name]) => name === ref) ?? [];
	return (peeled || object) === oid;
}

/** See targets.d.mts. */
export async function listTargets(cwd, kind, { repo, drafts = true, limit = DEFAULT_COMMIT_LIMIT } = {}) {
	const { root } = await identify(cwd);
	if (kind === "pr" || kind === "issue") {
		const found = await resolveRepository(root, { explicit: repo });
		const items = await listOpen(root, found.repo, kind);
		return drafts ? items : items.filter((item) => !item.draft);
	}
	if (kind === "branch") {
		const format = "--format=%(refname)%00%(refname:short)%00%(symref)%00%(objectname)%00%(committerdate:iso-strict)";
		const output = (
			await gitRaw(root, ["for-each-ref", "--sort=-committerdate", format, "refs/heads", "refs/remotes"])
		).toString("utf8");
		return output
			.split("\n")
			.filter(Boolean)
			.map((line) => line.split("\0"))
			.filter(([, , symref]) => !symref)
			.map(([ref, title, , head, updatedAt]) => ({ ref, title, head, updatedAt }));
	}
	if (kind === "commit") {
		if (!Number.isSafeInteger(limit) || limit < 1) {
			throw new TargetError("INVALID_REQUEST", "The commit limit must be a positive number.");
		}
		const output = (
			await gitRaw(root, ["log", "-z", `--max-count=${limit}`, "--format=%H%x1f%s%x1f%cI", "HEAD"])
		).toString("utf8");
		return output
			.split("\0")
			.filter(Boolean)
			.map((record) => {
				const fields = record.split("\u001f");
				return {
					ref: fields[0],
					title: fields
						.slice(1, -1)
						.join(" ")
						.replaceAll(/[\0-\u001f\u007f-\u009f]/g, " "),
					updatedAt: fields.at(-1),
				};
			});
	}
	throw new TargetError("INVALID_KIND", "Only pull requests, issues, branches and commits can be listed.");
}
