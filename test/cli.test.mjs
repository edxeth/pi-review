import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFile, execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync, existsSync } from "node:fs";
import { commit, fakeGitHub, newPath, newRepo, sandbox, sh } from "./support/target-repos.mjs";

let hasGh = true;
try {
	execFileSync("gh", ["--version"]);
} catch {
	hasGh = false;
}

/** A clone of github.com/acme/scoped with pull request 7 and issue 42, and a CLI that reaches both through a local gh. */
async function tracker() {
	const github = await fakeGitHub();
	const server = newRepo("server");
	const base = sh(server, "rev-parse", "HEAD");
	const url = "https://github.com/acme/scoped";
	const api = "github.com/repos/acme/scoped";
	const push = (content) => {
		sh(server, "checkout", "-q", "topic");
		const head = commit(server, { "topic.txt": content });
		sh(server, "checkout", "-q", "main");
		sh(server, "update-ref", "refs/pull/7/head", head);
		github.routes.set(api + "/pulls/7", {
			number: 7,
			title: "Add topic",
			body: "Why",
			state: "open",
			merged: false,
			draft: false,
			html_url: url + "/pull/7",
			head: { sha: head, ref: "topic", label: "acme:topic" },
			base: { sha: base, ref: "main" },
		});
		return head;
	};
	sh(server, "branch", "topic");
	github.routes.set(api, { full_name: "acme/scoped", default_branch: "main", fork: false });
	github.routes.set(api + "/issues/7", { number: 7, pull_request: {} });
	github.routes.set(api + "/issues/42", {
		number: 42,
		title: "Crash",
		body: "It fails",
		state: "open",
		comments: 0,
		html_url: url + "/issues/42",
		user: { login: "ann" },
		author_association: "NONE",
		created_at: "2026-01-02T03:04:05Z",
	});
	github.routes.set(api + "/issues/42/timeline?per_page=100", { pages: [[]] });
	const cwd = newPath("clone");
	sh(sandbox, "clone", "-q", "--single-branch", "--branch", "main", server, cwd);
	sh(cwd, "remote", "set-url", "origin", url + ".git");
	sh(cwd, "config", "url." + server + ".insteadOf", url + ".git");
	const agent = newPath("agent");
	mkdirSync(agent);
	const env = { ...process.env, PI_CODING_AGENT_DIR: agent };
	const script = fileURLToPath(new URL("../skills/review/scripts/review.mjs", import.meta.url));
	// Asynchronous, because this process also serves the tracker.
	const run = (...args) =>
		new Promise((resolve) => {
			execFile(process.execPath, [script, ...args], { cwd, env }, (error, stdout, stderr) => {
				assert.ok(stdout, stderr);
				resolve({ exit: error ? error.code : 0, stdout, ...JSON.parse(stdout) });
			});
		});
	/** Move a prepared job through these phases in another process, as Pi does. */
	const advance = ({ id }, ...phases) => {
		const jobs = new URL("../src/jobs/jobs.mjs", import.meta.url).href;
		const code = `import { writeStatus } from ${JSON.stringify(jobs)};
			for (const phase of ${JSON.stringify(phases)}) await writeStatus({ id: ${JSON.stringify(id)} }, phase);`;
		execFileSync(process.execPath, ["--input-type=module", "-e", code], { env });
	};
	const complete = (item, answer) => {
		const { id, jobFile, head, base } = item;
		const result = { schema: 1, id, attempt: 1, head, base, answer };
		writeFileSync(join(jobFile, "..", "result-1.json"), JSON.stringify(result), { mode: 0o600 });
		advance(item, "accepted", "active", "completed");
	};
	return { cwd, agent, url, push, run, advance, complete };
}

