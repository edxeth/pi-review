import { createHash } from "node:crypto";
import { lstat, open, readFile, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { run, TargetError } from "./process.mjs";
import { inTurn } from "./turn.mjs";

const LOCAL_TIMEOUT_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 60_000;

// Variables that point Git at another repository, change how it reads one, or run a program.
// GIT_CONFIG_COUNT stays: it is the user's own configuration, and ours is appended after it.
const DROPPED_ENV =
	/^(GIT_(DIR|WORK_TREE|IMPLICIT_WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|QUARANTINE_PATH|NAMESPACE|PREFIX|GRAFT_FILE|SHALLOW_FILE|REPLACE_REF_BASE|CONFIG|CONFIG_PARAMETERS|ATTR_SOURCE|EXTERNAL_DIFF|DIFF_OPTS|CURL_VERBOSE|TRACE.*|(LITERAL|GLOB|NOGLOB|ICASE)_PATHSPECS)|LANGUAGE)$/;

// Commands that run no hook as they are used here. All others get every configured hook disabled.
const HOOK_FREE = new Set([
	"cat-file",
	"check-attr",
	"check-ignore",
	"check-ref-format",
	"config",
	"diff",
	"diff-files",
	"diff-index",
	"diff-tree",
	"for-each-ref",
	"hash-object",
	"log",
	"ls-files",
	"ls-remote",
	"ls-tree",
	"merge-base",
	"remote",
	"rev-list",
	"rev-parse",
	"show",
	"show-ref",
	"status",
	"symbolic-ref",
]);
const DIFF_COMMANDS = new Set(["diff", "diff-files", "diff-index", "diff-tree", "log", "show"]);

/** @param {ReadonlyArray<readonly [string, string]>} overrides */
function gitEnv(overrides, { lazyFetch }) {
	/** @type {NodeJS.ProcessEnv} */
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!DROPPED_ENV.test(key)) {
			env[key] = value;
		}
	}
	const inherited = Number(env.GIT_CONFIG_COUNT ?? 0);
	if (!Number.isSafeInteger(inherited) || inherited < 0) {
		throw new TargetError("INVALID_ENVIRONMENT", "GIT_CONFIG_COUNT is not a number.");
	}
	overrides.forEach(([key, value], index) => {
		env[`GIT_CONFIG_KEY_${inherited + index}`] = key;
		env[`GIT_CONFIG_VALUE_${inherited + index}`] = value;
	});
	return {
		...env,
		GIT_CONFIG_COUNT: String(inherited + overrides.length),
		GIT_TERMINAL_PROMPT: "0",
		// Empty also hides core.askPass and SSH_ASKPASS from Git; the other two cover ssh and Git Credential Manager.
		GIT_ASKPASS: "",
		SSH_ASKPASS_REQUIRE: "never",
		GCM_INTERACTIVE: "never",
		// No index refresh on disk, no replaced objects behind a pinned ID.
		GIT_OPTIONAL_LOCKS: "0",
		GIT_NO_REPLACE_OBJECTS: "1",
		GIT_PAGER: "cat",
		LC_ALL: "C",
		...(lazyFetch ? null : { GIT_NO_LAZY_FETCH: "1" }),
	};
}

/** @type {ReadonlyArray<readonly [string, string]>} */
const SAFE_CONFIG = [
	// No path below /dev/null can exist, so no hook file is found and no directory has to be created.
	["core.hooksPath", "/dev/null"],
	["core.fsmonitor", "false"],
	["submodule.recurse", "false"],
	["log.showSignature", "false"],
	["color.ui", "false"],
	["core.quotePath", "false"],
	["maintenance.auto", "false"],
	["gc.auto", "0"],
];

/** Git 2.54 and newer also run hooks defined as hook.<name>.command, which core.hooksPath does not stop. */
async function configuredHookOverrides(cwd) {
	const names = new Set();
	for (const key of await configKeys(cwd, String.raw`^hook\.`)) {
		const name = key.slice("hook.".length, key.lastIndexOf("."));
		if (key.lastIndexOf(".") > "hook.".length) {
			names.add(name);
		}
	}
	return [...names].map((name) => /** @type {const} */ ([`hook.${name}.enabled`, "false"]));
}

