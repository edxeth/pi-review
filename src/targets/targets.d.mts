import type { AsyncLocalStorage } from "node:async_hooks";

/** What a review looks at. */
export type TargetKind = "issue" | "pr" | "branch" | "commit" | "uncommitted" | "folder";

/**
 * An unresolved review request. A field that its kind does not use is refused, not ignored.
 *
 * - issue: `ref`; optional `repo` and `base` (a local baseline revision instead of the remote default branch)
 * - pr: `ref`; optional `repo`
 * - branch: `base`; optional `ref` (the source, default HEAD)
 * - commit: `ref`
 * - folder: `paths`
 */
export type Request = {
	readonly kind: TargetKind;
	/** Issue or PR number or URL, branch source, or commit. */
	readonly ref?: string;
	/** Comparison base of a branch, or baseline of an issue. */
	readonly base?: string;
	/** Folder paths, relative to the directory given as cwd, or absolute. */
	readonly paths?: ReadonlyArray<string>;
	/** GitHub repository as host/owner/name, or owner/name on github.com. */
	readonly repo?: string;
};

/** A Git checkout. Paths are absolute with symlinks resolved. */
export type Identity = {
	readonly root: string;
	readonly commonDir: string;
	/** Full commit ID. */
	readonly head: string;
	/** Branch name without refs/heads/, or null when HEAD is detached. */
	readonly branch: string | null;
};

/** A target pinned to full object IDs. Text from GitHub is untrusted data, and all of it is private. */
export type Resolved = {
	readonly kind: TargetKind;
	/** Reviewed commit. For uncommitted and folder targets, the commit checked out below the local changes. */
	readonly head: string;
	/** Comparison commit. For a commit target its first parent, or the empty tree for a root commit. */
	readonly base?: string;
	/** The one merge base of head and base, for pr and branch. Review mergeBase..head. */
	readonly mergeBase?: string;
	/** Recorded parents of a commit target, first parent first. Empty for a root commit, several for a merge. */
	readonly parents?: ReadonlyArray<string>;
	/** Folder paths relative to the checkout root; "." is the root itself. */
	readonly paths?: ReadonlyArray<string>;
	/** Canonical host/owner/name. */
	readonly repo?: string;
	readonly number?: number;
	/** One line without control characters. */
	readonly title?: string;
	/**
	 * PR description, or issue text with comments and mentions. Every line written by a GitHub user starts with
	 * "> ". Lines without that prefix are attribution added here, so a comment cannot imitate them.
	 */
	readonly body?: string;
	readonly url?: string;
	readonly state?: "open" | "closed" | "merged";
	readonly draft?: boolean;
	/** Name of the source for display: requested revision, PR head label or default branch. */
	readonly source?: string;
	/** Full name of the ref that head came from: local, or on the remote when `remote` is true. */
	readonly sourceRef?: string;
	/** Full name of the ref that base came from: local, or on the remote when `remote` is true. */
	readonly baseRef?: string;
	/** Configured Git remote of `repo`, when there is one. */
	readonly remoteName?: string;
	/** Whether head was read from the remote repository. */
	readonly remote?: boolean;
	/** Fingerprint of the local state, for uncommitted and folder. */
	readonly snapshot?: string;
	/** Common Git directory that the target was resolved in. */
	readonly commonDir: string;
	/** Facts to show the user, such as a base branch that is behind its upstream. */
	readonly notices: ReadonlyArray<string>;
};

/**
 * Result of a dry run. IDs of remote targets are as reported by the remote. Their objects may be absent locally.
 */
export type DryRunResolved = Resolved & {
	readonly dryRun: true;
	/** Fields that cannot be known without fetching. */
	readonly unresolved: ReadonlyArray<"mergeBase">;
};

/** One entry of a target list. `ref` is valid as `Request.ref`. */
export type TargetListItem = {
	readonly ref: string;
	readonly title: string;
	/** ISO date of the last update, or the commit date. */
	readonly updatedAt: string;
	/** PRs only. */
	readonly draft?: boolean;
	/** PRs and issues only. */
	readonly url?: string;
	/** PRs and issues only. */
	readonly author?: string;
	/** PRs and issues only. */
	readonly labels?: ReadonlyArray<string>;
	/** PRs only: head label, such as "fork-owner:branch". */
	readonly source?: string;
	/** PRs only: base branch name. */
	readonly base?: string;
	/** Branches only: full commit ID. */
	readonly head?: string;
};

