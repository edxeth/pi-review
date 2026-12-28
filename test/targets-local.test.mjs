import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { run } from "../src/targets/process.mjs";
import {
	assertSafeCheckout,
	checkFreshness,
	checkTarget,
	git,
	identify,
	inspect,
	listTargets,
	resolveTarget,
	snapshot,
} from "../src/targets/targets.mjs";
import { commit, newPath, newRepo, sandbox, sh, tripwire, write } from "./support/target-repos.mjs";

const job = { jobId: "job-1" };
const code = (expected) => (error) => {
	assert.equal(error.code, expected, error.stack);
	return true;
};

test("identify finds the checkout from a nested directory of a linked worktree", async () => {
	const root = newRepo();
	const linked = newPath("linked");
	sh(root, "worktree", "add", "-q", "-b", "topic", linked);
	mkdirSync(path.join(linked, "deep/er"), { recursive: true });
	const head = sh(root, "rev-parse", "HEAD");
	assert.deepEqual(await identify(path.join(linked, "deep/er")), {
		root: linked,
		commonDir: path.join(root, ".git"),
		head,
		branch: "topic",
	});
	sh(linked, "checkout", "-q", "--detach");
	assert.equal((await identify(linked)).branch, null);
});

test("identify names the reason when there is no checkout to review", async () => {
	const outside = newPath("plain");
	mkdirSync(outside);
	await assert.rejects(identify(outside), code("NOT_A_REPOSITORY"));
	await assert.rejects(identify(path.join(outside, "missing")), code("INVALID_CWD"));
	sh(outside, "init", "-q");
	await assert.rejects(identify(outside), code("NO_COMMITS"));
	await assert.rejects(identify(path.join(outside, ".git")), code("NOT_A_CHECKOUT"));
});

test("a branch is compared from its merge base with the named base, and base drift is disclosed", async () => {
	const upstream = newRepo("upstream");
	const fork = sh(upstream, "rev-parse", "HEAD");
	const root = newPath("clone");
	sh(sandbox, "clone", "-q", upstream, root);
	const remoteOnly = commit(upstream, { "remote.txt": "x" });
	sh(root, "fetch", "-q");
	sh(root, "checkout", "-q", "-b", "topic");
	const head = commit(root, { "topic.txt": "x" });
	sh(root, "checkout", "-q", "main");

	const target = await resolveTarget(root, { kind: "branch", ref: "topic", base: "main" }, job);
	assert.deepEqual([target.head, target.base, target.mergeBase], [head, fork, fork]);
	assert.match(target.notices.join(), /refs\/heads\/main is behind 1/);
	assert.equal(
		(await resolveTarget(root, { kind: "branch", ref: "topic", base: "origin/main" }, job)).base,
		remoteOnly,
	);
	await assert.rejects(resolveTarget(root, { kind: "branch", base: "origin/main" }, job), code("NO_CHANGES"));
	sh(root, "reset", "-q", "--hard", "origin/main");
	commit(root, { "unpushed.txt": "x" });
	const ahead = await resolveTarget(root, { kind: "branch", ref: "topic", base: "main" }, job);
	assert.deepEqual(ahead.notices, [], "unpushed commits are normal");
});

test("a branch target taken from HEAD goes stale when that branch moves, also when checked from another worktree", async () => {
	const root = newRepo();
	sh(root, "checkout", "-q", "-b", "topic");
	const head = commit(root, { "a.txt": "a" });
	const target = await resolveTarget(root, { kind: "branch", base: "main" }, job);
	const isolated = newPath("isolated");
	sh(root, "worktree", "add", "-q", "--detach", isolated, head);
	assert.equal(await checkFreshness(isolated, target), "current");
	commit(root, { "a.txt": "b" });
	assert.equal(await checkFreshness(isolated, target), "stale");
	sh(root, "reset", "-q", "--hard", head);
	sh(root, "branch", "-f", "main", head);
	assert.equal(await checkFreshness(isolated, target), "stale", "the base moved");
	assert.equal(await checkTarget(isolated, target), "base-moved");
	assert.equal(await checkFreshness(newRepo("other"), target), "unknown");
});