async function configKeys(cwd, pattern) {
	const result = await tryGit(cwd, ["config", "-z", "--name-only", "--get-regexp", pattern]);
	if (result.exitCode > 1) {
		throw gitFailure(["config"], result);
	}
	return splitNul(result.stdout);
}

/** @type {Map<string | undefined, Promise<void>>} */
const versionChecks = new Map();

// Git before 2.31 ignores GIT_CONFIG_COUNT without an error, so it would run hooks.
function requireSupportedGit(cwd) {
	const { PATH } = process.env;
	let check = versionChecks.get(PATH);
	if (!check) {
		check = run("git", ["version"], { cwd, env: process.env, timeoutMs: PROBE_TIMEOUT_MS }).then(({ stdout }) => {
			const [, major, minor] = /^git version (\d+)\.(\d+)/.exec(stdout.toString("utf8")) ?? [];
			if (!(Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 31))) {
				throw new TargetError("GIT_TOO_OLD", "Git 2.31 or newer is required.");
			}
		});
		versionChecks.set(PATH, check);
		// A failure can have a passing cause, such as a missing directory, so only success is kept.
		check.catch(() => versionChecks.delete(PATH));
	}
	return check;
}

/**
 * Run Git and return its raw result, also for a nonzero exit.
 *
 * @param {string} cwd - Directory to run in.
 * @param {readonly string[]} args - Subcommand and its arguments.
 * @param {{input?: Buffer | string, timeoutMs?: number, lazyFetch?: boolean, onExit?: () => void}} [options] - Execution
 *   options. `onExit` is called when this Git process has ended.
 * @returns {Promise<{exitCode: number, stdout: Buffer, stderr: string}>} The result.
 */
export async function tryGit(cwd, args, { input, timeoutMs = LOCAL_TIMEOUT_MS, lazyFetch = false, onExit } = {}) {
	const [command, ...rest] = args;
	if (!command || command.startsWith("-")) {
		throw new TargetError("INVALID_ARGUMENT", "The first Git argument must be a subcommand.");
	}
	await requireSupportedGit(cwd);
	const hooks = HOOK_FREE.has(command) ? [] : await configuredHookOverrides(cwd);
	const diffGuards = DIFF_COMMANDS.has(command) ? ["--no-ext-diff", "--no-textconv"] : [];
	return run("git", [command, ...diffGuards, ...rest], {
		cwd,
		env: gitEnv([...SAFE_CONFIG, ...hooks], { lazyFetch }),
		timeoutMs,
		input,
		onExit,
	});
}

function gitFailure(args, { exitCode, stderr }) {
	if (/not a git repository/i.test(stderr)) {
		return new TargetError("NOT_A_REPOSITORY", "This directory is not inside a Git repository.");
	}
	if (/dubious ownership/i.test(stderr)) {
		return new TargetError("UNTRUSTED_REPOSITORY", "Git refuses this repository because another user owns it.");
	}
	return new TargetError("GIT_FAILED", `git ${args[0]} failed with exit code ${exitCode}.`);
}

/** Run Git, require success, and return raw standard output. */
export async function gitRaw(cwd, args, options) {
	const result = await tryGit(cwd, args, options);
	if (result.exitCode !== 0) {
		throw gitFailure(args, result);
	}
	return result.stdout;
}

const withoutFinalNewline = (buffer) => buffer.toString("utf8").replace(/\r?\n$/, "");
const gitLine = async (cwd, args, options) => withoutFinalNewline(await gitRaw(cwd, args, options));

/** Implements the exported `git`; see targets.d.mts. */
export async function git(cwd, args, { onExit } = {}) {
	const result = await tryGit(cwd, args, { lazyFetch: true, onExit });
	if (result.exitCode !== 0) {
		throw gitFailure(args, result);
	}
	return result.stdout.toString("utf8").replace(/[\r\n]+$/, "");
}

/** Split NUL-terminated output. Decode with "latin1" to keep path bytes intact. */
function splitNul(buffer, encoding = "utf8") {
	const records = buffer.toString(encoding).split("\0");
	if (records.at(-1) === "") {
		records.pop();
	}
	return records;
}