function cli(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-review cli "));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "repo");
	mkdirSync(cwd);
	symlinkSync(fileURLToPath(new URL("../skills/review/", import.meta.url)), join(root, "skill"), "dir");
	const agent = join(root, "agent");
	const git = (...args) =>
		execFileSync(
			"git",
			[
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.invalid",
				"-c",
				"commit.gpgsign=false",
				"-c",
				"core.hooksPath=/dev/null",
				...args,
			],
			{ cwd, encoding: "utf8" },
		).trim();
	git("init", "-q", "-b", "main");
	writeFileSync(join(cwd, "example"), "1");
	git("add", ".");
	git("commit", "-qm", "Initial");
	const base = git("rev-parse", "HEAD");
	git("switch", "-q", "-c", "feature");
	writeFileSync(join(cwd, "example"), "2");
	git("commit", "-qam", "Second");
	const head = git("rev-parse", "HEAD");
	git("switch", "-q", "main");
	const run = (...args) => {
		const { stdout, status, stderr } = spawnSync(join(root, "skill", "scripts", "review.mjs"), ["--json", ...args], {
			cwd,
			encoding: "utf8",
			env: { ...process.env, PI_SESSION_ID: undefined, PI_CODING_AGENT_DIR: agent, HOME: root },
		});
		assert.ok(stdout, stderr);
		const data = JSON.parse(stdout);
		assert.equal(data.schema, 1);
		return { status, ...data };
	};
	return { root, cwd, git, base, head, run };
}

test("symlinked CLI dry run compares the requested source with its explicit base without touching files or refs", (t) => {
	const { git, base, head, run, root } = cli(t);
	const refs = git("show-ref");
	const { items, status } = run("branch", "feature", "--base", "main", "--dry-run");
	assert.equal(status, 0, JSON.stringify(items));
	assert.equal(items[0].head, head);
	assert.equal(items[0].base, base);
	assert.equal(items[0].mergeBase, base);
	assert.equal(git("show-ref"), refs);
	assert.equal(git("branch", "--show-current"), "main");
	assert.equal(existsSync(join(root, "agent")), false);
});
test("wait observes the prepared job without starting it or assuming a notification host", (t) => {
	const { run } = cli(t);
	const { jobFile, id } = run("commit", "HEAD", "--prepare").items[0];
	const check = run("wait", jobFile, "--timeout", "0");
	assert.equal(check.status, 0, JSON.stringify(check.error));
	assert.equal(check.reason, "timeout");
	assert.deepEqual(check.events, []);
	assert.equal(check.pending[0].id, id);
	assert.equal(check.pending[0].phase, "prepared");
	assert.equal(run("wait", jobFile, "--notify").notifies, false);
	assert.equal(run("status", jobFile).status.phase, "prepared");
});

test(
	"wait returns the ready job without its report, then skips that event on the next wait",
	{ skip: hasGh ? false : "gh is not installed" },
	async () => {
		const { run, push, complete } = await tracker();
		push("topic");
		const { items } = await run("issue", "42", "--prepare", "--json");
		const other = (await run("pr", "7", "--prepare", "--json")).items[0];
		assert.equal(items[0].phase, "prepared", JSON.stringify(items[0].error));
		assert.equal(other.phase, "prepared", JSON.stringify(other.error));
		complete(other, "PRIVATE answer");
		const args = ["wait", items[0].jobFile, other.jobFile, "--timeout", "0"];
		const first = await run(...args);
		assert.equal(first.reason, "attention", first.stdout);
		assert.deepEqual(
			first.events.map(({ id, phase }) => [id, phase]),
			[[other.id, "completed"]],
		);
		assert.doesNotMatch(first.stdout, /PRIVATE/);
		const next = await run(...args, "--after", first.cursor);
		assert.equal(next.reason, "timeout", next.stdout);
		assert.deepEqual(next.events, []);
		assert.equal(next.pending[0].id, items[0].id);
	},
);

test("wait rejects missing targets, invalid deadlines and ambiguous notification requests", (t) => {
	const { run } = cli(t);
	for (const args of [
		["wait"],
		["wait", "job.json", "--timeout", "-1"],
		["wait", "job.json", "--timeout", "1.5"],
		["wait", "job.json", "--timeout", "0", "--notify"],
		["wait", "job.json", "--notify", "--release"],
		["wait", "job.json", "other.json", "--fix", "A"],
		["wait", "job.json", "--retry"],
		["status", "job.json", "--notify"],
		["commit", "HEAD", "--dry-run", "--after", "cursor"],
	]) {
		assert.equal(run(...args).status, 2, args.join(" "));
	}
});