test("a name with two meanings is refused, and a full ref name selects one", async () => {
	const root = newRepo();
	const first = sh(root, "rev-parse", "HEAD");
	sh(root, "tag", "v1");
	sh(root, "checkout", "-q", "-b", "v1");
	commit(root, { "a.txt": "a" });
	sh(root, "update-ref", `refs/heads/${first.slice(0, 7)}`, "HEAD");
	await assert.rejects(resolveTarget(root, { kind: "commit", ref: "v1" }, job), code("AMBIGUOUS_REF"));
	await assert.rejects(resolveTarget(root, { kind: "commit", ref: first.slice(0, 7) }, job), code("AMBIGUOUS_REF"));
	assert.equal((await resolveTarget(root, { kind: "commit", ref: "refs/tags/v1" }, job)).head, first);
});

test("revision names that are options, ranges, paths or searches are refused", async () => {
	const root = newRepo();
	for (const ref of ["--all", "main..main", "^main", ":/first", "main:file.txt", "", "main\nmain", "missing"]) {
		await assert.rejects(
			resolveTarget(root, { kind: "commit", ref }, job),
			(error) => /^(INVALID_REF|REF_NOT_FOUND)$/.test(error.code),
			ref,
		);
	}
});

test("an upstream expression is pinned to the ref that it names", async () => {
	const upstream = newRepo("upstream");
	const root = newPath("clone");
	sh(sandbox, "clone", "-q", upstream, root);
	commit(root, { "a.txt": "a" });
	assert.equal(
		(await resolveTarget(root, { kind: "branch", base: "@{upstream}" }, job)).baseRef,
		"refs/remotes/origin/main",
	);
});

test("a commit is compared with its first parent, and a root commit with the empty tree", async () => {
	const root = newRepo();
	const first = sh(root, "rev-parse", "HEAD");
	sh(root, "checkout", "-q", "-b", "side");
	const side = commit(root, { "side.txt": "s" });
	sh(root, "checkout", "-q", "main");
	const main = commit(root, { "main.txt": "m" });
	sh(root, "merge", "-q", "--no-ff", "-m", "merge side", "side");
	const merge = await resolveTarget(root, { kind: "commit", ref: "HEAD" }, job);
	assert.deepEqual([merge.base, merge.parents, merge.title], [main, [main, side], "merge side"]);
	assert.equal(sh(root, "diff", "--name-only", merge.base, merge.head), "side.txt");
	const initial = await resolveTarget(root, { kind: "commit", ref: first }, job);
	assert.deepEqual(initial.parents, []);
	assert.equal(sh(root, "diff", "--name-only", initial.base, initial.head), "file.txt");
	assert.equal(await checkFreshness(root, merge), "current");
});

test("missing or ambiguous history is refused instead of guessed", async () => {
	const root = newRepo();
	commit(root, { "b.txt": "b" });
	sh(root, "checkout", "-q", "-b", "topic");
	commit(root, { "t.txt": "t" });
	const shallow = newPath("shallow");
	sh(sandbox, "clone", "-q", "--depth=1", "--no-single-branch", `file://${root}`, shallow);
	await assert.rejects(resolveTarget(shallow, { kind: "commit", ref: "origin/main" }, job), code("MISSING_HISTORY"));
	await assert.rejects(resolveTarget(shallow, { kind: "branch", base: "origin/main" }, job), code("MISSING_HISTORY"));

	sh(root, "checkout", "-q", "main");
	commit(root, { "m.txt": "m" });
	sh(root, "branch", "old-main");
	sh(root, "merge", "-q", "--no-ff", "-m", "x", "topic");
	sh(root, "checkout", "-q", "topic");
	sh(root, "merge", "-q", "--no-ff", "-m", "y", "old-main");
	await assert.rejects(resolveTarget(root, { kind: "branch", base: "main" }, job), code("AMBIGUOUS_MERGE_BASE"));

	sh(root, "checkout", "-q", "--orphan", "unrelated");
	commit(root, {}, "unrelated");
	await assert.rejects(resolveTarget(root, { kind: "branch", base: "main" }, job), code("NO_MERGE_BASE"));
});