async function toplevel(cwd) {
	const root = await gitLine(cwd, ["rev-parse", "--show-toplevel"]).catch((error) => {
		// Also the answer in a bare repository or inside .git, where there is no checkout to review.
		if (error.code !== "GIT_FAILED") {
			throw error;
		}
		throw new TargetError("NOT_A_CHECKOUT", "This directory is not inside a Git working tree.");
	});
	return realpath(root);
}

async function commonDirectory(cwd) {
	return realpath(await gitLine(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
}

async function currentRef(cwd) {
	const result = await tryGit(cwd, ["symbolic-ref", "--quiet", "HEAD"]);
	if (result.exitCode > 1) {
		throw gitFailure(["symbolic-ref"], result);
	}
	return result.exitCode === 0 ? withoutFinalNewline(result.stdout) : null;
}

async function commitId(cwd, revision) {
	const result = await tryGit(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`]);
	return result.exitCode === 0 ? withoutFinalNewline(result.stdout) : null;
}

/** Whether a value is a full SHA-1 or SHA-256 Git object ID. */
export const isOid = (value) => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

/** Whether a commit is present without contacting a remote. */
export const hasCommit = async (cwd, oid) => (await commitId(cwd, oid)) !== null;

/** Ask one directory for all of `checkoutState` in one process, or return null when the answer is not clear. */
async function stateInOneCall(cwd) {
	const { exitCode, stdout } = await tryGit(cwd, [
		"rev-parse",
		"--path-format=absolute",
		"--show-toplevel",
		"--git-common-dir",
		"HEAD^{commit}",
		"--symbolic-full-name",
		"HEAD",
	]);
	const lines = withoutFinalNewline(stdout).split("\n");
	const [top, common, head, name] = lines;
	// An ambiguous HEAD can omit the ref while a newline in a path restores the line count.
	if (exitCode !== 0 || lines.length !== 4 || !isOid(head) || (name !== "HEAD" && !name.startsWith("refs/"))) {
		return null;
	}
	const [root, commonDir] = await Promise.all([realpath(top), realpath(common)]);
	return { root, commonDir, head, ref: name === "HEAD" ? null : name };
}

/**
 * Read where a checkout is and what it has checked out.
 *
 * @returns {Promise<{root: string, commonDir: string, head: string | null, ref: string | null}>} No head before the first
 *   commit, no ref when HEAD is detached.
 */
async function checkoutState(cwd) {
	const here = await stateInOneCall(cwd);
	const root = here?.root ?? (await toplevel(cwd));
	// The root answers for itself: with core.worktree it can belong to another repository than cwd, or to none.
	const atRoot = root === (await realpath(cwd)) ? here : await stateInOneCall(root);
	if (atRoot?.root === root) {
		return atRoot;
	}
	const [commonDir, head, ref] = await Promise.all([commonDirectory(root), commitId(root, "HEAD"), currentRef(root)]);
	return { root, commonDir, head, ref };
}

async function committedState(cwd) {
	const { head, ...state } = await checkoutState(cwd);
	if (!head) {
		throw new TargetError("NO_COMMITS", "This repository has no commit yet.");
	}
	return { ...state, head };
}

/** Implements the exported `identify`; see targets.d.mts. */
export async function identify(cwd) {
	const { root, commonDir, head, ref } = await committedState(cwd);
	return { root, commonDir, head, branch: ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null };
}

/**
 * Resolve one revision name to a commit without substituting another ref.
 *
 * @param {string} cwd - Repository directory.
 * @param {string} name - A branch, tag, remote-tracking branch, full ref name, commit ID or revision expression.
 * @returns {Promise<{oid: string, ref?: string}>} The commit, and the full ref name when the name denotes a ref.
 */
export async function resolveRevision(cwd, name) {
	if (typeof name !== "string" || !name || /^[-^:]|[\0-\u001f\u007f]|\.\./.test(name)) {
		throw new TargetError("INVALID_REF", "Enter one branch, tag or commit.");
	}
	if (name === "HEAD" || name === "@") {
		const { head, ref } = await committedState(cwd);
		return { oid: head, ...(ref ? { ref } : null) };
	}

	const candidates = name.startsWith("refs/")
		? [name]
		: [`refs/heads/${name}`, `refs/remotes/${name}`, `refs/tags/${name}`, `refs/${name}`];
	const existing = new Set((await gitLine(cwd, ["for-each-ref", "--format=%(refname)"])).split("\n"));
	const matches = [];
	for (const ref of candidates.filter((candidate) => existing.has(candidate))) {
		const oid = await commitId(cwd, ref);
		if (oid) {
			matches.push({ oid, ref });
		}
	}
	const meanings = new Set(matches.map(({ oid }) => oid));
	if (matches.length > 0 && /^[0-9a-f]{4,64}$/i.test(name)) {
		const objects = (await gitLine(cwd, ["rev-parse", `--disambiguate=${name}`])).split("\n").filter(Boolean);
		for (const object of objects) {
			if ((await commitId(cwd, object)) === object) {
				meanings.add(object);
			}
		}
	}
	if (meanings.size > 1) {
		throw new TargetError(
			"AMBIGUOUS_REF",
			`"${name}" names more than one revision (${matches.map(({ ref }) => ref).join(", ")}). Use a full ref name or commit ID.`,
		);
	}
	if (matches[0]) {
		return matches[0];
	}

	const oid = await commitId(cwd, name);
	if (!oid) {
		const similar = [...existing].filter((ref) => ref.startsWith("refs/remotes/") && ref.endsWith(`/${name}`));
		const hint = similar.length > 0 ? ` Did you mean ${similar.map((ref) => ref.slice(13)).join(" or ")}?` : "";
		throw new TargetError("REF_NOT_FOUND", `"${name}" is not a single known commit in this repository.${hint}`);
	}
	// Without --verify, rev-parse would print --end-of-options. The name cannot start with "-" here.
	const symbolic = await tryGit(cwd, ["rev-parse", "--symbolic-full-name", name]);
	const ref = withoutFinalNewline(symbolic.stdout);
	return { oid, ...(symbolic.exitCode === 0 && existing.has(ref) ? { ref } : null) };
}

/** Describe how a local branch differs from its upstream as last fetched, or return undefined. */
export async function upstreamDrift(cwd, ref) {
	if (!ref?.startsWith("refs/heads/")) {
		return undefined;
	}
	const lines = await gitLine(cwd, [
		"for-each-ref",
		"--format=%(refname)%00%(upstream)%00%(upstream:track,nobracket)",
		ref,
	]);
	const [, upstream, track] =
		lines
			.split("\n")
			.map((line) => line.split("\0"))
			.find(([name]) => name === ref) ?? [];
	return track ? `${ref} is ${track} compared with ${upstream}, as last fetched. The local branch is used.` : undefined;
}

/**
 * Find the one merge base of two commits, or refuse when history cannot establish it.
 *
 * @param {string} cwd - Repository directory.
 * @param {string} head - Reviewed commit.
 * @param {string} base - Comparison commit.
 * @returns {Promise<string>} The merge base.
 */
export async function mergeBase(cwd, head, base) {
	const result = await tryGit(cwd, ["merge-base", "--all", head, base]);
	if (result.exitCode > 1) {
		throw gitFailure(["merge-base"], result);
	}
	const bases = result.stdout.toString("utf8").split("\n").filter(Boolean);
	const shallow = (await gitLine(cwd, ["rev-parse", "--is-shallow-repository"])) === "true";
	if (shallow && (await reachesMissingHistory(cwd, [head, base], bases))) {
		throw new TargetError(
			"MISSING_HISTORY",
			"This shallow clone lacks the history needed to find the merge base. Run git fetch --unshallow first.",
		);
	}
	if (bases.length === 0) {
		throw new TargetError("NO_MERGE_BASE", "The two revisions have no common history.");
	}
	if (bases.length > 1) {
		const cli = path.resolve(import.meta.dirname, "../../skills/review/scripts/pi-review.mjs");
		const args = `branch ${head} --base BASE_SHA --dry-run`;
		throw new TargetError(
			"AMBIGUOUS_MERGE_BASE",
			`The revisions have ${bases.length} merge bases (${bases.join(", ")}). Replace BASE_SHA with one of them to preview a branch comparison:\n` +
				`'${cli.replaceAll("'", String.raw`'\''`)}' ${args}\n` +
				`Or, if pi-review is on PATH:\npi-review ${args}`,
		);
	}
	return bases[0];
}

// A commit whose recorded parent is absent hides history, so a better merge base could exist behind it.
async function reachesMissingHistory(cwd, tips, bases) {
	const walked = (await gitLine(cwd, ["rev-list", ...tips, ...bases.map((oid) => `^${oid}`)]))
		.split("\n")
		.filter(Boolean);
	if (walked.length === 0) {
		return false;
	}
	const shallowFile = await gitLine(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "shallow"]);
	const boundary = new Set((await readFile(shallowFile, "utf8")).split("\n"));
	return walked.some((oid) => boundary.has(oid));
}