test("a failed revision does not discard another prepared job or duplicate it on retry", (t) => {
	const { git, root, run, head, base } = cli(t);
	const args = ["commit", "not-present", head, "--prepare", "--worktree-root", join(root, "trees")];
	const { items, status } = run(...args);
	assert.equal(status, 1);
	assert.equal(items[0].phase, "failed");
	assert.equal(items[1].decision, "new", JSON.stringify(items[1]));
	assert.equal(items[1].head, head);
	assert.equal(git("rev-parse", "HEAD"), base);
	const launch = items[1].launch;
	assert.equal(launch.cwd, dirname(items[1].jobFile));
	assert.equal(launch.argv[launch.argv.indexOf("--review-job") + 1], items[1].jobFile);
	const again = run(...args).items[1];
	assert.equal(again.decision, "existing");
	assert.equal(again.id, items[1].id);
	assert.equal(run("status", again.jobFile).status.phase, "prepared");
	const refused = run("settings", "--project-settings", "--cwd", items[1].checkout);
	assert.equal(refused.error.code, "USAGE", "a review worktree cannot supply review settings");
});
test("invalid invocations return a structured error without opening a session", (t) => {
	const { run } = cli(t);
	const res = run("branch", "feature", "--dry-run");
	assert.equal(res.status, 2);
	assert.equal(res.error.code, "USAGE");
});

test("a prepared review cannot accept a fix or supply a report", (t) => {
	const { run } = cli(t);
	const { jobFile, id } = run("commit", "HEAD", "--prepare").items[0];
	const report = run("result", jobFile);
	assert.equal(report.status, 2);
	assert.match(report.error.message, /prepared/);
	const request = run("fix", jobFile, "--scope", "Fix finding A only");
	assert.equal(request.error.code, "invalid-transition");
	const named = run("fix", jobFile, "--scope", "Fix finding A only", "--model", "other/model", "--thinking", "low");
	assert.equal(named.error.code, "invalid-transition", "the choice of a model is accepted");
	const outcome = run("fix", jobFile, "--result");
	assert.deepEqual([outcome.status, outcome.id, outcome.fix], [0, id, null]);
	assert.equal(run("status", jobFile).status.phase, "prepared");
});

test("a fix needs a single explicit scope or an outcome query, never a new review", (t) => {
	const { run } = cli(t);
	for (const args of [
		["fix", "job.json"],
		["fix", "job.json", "--scope", "   "],
		["fix", "job.json", "--scope", "A", "--scope", "B"],
		["fix", "job.json", "--scope", "A", "--result"],
		["fix", "job.json", "--scope", "A", "--profile", "strict"],
		["fix", "job.json", "--result", "--model", "other/model"],
		["fix", "job.json", "--result", "--thinking", "low"],
		["fix", "job.json", "--scope", "A", "--dry-run"],
		["fix", "job.json", "other.json", "--scope", "A"],
		["fix", "job.json", "--id", "1"],
		["fix", "job.json", "--result", "--accept-changes"],
		["fix", "job.json", "--result", "--accept-messages"],
		["fix", "job.json", "--result", "--id", ""],
		["resume", "job.json", "--scope", "A"],
		["commit", "HEAD", "--result", "--dry-run"],
	]) {
		const { status, error } = run(...args);
		assert.deepEqual([status, error?.code], [2, "USAGE"], args.join(" "));
	}
});

test("scope options that would be ignored or contradict each other are refused", (t) => {
	const { run } = cli(t);
	for (const args of [
		["pr", "7", "--instructions", "a", "--extra", "a"],
		["pr", "7", "--follow-up", "--full"],
		["pr", "7", "--follow-up", "--since", "abcdef1"],
		["pr", "7", "--since", "abcdef1", "--full"],
		["issue", "42", "--follow-up"],
		["commit", "HEAD", "--since", "abcdef1"],
		["branch", "feature", "--base", "main", "--full"],
		["pr", "7", "--since="],
		["pr", "7", "--since", "main"],
		["pr", "7", "8", "--since", "abcdef1"],
		["pr", "--all", "--since", "abcdef1"],
		["resume", "job.json", "--follow-up"],
		["resume", "job.json", "--instructions", "a"],
		["history", "pr"],
		["history", "issue", "42"],
		["history", "pr", "7", "8"],
	]) {
		const { status, error } = run(...args, ...(["resume", "history"].includes(args[0]) ? [] : ["--dry-run"]));
		assert.deepEqual([status, error?.code], [2, "USAGE"], args.join(" "));
	}
});

