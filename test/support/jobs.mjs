import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The user's own Git configuration must not change the results.
for (const name of Object.keys(process.env)) {
	if (name.startsWith("GIT_")) {
		delete process.env[name];
	}
}
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

const worker = fileURLToPath(new URL("./jobs-worker.mjs", import.meta.url));
export const selection = { modelSource: "pi", thinkingSource: "pi", strictThinking: false };
export const options = { selection };

export const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

export async function makeRepository(root) {
	await mkdir(root, { recursive: true });
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Test");
	git(root, "config", "user.email", "test@example.invalid");
	await writeFile(join(root, "a.txt"), "one\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "one");
	git(root, "switch", "-qc", "feature");
	await writeFile(join(root, "a.txt"), "two\n");
	git(root, "commit", "-qam", "two");
	git(root, "switch", "-q", "main");
}

/** A repository with a "feature" branch, and an agent directory of its own. Paths have spaces and non-ASCII letters. */
export async function setup(t) {
	const base = await realpath(await mkdtemp(join(tmpdir(), "pi review jöbs ")));
	const before = process.env.PI_CODING_AGENT_DIR;
	const previousHome = process.env.HOME;
	process.env.HOME = base;
	const agentDir = join(base, "agent dir");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(async () => {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}
		if (before === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = before;
		}
		await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});
	const repo = join(base, "my repo");
	await makeRepository(repo);
	return { base, agentDir, repo, feature: { kind: "branch", ref: "feature", base: "main" } };
}

/** Everything in the user's checkout that a review must leave alone. */
export const stateOf = (repo) => [
	git(repo, "status", "--porcelain=v2", "--branch"),
	git(repo, "diff"),
	git(repo, "diff", "--cached"),
];

export const linkedWorktrees = (repo) =>
	Array.from(git(repo, "worktree", "list", "--porcelain").matchAll(/^worktree (.+)/gm), ([, path]) => path).slice(1);

export function runWorker(
	operation,
	{ stop, agentDir = process.env.PI_CODING_AGENT_DIR, home = process.env.HOME, onSpawn } = {},
) {
	const env = { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir };
	return new Promise((resolve) => {
		const args = [worker, JSON.stringify(operation), ...(stop ? [String(stop)] : [])];
		const child = execFile(process.execPath, args, { env }, (error, stdout) =>
			resolve(stdout ? JSON.parse(stdout) : { killed: error?.signal }),
		);
		onSpawn?.(child);
	});
}