/**
 * Compare a commit with its first parent, or with the empty tree for a root commit.
 *
 * @param {string} cwd - Repository directory.
 * @param {string} oid - Full commit ID.
 * @returns {Promise<{base: string, parents: string[], title: string}>} The comparison base, recorded parents and subject.
 */
export async function commitComparison(cwd, oid) {
	// The raw object keeps parents that a shallow clone hides, so its boundary is not mistaken for a root commit.
	const header = (await gitRaw(cwd, ["cat-file", "commit", oid])).toString("utf8").split("\n\n", 1)[0];
	const parents = [...header.matchAll(/^parent ([0-9a-f]+)$/gm)].map((match) => match[1]);
	const title = await gitLine(cwd, ["log", "-1", "--no-walk", "--format=%s", oid]);
	if (parents.length === 0) {
		return { base: await gitLine(cwd, ["hash-object", "-t", "tree", "--stdin"], { input: "" }), parents, title };
	}
	if (!(await hasCommit(cwd, parents[0]))) {
		throw new TargetError(
			"MISSING_HISTORY",
			"The parent of this commit is not in this clone. Fetch more history first.",
		);
	}
	return { base: parents[0], parents, title };
}

/**
 * Turn user paths into checked paths relative to the repository root.
 *
 * @param {string} cwd - Directory that relative paths start from.
 * @param {string} root - Canonical checkout root.
 * @param {string} commonDir - Canonical common Git directory.
 * @param {readonly string[]} paths - User paths.
 * @returns {Promise<string[]>} Paths relative to the root; "." is the root.
 */