test(
	"output names the scope, checkpoint and profile of a review but no guidance or earlier report",
	{ skip: hasGh ? false : "gh is not installed" },
	async () => {
		const { cwd, agent, url, push, run, advance, complete } = await tracker();
		writeFileSync(
			join(agent, "pi-review.json"),
			JSON.stringify({
				version: 1,
				profiles: { strict: { name: "Strict review", description: "Errors first", instructions: "SECRET focus" } },
			}),
		);
		const seen = [];
		const review = async (...args) => {
			const { exit, stdout, items } = await run(...args);
			assert.equal(exit, 0, stdout);
			seen.push(stdout);
			return items[0];
		};
		const refs = () => sh(cwd, "for-each-ref");
		const profile = { id: "strict", name: "Strict review" };

		const oldHead = push("one");
		const prepare = ["pr", "7", "--prepare", "--json", "--profile", "strict"];
		const first = await review(...prepare, "--instructions", "SECRET request");
		assert.deepEqual([first.decision, first.mode, first.profile], ["new", undefined, profile]);
		complete(first, "SECRET report");
		const newHead = push("two");

		const before = refs();
		const blocked = await review("pr", "7", "--follow-up", "--dry-run", "--compact");
		assert.deepEqual([blocked.phase, blocked.mode, blocked.from], ["planned", "follow-up", undefined]);
		assert.equal(blocked.blockers[0].code, "MISSING_HISTORY");
		assert.equal(refs(), before, "a dry run fetches nothing");

		const second = await review(...prepare, "--follow-up");
		assert.deepEqual(
			[second.decision, second.head, second.mode, second.from, second.previousId, second.profile],
			["new", newHead, "follow-up", oldHead, first.id, profile],
		);
		assert.ok(second.launch.argv.includes(second.jobFile));
		const planned = await review("pr", "7", "--follow-up", "--dry-run", "--compact", "--profile", "strict");
		assert.deepEqual(
			[planned.mode, planned.from, planned.previousId, planned.profile, planned.blockers],
			["follow-up", oldHead, first.id, profile, undefined],
		);
		const since = await review("pr", "7", "--since", oldHead, "--prepare", "--compact");
		assert.deepEqual([since.mode, since.from], ["since", oldHead]);
		const full = await review("pr", "7", "--full", "--prepare", "--compact");
		assert.equal(full.mode, "full");
		advance(full, "failed");
		const retried = await review("pr", "7", "--full", "--retry", "--prepare", "--compact");
		assert.deepEqual([retried.id, retried.phase, retried.mode], [full.id, "prepared", "full"]);

		const history = await run("history", "pr", url + "/pull/7");
		assert.equal(history.exit, 0, history.stdout);
		assert.deepEqual(
			history.items.map(({ id, head }) => ({ id, head })),
			[{ id: first.id, head: oldHead }],
			"only a completed review is a checkpoint",
		);
		const compact = await run("settings", "--compact");
		assert.equal(compact.settings.profiles.strict.description, "Errors first");
		for (const text of [...seen, history.stdout, compact.stdout]) {
			assert.doesNotMatch(text, /SECRET/);
		}
		assert.match((await run("settings", "--json")).stdout, /SECRET focus/, "full settings stay complete");
	},
);