test("the snapshot changes with every kind of local drift, returns with the old state, and leaves the index file alone", async () => {
	const library = newRepo("library");
	const root = newRepo();
	sh(root, "submodule", "--quiet", "add", library, "sub");
	write(root, { "hidden.txt": "h", ".gitignore": "ignored\n" });
	commit(root, {}, "setup");
	sh(root, "update-index", "--assume-unchanged", "hidden.txt");
	write(root, { "untracked.txt": "u", ignored: "i" });
	mkdirSync(path.join(root, "nested"));
	sh(path.join(root, "nested"), "init", "-q");
	commit(path.join(root, "nested"), { "n.txt": "n" });
	const clean = await snapshot(root);
	assert.equal(await snapshot(path.join(root, "sub/..")), clean);

	const edit = (name, before, after) => [() => write(root, { [name]: after }), () => write(root, { [name]: before })];
	const drifts = {
		"tracked file": edit("file.txt", "one\n", "two\n"),
		"untracked file": edit("untracked.txt", "u", "v"),
		"new untracked file": [() => write(root, { "new.txt": "" }), () => unlinkSync(path.join(root, "new.txt"))],
		"file marked assume-unchanged": edit("hidden.txt", "h", "i"),
		"file in a submodule": edit("sub/file.txt", "one\n", "two\n"),
		"file in a nested repository": edit("nested/n.txt", "n", "o"),
		"executable bit": [
			() => chmodSync(path.join(root, "file.txt"), 0o755),
			() => chmodSync(path.join(root, "file.txt"), 0o644),
		],
		"intent to add": [
			() => sh(root, "add", "-N", "untracked.txt"),
			() => sh(root, "rm", "-q", "--cached", "untracked.txt"),
		],
		"staged file": [() => sh(root, "add", "untracked.txt"), () => sh(root, "rm", "-q", "--cached", "untracked.txt")],
		branch: [() => sh(root, "checkout", "-q", "-b", "elsewhere"), () => sh(root, "checkout", "-q", "main")],
	};
	// Plain git status would rewrite the index after a file was only touched.
	utimesSync(path.join(root, "file.txt"), 1, 1);
	const touched = readFileSync(path.join(root, ".git/index"));
	assert.equal(await snapshot(root), clean);
	assert.deepEqual(readFileSync(path.join(root, ".git/index")), touched);

	const seen = new Set([clean]);
	for (const [name, [change, restore]] of Object.entries(drifts)) {
		change();
		const changed = await snapshot(root);
		assert.ok(!seen.has(changed), `${name} was not detected`);
		seen.add(changed);
		restore();
		assert.equal(await snapshot(root), clean, `${name} was not restored`);
	}

	// A second edit of a file that is already changed shows no difference in git status.
	write(root, { "file.txt": "two\n" });
	const once = await snapshot(root);
	write(root, { "file.txt": "six\n" });
	assert.notEqual(await snapshot(root), once);
});

test("the snapshot covers file names that are not UTF-8", { skip: process.platform !== "linux" }, async () => {
	const root = newRepo();
	const file = Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0x66, 0xff, 0x0a])]);
	writeFileSync(file, "a");
	const before = await snapshot(root);
	writeFileSync(file, "b");
	assert.notEqual(await snapshot(root), before);
});

test("a review worktree prepared inside the checkout does not change its snapshot", async () => {
	const root = newRepo();
	const before = await snapshot(root);
	sh(root, "worktree", "add", "-q", "--detach", path.join(root, "reviews/one"));
	assert.equal(await snapshot(root), before);
});

// One Git call answers where a checkout is and what it has checked out. In these cases its output cannot be read by line.
test("a checkout is identified when its path has a line break or another ref is called HEAD", async () => {
	const broken = `${newPath("line")}\nbreak`;
	mkdirSync(broken);
	sh(broken, "init", "-q", "-b", "main");
	const first = commit(broken, { "file.txt": "one\n" });
	assert.deepEqual(await identify(broken), {
		root: broken,
		commonDir: path.join(broken, ".git"),
		head: first,
		branch: "main",
	});

	const root = newRepo();
	const old = sh(root, "rev-parse", "HEAD");
	const head = commit(root, { "file.txt": "two\n" });
	const linked = `${newPath("linked")}\nbreak`;
	sh(root, "worktree", "add", "-q", "-b", "side", linked);
	sh(root, "update-ref", "refs/heads/HEAD", old);
	assert.deepEqual(await identify(root), { root, commonDir: path.join(root, ".git"), head, branch: "main" });

	// Both at once give as many lines as an ordinary checkout.
	assert.deepEqual(await identify(linked), { root: linked, commonDir: path.join(root, ".git"), head, branch: "side" });
});

test("an ambiguous HEAD cannot turn part of the Git directory into the checkout commit", async () => {
	const root = newPath("checkout");
	const prefix = newPath("git");
	const commonDir = `${prefix}\n${"a".repeat(40)}`;
	mkdirSync(root);
	mkdirSync(prefix);
	sh(root, "init", "-q", "--separate-git-dir", commonDir);
	const head = commit(root, { "file.txt": "one\n" });
	sh(root, "update-ref", "refs/heads/HEAD", head);

	assert.deepEqual(await identify(root), { root, commonDir, head, branch: "main" });
});