export async function resolvePaths(cwd, root, commonDir, paths) {
	const start = await realpath(cwd);
	const inside = (parent, child) =>
		child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
	const resolved = new Set();
	for (const input of paths) {
		if (typeof input !== "string" || !input || input.includes("\0")) {
			throw new TargetError("INVALID_PATH", "A path must be a non-empty string.");
		}
		const absolute = path.resolve(start, input);
		const real = await realpath(absolute).catch(() => {
			throw new TargetError("PATH_NOT_FOUND", `"${input}" does not exist.`);
		});
		// Resolve the parent only: a symlink that is itself the target keeps its own name.
		const named = path.join(await realpath(path.dirname(absolute)), path.basename(absolute));
		if (!inside(root, real) || !inside(root, named)) {
			throw new TargetError("PATH_OUTSIDE_REPOSITORY", `"${input}" is outside this checkout.`);
		}
		const inCommonDir = inside(commonDir, real) && !inside(commonDir, root);
		if (inCommonDir || inside(path.join(root, ".git"), real)) {
			throw new TargetError("INVALID_PATH", `"${input}" is inside Git's own directory.`);
		}
		resolved.add(path.relative(root, named).split(path.sep).join("/") || ".");
	}
	return [...resolved];
}

/** Return those of the given root-relative paths that Git ignores. */
export async function ignoredPaths(root, paths) {
	const candidates = paths.filter((item) => item !== ".");
	if (candidates.length === 0) {
		return [];
	}
	const result = await tryGit(root, ["check-ignore", "-z", "--stdin"], {
		input: candidates.map((item) => `${item}\0`).join(""),
	});
	if (result.exitCode > 1) {
		throw gitFailure(["check-ignore"], result);
	}
	return splitNul(result.stdout);
}