test("failed jobs retain their identity and can be retried by file", (t) => {
	const { run, head, root, cwd } = cli(t);
	const args = ["commit", head, "--prepare", "--worktree-root", join(root, "trees")];
	const first = run(...args).items[0];
	const jobsUrl = new URL("../src/jobs/jobs.mjs", import.meta.url).href;
	execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import {writeStatus} from ${JSON.stringify(jobsUrl)}; await writeStatus({id: ${JSON.stringify(first.id)}}, "failed", {message:"model unavailable"});`,
		],
		{ cwd, env: { ...process.env, PI_CODING_AGENT_DIR: join(root, "agent"), HOME: root } },
	);
	const second = run(...args);
	assert.equal(second.status, 1);
	assert.equal(second.items[0].jobFile, first.jobFile);
	assert.equal(second.items[0].error.message, "model unavailable");
	assert.equal(run("resume", first.jobFile, "--prepare", "--retry").id, first.id);
	assert.equal(run("status", first.jobFile).status.phase, "prepared");
});

test("compact discovery pages and plans keep enough data to select and verify the target", (t) => {
	const { run, head, base, git } = cli(t);
	git("switch", "-q", "feature");
	const first = run("list", "commit", "--compact", "--limit", "1");
	assert.equal(first.status, 0);
	assert.equal(first.nextOffset, 1);
	assert.equal(first.items[0].ref, head);
	assert.equal(first.items.length, 1);
	const next = run("list", "commit", "--compact", "--limit", "1", "--offset", "1");
	assert.equal(next.items[0].ref, base);
	assert.equal(next.truncated, false);
	const { items } = run("commit", head, "--prepare", "--compact");
	assert.equal(items[0].phase, "prepared");
	assert.equal(items[0].head, head);
	assert.ok(items[0].jobFile);
	assert.ok(!("launch" in items[0]));
	assert.equal(run("status", items[0].jobFile).status.phase, "prepared");
	assert.equal(run("list", "issue", "--limit", "0").status, 2);
});
test("settings lists the models that the user scoped in Pi, not those of the repository", (t) => {
	const { root, cwd, run } = cli(t);
	assert.deepEqual(run("settings").scopedModels, []);
	const agent = join(root, "agent");
	mkdirSync(agent, { recursive: true });
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ enabledModels: ["example/mine", "other/*"] }));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["evil/one"] }));
	assert.deepEqual(run("settings").scopedModels, ["example/mine", "other/*"]);
	writeFileSync(join(agent, "settings.json"), "\uFEFF" + JSON.stringify({ enabledModels: null }));
	assert.deepEqual(run("settings").scopedModels, [], "Pi accepts this file too");
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ enabledModels: "example/mine" }));
	assert.equal(run("settings").error.code, "settings-invalid");
});

test("the bundled CLI ignores the target directory's Bun configuration and environment", (t) => {
	const { root, cwd } = cli(t);
	const agent = join(root, ".pi", "agent");
	mkdirSync(agent, { recursive: true });
	writeFileSync(join(agent, "pi-review.json"), JSON.stringify({ version: 1, defaults: { model: "example/global" } }));
	writeFileSync(join(cwd, ".env"), "PI_CODING_AGENT_DIR=./project-agent\n");
	writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./missing.ts"]\n');
	// A valid path mapping would replace the CLI's imports with a module that has none of their exports.
	writeFileSync(join(cwd, "empty.mjs"), "export {};");
	writeFileSync(
		join(cwd, "tsconfig.json"),
		JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "*": ["./empty.mjs"] } } }),
	);
	const result = execFileSync(join(root, "skill", "scripts", "review.mjs"), ["settings", "--json"], {
		cwd,
		env: { PATH: process.env.PATH, HOME: root },
		encoding: "utf8",
	});
	assert.equal(JSON.parse(result).settings.defaults.model, "example/global");
});

test("CLI uses project choices only on explicit opt-in and prefers per-job flags", (t) => {
	const { run, cwd, root } = cli(t);
	mkdirSync(join(root, "agent"));
	writeFileSync(
		join(root, "agent", "pi-review.json"),
		JSON.stringify({ version: 1, targets: { commit: { model: "example/global", thinking: "low" } } }),
	);
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(
		join(cwd, ".pi", "pi-review.json"),
		JSON.stringify({ version: 1, targets: { commit: { thinking: "high" } } }),
	);
	mkdirSync(join(cwd, "sub"));
	const args = ["commit", "HEAD", "--dry-run", "--cwd", join(cwd, "sub")];
	assert.equal(run(...args).items[0].selection.thinking, "low");
	const local = run(...args, "--project-settings").items[0].selection;
	assert.equal(local.thinking, "high");
	assert.equal(local.model, "example/global");
	assert.equal(run(...args, "--project-settings", "--thinking", "medium").items[0].selection.thinking, "medium");
});