test("a checkout that core.worktree names is described by its own repository", async () => {
	const outer = newRepo();
	const inner = path.join(outer, "inner");
	mkdirSync(inner);
	sh(inner, "init", "-q", "-b", "other");
	commit(inner, { "file.txt": "inner\n" });
	sh(inner, "config", "core.worktree", outer);
	const expected = {
		root: outer,
		commonDir: path.join(outer, ".git"),
		head: sh(outer, "rev-parse", "HEAD"),
		branch: "main",
	};
	assert.deepEqual(await identify(inner), expected);

	const plain = newPath("plain");
	mkdirSync(plain);
	sh(inner, "config", "core.worktree", plain);
	await assert.rejects(identify(inner), code("NOT_A_REPOSITORY"));
});

test("a checkout with staged, untracked or hidden changes is not clean", async () => {
	const root = newRepo();
	const isClean = async (cwd) => (await inspect(cwd)).clean;
	assert.equal(await isClean(root), true);
	write(root, { "new.txt": "n" });
	assert.equal(await isClean(root), false);
	sh(root, "add", "new.txt");
	assert.equal(await isClean(root), false);
	sh(root, "commit", "-q", "-m", "new");
	assert.equal(await isClean(root), true);
	sh(root, "update-index", "--assume-unchanged", "new.txt");
	write(root, { "new.txt": "hidden edit" });
	assert.equal(await isClean(root), false);
});

test("an uncommitted target needs changes and goes stale when they drift", async () => {
	const root = newRepo();
	await assert.rejects(resolveTarget(root, { kind: "uncommitted" }, job), code("NO_CHANGES"));
	write(root, { "file.txt": "two\n" });
	const target = await resolveTarget(root, { kind: "uncommitted" }, job);
	assert.equal(await checkFreshness(root, target), "current");
	write(root, { "file.txt": "six\n" });
	assert.equal(await checkFreshness(root, target), "stale");
});

test("folder paths start at the working directory and must stay in the checkout", async () => {
	const root = newRepo();
	write(root, { "src/lib/a.js": "a", "docs/b.md": "b", ".gitignore": "secret\n", secret: "s" });
	symlinkSync(sandbox, path.join(root, "escape"));
	const cwd = path.join(root, "src");
	const target = await resolveTarget(
		cwd,
		{ kind: "folder", paths: ["lib", "../docs/", path.join(root, "src/lib"), "..", "../secret"] },
		job,
	);
	assert.deepEqual(target.paths, ["src/lib", "docs", ".", "secret"]);
	assert.deepEqual(target.notices, []);
	for (const [input, expected] of [
		["../..", "PATH_OUTSIDE_REPOSITORY"],
		["../escape", "PATH_OUTSIDE_REPOSITORY"],
		["../escape/gitconfig", "PATH_OUTSIDE_REPOSITORY"],
		["../.git/config", "INVALID_PATH"],
		["missing", "PATH_NOT_FOUND"],
	]) {
		await assert.rejects(resolveTarget(cwd, { kind: "folder", paths: [input] }, job), code(expected), input);
	}
});

test("a request field that would be ignored is refused", async () => {
	const root = newRepo();
	for (const request of [
		{ kind: "commit", ref: "HEAD", base: "main" },
		{ kind: "pr", ref: "1", base: "main" },
		{ kind: "branch", ref: "main" },
		{ kind: "uncommitted", paths: ["src"] },
		{ kind: "folder", paths: [] },
		{ kind: "branch", base: "main", repo: "a/b" },
	]) {
		await assert.rejects(resolveTarget(root, request, job), code("INVALID_REQUEST"), JSON.stringify(request));
	}
	await assert.rejects(resolveTarget(root, { kind: "toString" }, job), code("INVALID_KIND"));
	await assert.rejects(resolveTarget(root, { kind: "commit", ref: "HEAD" }, { jobId: "../x" }), code("INVALID_JOB_ID"));
});