/** Paths are latin1 strings, one character per byte, so that names in any encoding survive. */
async function changedEntries(root) {
	const output = await gitRaw(root, [
		"status",
		"--porcelain=v2",
		"-z",
		"--untracked-files=all",
		"--ignore-submodules=none",
		"--no-renames",
		"--no-show-stash",
	]);
	return splitNul(output, "latin1")
		.filter((record) => !record.startsWith("#"))
		.map((record) => {
			const fieldsBeforePath = { 1: 8, u: 10, "?": 1 }[record[0]];
			if (!fieldsBeforePath) {
				throw new TargetError("GIT_FAILED", "git status returned an unknown record.");
			}
			const fields = record.split(" ");
			return { record, file: fields.slice(fieldsBeforePath).join(" "), untracked: record[0] === "?" };
		});
}

// Git reports no change for assume-unchanged (lowercase tag) and skip-worktree (S) entries.
function unwatchedFiles(index) {
	return splitNul(index, "latin1")
		.filter((entry) => /^[a-zS]/.test(entry))
		.map((entry) => entry.slice(entry.indexOf("\t") + 1));
}

const bytePath = (root, file) => Buffer.concat([Buffer.from(root + path.sep), Buffer.from(file, "latin1")]);

async function lstatOrNull(file) {
	return lstat(file).catch((error) => {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") {
			return null;
		}
		throw new TargetError("UNREADABLE_PATH", "A changed file could not be read.");
	});
}

const listIndex = (root) => gitRaw(root, ["ls-files", "-z", "-v", "--stage"]);

/** Implements the exported `inspect`; see targets.d.mts. */
export async function inspect(cwd) {
	const { digest, clean } = await fingerprint(cwd);
	return { snapshot: `v1-${digest}`, clean };
}

/** Implements the exported `snapshot`; see targets.d.mts. */
export async function snapshot(cwd) {
	return (await inspect(cwd)).snapshot;
}

async function fingerprint(cwd) {
	const hash = createHash("sha256");
	const add = (value) => {
		const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, "latin1");
		hash.update(`${bytes.length}:`).update(bytes);
	};
	const { root, commonDir, head, ref } = await checkoutState(cwd);
	// The index last: when a killed preparation is still filling a new worktree, a clean status means a complete index.
	const changes = await changedEntries(root);
	const index = await listIndex(root);
	let clean = changes.length === 0;
	add(head ?? "unborn");
	add(Buffer.from(ref ?? "detached"));
	add(index);
	for (const { record, file, untracked } of changes) {
		const target = bytePath(root, file.replace(/\/$/, ""));
		// Another checkout of this repository, such as a prepared review worktree, is not part of this one.
		if (untracked && file.endsWith("/") && (await isCheckoutOf(target, commonDir))) {
			continue;
		}
		add(record);
		add(await contentDigest(target));
	}
	for (const file of unwatchedFiles(index)) {
		const content = await contentDigest(bytePath(root, file));
		add(content);
		clean &&= content === MISSING;
	}
	return { digest: hash.digest("hex"), clean };
}

/** Implements the exported `changesSince`; see targets.d.mts. */
export async function changesSince(cwd, revision) {
	const { root, commonDir } = await checkoutState(cwd);
	const lists = [
		["diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=none", revision, "--"],
		["ls-files", "-z", "--others", "--exclude-standard"],
	];
	const files = new Set();
	for (const args of lists) {
		for (const file of splitNul(await gitRaw(root, args), "latin1")) {
			files.add(file);
		}
	}
	const changes = new Map();
	for (const file of files) {
		const target = bytePath(root, file.replace(/\/$/, ""));
		if (!file.endsWith("/") || !(await isCheckoutOf(target, commonDir))) {
			changes.set(Buffer.from(file, "latin1").toString("utf8"), await contentDigest(target));
		}
	}
	return changes;
}

async function isCheckoutOf(directory, commonDir) {
	const root = await nestedRoot(directory);
	return root !== null && (await commonDirectory(root)) === commonDir;
}

async function nestedRoot(directory) {
	const real = await realpath(directory.toString("utf8")).catch(() => null);
	if (!real) {
		return null;
	}
	const root = await toplevel(real).catch(() => null);
	return root === real ? real : null;
}

const MISSING = "missing";