/** Stable codes of expected failures. */
export type TargetErrorCode =
	| "AMBIGUOUS_MERGE_BASE"
	| "AMBIGUOUS_REF"
	| "AMBIGUOUS_REPO"
	| "BASE_NOT_FOUND"
	| "CANCELLED"
	| "FETCH_FAILED"
	/** Linux only: the program flock is missing. */
	| "FLOCK_NOT_FOUND"
	| "GH_NOT_FOUND"
	| "GH_TOO_OLD"
	| "GITHUB_AUTH"
	| "GITHUB_REFUSED"
	| "GITHUB_UNAVAILABLE"
	| "GITHUB_UNEXPECTED"
	| "GIT_FAILED"
	| "GIT_NOT_FOUND"
	| "GIT_TOO_OLD"
	| "INVALID_ARGUMENT"
	| "INVALID_CWD"
	| "INVALID_ENVIRONMENT"
	| "INVALID_JOB_ID"
	| "INVALID_KIND"
	| "INVALID_PATH"
	| "INVALID_REF"
	| "INVALID_REFERENCE"
	| "INVALID_REPOSITORY"
	| "INVALID_REQUEST"
	| "KILLED"
	| "KIND_MISMATCH"
	| "MISSING_HISTORY"
	| "NOT_A_CHECKOUT"
	| "NOT_A_REPOSITORY"
	| "NOT_FOUND"
	| "NO_CHANGES"
	| "NO_COMMITS"
	| "NO_GITHUB_REMOTE"
	| "NO_MERGE_BASE"
	| "OUTPUT_TOO_LARGE"
	| "PATH_NOT_FOUND"
	| "PATH_OUTSIDE_REPOSITORY"
	| "REF_NOT_FOUND"
	/** The URL of the remote changed after the repository was chosen. */
	| "REMOTE_CHANGED"
	| "REMOTE_UNAVAILABLE"
	/** Other Git commands of pi-review kept the turn in this repository for 30 minutes. */
	| "REPOSITORY_BUSY"
	| "REPO_MISMATCH"
	| "REPO_UNVERIFIED"
	| "REVISION_CHANGED"
	| "SPAWN_FAILED"
	| "TIMEOUT"
	/** The turn in this repository could not be taken for another reason. */
	| "TURN_FAILED"
	/** The turn was taken but could not be given back. An earlier failure is the `cause`. */
	| "TURN_NOT_RELEASED"
	| "UNREADABLE_PATH"
	| "UNSAFE_CHECKOUT"
	| "UNTRUSTED_REPOSITORY";

/** Stops the Git and GitHub CLI processes of a call: `cancellation.run(signal, work)`. The call rejects with CANCELLED. */
export const cancellation: AsyncLocalStorage<AbortSignal | undefined>;

/** An expected failure. The message is safe to show and carries no command output. */
export class TargetError extends Error {
	constructor(code: TargetErrorCode, message: string, options?: ErrorOptions);
	readonly code: TargetErrorCode;
}

/** Identify the checkout that contains a directory. */
export function identify(cwd: string): Promise<Identity>;

/**
 * Pin a request to exact revisions, or refuse. Never switches a branch or changes the index or working files.
 *
 * A pr, and an issue without `base`, fetch into refs/pi-review/<jobId>/head (and /base for a pr). Calling again with
 * the same jobId succeeds only while the remote revisions are the same.
 *
 * @param options.jobId - Letters, digits, "-" and "_". Optional for a dry run.
 * @param options.dryRun - Read metadata only. Creates no refs, objects or files.
 * @param options.onFetch - Called when the description is read and the fetch of its commits begins.
 */
export function resolveTarget(
	cwd: string,
	request: Request,
	options: { readonly jobId?: string; readonly dryRun: true },
): Promise<DryRunResolved>;
export function resolveTarget(
	cwd: string,
	request: Request,
	options: { readonly jobId: string; readonly dryRun?: false; readonly onFetch?: () => void },
): Promise<Resolved>;
export function resolveTarget(
	cwd: string,
	request: Request,
	options: { readonly jobId: string; readonly dryRun?: boolean },
): Promise<Resolved | DryRunResolved>;