test("branches and commits are listed with references that resolve", async () => {
	const root = newRepo();
	const first = sh(root, "rev-parse", "HEAD");
	const second = commit(root, { "a.txt": "a" }, "second");
	sh(root, "branch", "topic", first);
	sh(root, "update-ref", "refs/remotes/origin/main", first);
	sh(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
	const branches = await listTargets(root, "branch");
	assert.deepEqual(
		branches.map(({ ref, head }) => [ref, head]).sort(([a], [b]) => a.localeCompare(b)),
		[
			["refs/heads/main", second],
			["refs/heads/topic", first],
			["refs/remotes/origin/main", first],
		],
	);
	assert.deepEqual(
		(await listTargets(root, "commit")).map(({ ref, title }) => [ref, title]),
		[
			[second, "second"],
			[first, "first"],
		],
	);
	assert.equal((await listTargets(root, "commit", { limit: 1 })).length, 1);
});

test("git runs no configured hook, file system monitor or diff program", async () => {
	const root = newRepo();
	const { file, log } = tripwire("ran");
	writeFileSync(path.join(root, ".git/hooks/post-checkout"), readFileSync(file), { mode: 0o755 });
	sh(root, "config", "hook.odd=na.me.event", "post-checkout");
	sh(root, "config", "hook.odd=na.me.command", file);
	const control = newPath("control");
	sh(root, "worktree", "add", "-q", "--detach", control);
	assert.ok(existsSync(log), "the hooks run with plain Git");
	rmSync(log);

	await git(root, ["worktree", "add", "-q", "--detach", newPath("prepared")]);
	sh(root, "config", "core.fsmonitor", file);
	sh(root, "config", "diff.external", file);
	sh(root, "config", "diff.evil.textconv", file);
	write(root, { "file.txt": "two\n", ".gitattributes": "*.txt diff=evil\n" });
	assert.match(await git(root, ["diff"]), /^\+two$/m);
	await snapshot(root);
	assert.equal(existsSync(log), false);
	await assert.rejects(git(root, ["-c", "core.hooksPath=hooks", "status"]), code("INVALID_ARGUMENT"));
});

test("a git program inside the repository is not used through a relative PATH entry", async () => {
	const root = newRepo();
	const { file, log } = tripwire("ran");
	writeFileSync(path.join(root, "git"), readFileSync(file), { mode: 0o755 });
	const original = process.env.PATH;
	process.env.PATH = `.:${original}`;
	try {
		await identify(root);
	} finally {
		process.env.PATH = original;
	}
	assert.equal(existsSync(log), false);
});

test("a Git version that would ignore the safe configuration is refused", async () => {
	const root = newRepo();
	const bin = newPath("bin");
	mkdirSync(bin);
	writeFileSync(path.join(bin, "git"), "#!/bin/sh\necho git version 2.30.2\n", { mode: 0o755 });
	const original = process.env.PATH;
	process.env.PATH = bin;
	try {
		await assert.rejects(git(root, ["status"]), code("GIT_TOO_OLD"));
	} finally {
		process.env.PATH = original;
	}
});

test("Git variables inherited from a calling hook do not redirect commands to another repository", async () => {
	const root = newRepo();
	process.env.GIT_DIR = path.join(newRepo("other"), ".git");
	try {
		assert.equal((await identify(root)).commonDir, path.join(root, ".git"));
	} finally {
		delete process.env.GIT_DIR;
	}
});

test("a checkout is refused only when a configured filter applies to its revision", async () => {
	const root = newRepo();
	const plain = sh(root, "rev-parse", "HEAD");
	sh(root, "checkout", "-q", "-b", "topic");
	const filtered = commit(root, { "assets/.gitattributes": "*.bin filter=big\n", "assets/a b.bin": "x" });
	sh(root, "checkout", "-q", "main");
	await assertSafeCheckout(root);
	await assertSafeCheckout(root, filtered);
	sh(root, "config", "filter.big.smudge", "cat");
	await assertSafeCheckout(root, plain);
	await assert.rejects(assertSafeCheckout(root, filtered), code("UNSAFE_CHECKOUT"));
	await assert.rejects(assertSafeCheckout(root), code("UNSAFE_CHECKOUT"));
	write(root, { ".git/info/attributes": "file.txt filter=big\n" });
	await assert.rejects(assertSafeCheckout(root, plain), code("UNSAFE_CHECKOUT"));
});

test("a program that hangs is stopped with its children", async () => {
	const pidFile = newPath("pid");
	// Reap sleep before the shell exits. Otherwise an orphan can remain a zombie
	// until the runner's init process reaps it, and kill(pid, 0) still succeeds.
	const script = `trap 'wait "$child"; exit' TERM; sleep 60 & child=$!; echo "$child" > "$1"; wait "$child"`;
	await assert.rejects(
		run("sh", ["-c", script, "fixture", pidFile], { cwd: sandbox, env: process.env, timeoutMs: 500 }),
		code("TIMEOUT"),
	);
	const pid = Number(readFileSync(pidFile, "utf8"));
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