async function contentDigest(file) {
	const stats = await lstatOrNull(file);
	if (!stats) {
		return MISSING;
	}
	if (stats.isSymbolicLink()) {
		return `symlink:${(await readlink(file, "buffer")).toString("latin1")}`;
	}
	if (stats.isDirectory()) {
		const nested = await nestedRoot(file);
		return nested ? `repository:${(await fingerprint(nested)).digest}` : "directory";
	}
	if (!stats.isFile()) {
		return "special";
	}
	const hash = createHash("sha256");
	try {
		// Through a file handle, because Bun's createReadStream takes no path as bytes. The stream closes the handle.
		const handle = await open(file);
		for await (const chunk of handle.createReadStream()) {
			hash.update(chunk);
		}
	} catch {
		throw new TargetError("UNREADABLE_PATH", "A changed file could not be read.");
	}
	return `file:${stats.mode & 0o111 ? "x" : "-"}:${hash.digest("hex")}`;
}

/** Implements the exported `assertSafeCheckout`; see targets.d.mts. */
export async function assertSafeCheckout(cwd, revision) {
	const drivers = new Set();
	for (const key of await configKeys(cwd, String.raw`^filter\..*\.(clean|smudge|process)$`)) {
		drivers.add(key.slice("filter.".length, key.lastIndexOf(".")));
	}
	if (drivers.size === 0) {
		return;
	}
	if (revision === undefined) {
		throw new TargetError(
			"UNSAFE_CHECKOUT",
			`Git filters are configured (${[...drivers].join(", ")}) and no revision was given to check whether they apply.`,
		);
	}
	const root = await toplevel(cwd);
	const oid = await commitId(root, revision);
	if (!oid) {
		throw new TargetError("REF_NOT_FOUND", "The revision to check out is not in this repository.");
	}
	const files = await gitRaw(root, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", oid]);
	const attributes = await tryGit(root, ["check-attr", "--source", oid, "--stdin", "-z", "filter"], { input: files });
	if (attributes.exitCode !== 0) {
		throw new TargetError("UNSAFE_CHECKOUT", "Git could not check which filters apply. Git 2.40 or newer is required.");
	}
	const fields = splitNul(attributes.stdout);
	const applied = new Set();
	for (let index = 2; index < fields.length; index += 3) {
		if (drivers.has(fields[index])) {
			applied.add(fields[index]);
		}
	}
	if (applied.size > 0) {
		throw new TargetError(
			"UNSAFE_CHECKOUT",
			`Checking out this revision would run configured Git filters (${[...applied].join(", ")}). Prepare this checkout yourself.`,
		);
	}
}

/** The URL that Git contacts for a remote, or an empty string when there is no such remote. */
const remoteUrl = async (cwd, name) => withoutFinalNewline((await tryGit(cwd, ["remote", "get-url", name])).stdout);

/** List remotes with the URL that Git contacts and the URL as configured. */
export async function listRemotes(cwd) {
	const names = (await gitLine(cwd, ["remote"])).split("\n").filter(Boolean);
	return Promise.all(
		names.map(async (name) => {
			const [effective, configured, selected] = await Promise.all([
				remoteUrl(cwd, name),
				tryGit(cwd, ["config", "-z", "--get-all", `remote.${name}.url`]),
				tryGit(cwd, ["config", "--get", `remote.${name}.gh-resolved`]),
			]);
			return {
				name,
				urls: [effective, splitNul(configured.stdout)[0] ?? ""],
				ghResolved: withoutFinalNewline(selected.stdout) || undefined,
			};
		}),
	);
}

/** Require a full ref name that Git accepts, so that remote data cannot form another refspec. */
async function assertRefName(cwd, ref) {
	if ((await tryGit(cwd, ["check-ref-format", ref])).exitCode !== 0) {
		throw new TargetError("INVALID_REF", "The remote reported an invalid ref name.");
	}
}

/**
 * Read the current commit of exact remote refs without changing the repository.
 *
 * @param {string} cwd - Repository directory.
 * @param {string} source - Remote name or URL.
 * @param {readonly string[]} refs - Full remote ref names.
 * @returns {Promise<Map<string, string>>} IDs by ref name; a missing ref has no entry.
 */
export async function remoteRefs(cwd, source, refs) {
	for (const ref of refs) {
		await assertRefName(cwd, ref);
	}
	const result = await tryGit(cwd, ["ls-remote", "--quiet", "--end-of-options", source, ...refs], {
		timeoutMs: PROBE_TIMEOUT_MS,
	});
	if (result.exitCode !== 0) {
		throw new TargetError("REMOTE_UNAVAILABLE", "Git could not read the remote repository.");
	}
	const found = result.stdout
		.toString("utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split("\t"));
	return new Map(found.filter(([, ref]) => refs.includes(ref)).map(([oid, ref]) => [ref, oid]));
}

/** Compare a fetched commit with the expected one and with an earlier pin, and return how to pin it. */
async function checkFetched(cwd, { oid: expected, final, incoming }) {
	const oid = await commitId(cwd, incoming);
	if (!oid || (expected && oid !== expected)) {
		throw new TargetError("REVISION_CHANGED", "The target changed while it was being fetched. Try again.");
	}
	const existing = await commitId(cwd, final);
	if (existing && existing !== oid) {
		throw new TargetError("REVISION_CHANGED", "This job is already pinned to another revision. Prepare a new job.");
	}
	return { oid, command: existing ? `verify ${final} ${oid}\n` : `create ${final} ${oid}\n` };
}

/**
 * Fetch exact remote refs and pin them below refs/pi-review/<jobId>/ in one transaction.
 *
 * @param {string} cwd - Repository directory.
 * @param {{source: string, url?: string}} from - Remote name or URL. For a name, also the URL that Git contacted for it
 *   when the repository was chosen: the fetch is refused when that has changed.
 * @param {string} jobId - Validated job ID.
 * @param {string} nonce - Unique ref component for this attempt.
 * @param {Readonly<Record<string, {ref: string, oid?: string}>>} wanted - Remote ref by pin name, with the commit that it
 *   must have when that is known.
 * @returns {Promise<Record<string, string>>} The pinned commit by pin name.
 */
export async function pinRemoteRefs(cwd, { source, url }, jobId, nonce, wanted) {
	const prefix = `refs/pi-review/${jobId}`;
	const pins = Object.entries(wanted).map(([name, { ref, oid }]) => ({
		name,
		ref,
		oid,
		final: `${prefix}/${name}`,
		incoming: `${prefix}/incoming-${nonce}/${name}`,
	}));
	for (const { ref } of pins) {
		await assertRefName(cwd, ref);
	}
	try {
		const args = [
			"fetch",
			"--quiet",
			"--atomic",
			"--no-tags",
			"--no-prune",
			"--no-prune-tags",
			"--no-write-fetch-head",
			"--no-recurse-submodules",
			"--no-auto-maintenance",
			"--no-write-commit-graph",
			"--refmap=",
			"--end-of-options",
			source,
			...pins.map(({ ref, incoming }) => `${ref}:${incoming}`),
		];
		await inTurn(await commonDirectory(cwd), "git fetch", async (onExit) => {
			// The remote can have been changed during the wait. Its commits would then not belong to what was read from GitHub.
			if (url !== undefined && (await remoteUrl(cwd, source)) !== url) {
				throw new TargetError(
					"REMOTE_CHANGED",
					`The URL of the remote ${source} changed while this review was prepared. Try again.`,
				);
			}
			const fetched = await tryGit(cwd, args, { lazyFetch: true, onExit });
			if (fetched.exitCode !== 0) {
				throw new TargetError("FETCH_FAILED", "Git could not fetch the target from the remote repository.");
			}
		});
		let transaction = "";
		/** @type {Record<string, string>} */
		const pinned = {};
		for (const pin of pins) {
			const { oid, command } = await checkFetched(cwd, pin);
			pinned[pin.name] = oid;
			transaction += command;
		}
		await gitRaw(cwd, ["update-ref", "--stdin"], { input: transaction });
		return pinned;
	} finally {
		const deletions = [];
		for (const { incoming } of pins) {
			const oid = await commitId(cwd, incoming);
			if (oid) {
				deletions.push(`delete ${incoming} ${oid}\n`);
			}
		}
		if (deletions.length > 0) {
			await gitRaw(cwd, ["update-ref", "--stdin"], { input: deletions.join("") });
		}
	}
}