/**
 * Check whether a target still is what its source refers to.
 *
 * "stale": the head, base branch, PR state, issue text or local state changed. A base branch that moved counts, also
 * when the merge base stays the same. "unknown": it could not be checked, for example because the remote is unavailable.
 * For uncommitted and folder targets, cwd must be the reviewed checkout. Otherwise any checkout of the repository works.
 */
export function checkFreshness(cwd: string, resolved: Resolved): Promise<Freshness>;

export type Freshness = "current" | "stale" | "unknown";

/** "base-moved": only the base branch moved, or for an issue the branch that it is checked against. */
export type TargetState = Freshness | "base-moved";

/** Like `checkFreshness`, but tells a moved base from a change to what was reviewed. */
export function checkTarget(cwd: string, resolved: Resolved): Promise<TargetState>;

/** The freshness that job results record, which counts a moved base as "stale". */
export function freshnessOf(state: TargetState): Freshness;

/** The notice of a merged pull request. It is a fact, not a problem. */
export const MERGED_NOTICE: string;

/**
 * Fingerprint HEAD, branch, index and the content of changed and untracked files, including those in submodules and
 * nested repositories. Ignored files and other linked worktrees of this repository are left out.
 */
export function snapshot(cwd: string): Promise<string>;

/**
 * Take a `snapshot`, and tell from the same reading whether the checkout is clean: no staged, unstaged or untracked
 * changes. A present file marked assume-unchanged or skip-worktree counts as a change, because Git does not report
 * edits to it.
 */
export function inspect(cwd: string): Promise<{ readonly snapshot: string; readonly clean: boolean }>;

/**
 * Files whose working copy differs from a commit, also when the change is staged or committed since, and untracked files.
 * Each has a digest of its present content, so two readings tell what changed between them. Ignored files are left out.
 *
 * @param revision - Full commit ID.
 * @returns Content digests by path relative to the checkout root.
 */
export function changesSince(cwd: string, revision: string): Promise<ReadonlyMap<string, string>>;

/**
 * List every open PR or issue, every local and remote-tracking branch, or the latest commits of HEAD.
 *
 * @param options.repo - GitHub repository, for pr and issue.
 * @param options.drafts - Set false to leave out draft PRs. By default they are listed with `draft: true`.
 * @param options.limit - Maximum number of commits, 200 by default. A full list means that older commits may exist.
 */
export function listTargets(
	cwd: string,
	kind: "pr" | "issue" | "branch" | "commit",
	options?: { readonly repo?: string; readonly drafts?: boolean; readonly limit?: number },
): Promise<Array<TargetListItem>>;

/**
 * Run a Git subcommand and return its output without trailing newlines. No shell, prompts, hooks, file system monitor,
 * external diff, textconv or submodule recursion. Checkout filters still run: call `assertSafeCheckout` first.
 *
 * @param args - The subcommand first; global Git options are refused.
 * @param options - `onExit` is called when Git has ended, also while its descendants still keep this call waiting.
 */
export function git(
	cwd: string,
	args: ReadonlyArray<string>,
	options?: { readonly onExit?: () => void },
): Promise<string>;

/**
 * Do `work` while no other pi-review process of this machine does so in the same common Git directory. `git worktree add`,
 * `git worktree remove` and `git fetch` need this: they can fail on the registration of a worktree that another Git process
 * has only partly written.
 *
 * Check what must be true when Git starts inside `work`, because the wait for the turn can take up to 30 minutes. Pass
 * `endTurn` to `git` as `onExit`. The turn also ends with this process: when it is killed, its Git can go on without it.
 *
 * @throws TargetError `REPOSITORY_BUSY`, `FLOCK_NOT_FOUND`, `TURN_FAILED` or `CANCELLED` when `work` was not started.
 *   `TURN_NOT_RELEASED` when the turn could not be given back, also after `work` succeeded.
 */
export function inTurn<T>(commonDir: string, operation: string, work: (endTurn: () => void) => Promise<T>): Promise<T>;

/**
 * Refuse a checkout that would run a configured Git filter, such as Git LFS.
 *
 * @param revision - Revision to be checked out. Without it, any configured filter is refused, because the attributes
 * of the target are not known.
 */
export function assertSafeCheckout(cwd: string, revision?: string): Promise<void>;
