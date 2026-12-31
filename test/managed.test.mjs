import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { prepareJob, readStatus, writeStatus } from "../src/jobs/jobs.mjs";
import { newPath, newRepo, commit, fakeGitHub, write, sandbox, sh } from "./support/target-repos.mjs";
import { managedReview } from "../src/extension/managed.ts";

process.env.PI_CODING_AGENT_DIR = join(sandbox, "agent");
process.env.XDG_STATE_HOME = join(sandbox, "state");
const selection = {
	model: "fixture/test",
	thinking: "high",
	modelSource: "override",
	thinkingSource: "override",
	strictThinking: true,
};

// PR and issue jobs use the real gh against a local socket.
let hasGh = true;
try {
	execFileSync("gh", ["--version"]);
} catch {
	hasGh = false;
}
const needsGh = { skip: hasGh ? false : "gh is not installed" };
const github = await fakeGitHub();

/** A clone of github.com/<name> with issue 42 and PR 7. Pushing to the PR moves its head. */
function published(name) {
	const server = newRepo("server");
	const base = sh(server, "rev-parse", "HEAD");
	const url = `https://github.com/${name}.git`;
	const root = newPath("clone");
	sh(sandbox, "clone", "-q", server, root);
	sh(root, "remote", "set-url", "origin", url);
	sh(root, "config", `url.${server}.insteadOf`, url);
	const at = `github.com/repos/${name}`;
	const person = { user: { login: "ann" }, author_association: "NONE", created_at: "2026-01-02T03:04:05Z" };
	const head = { sha: base, ref: "topic", label: "acme:topic" };
	github.routes.set(at, { full_name: name, default_branch: "main", fork: false });
	github.routes.set(`${at}/issues/42`, {
		number: 42,
		title: "Crash",
		body: "It fails",
		state: "open",
		comments: 0,
		html_url: `https://github.com/${name}/issues/42`,
		...person,
	});
	github.routes.set(`${at}/issues/42/timeline?per_page=100`, { pages: [[]] });
	github.routes.set(`${at}/issues/7`, { number: 7, pull_request: {} });
	github.routes.set(`${at}/pulls/7`, {
		number: 7,
		title: "Add topic",
		body: "Why",
		state: "open",
		merged: false,
		draft: false,
		html_url: `https://github.com/${name}/pull/7`,
		head,
		base: { sha: base, ref: "main" },
	});
	sh(server, "checkout", "-q", "-b", "topic");
	return {
		root,
		push: (files) => {
			head.sha = commit(server, files);
			sh(server, "update-ref", "refs/pull/7/head", head.sha);
			return head.sha;
		},
	};
}

async function finish(s, text = "The verdict", { durationMs } = { durationMs: 1 }) {
	await s.events.agent_start();
	s.events.tool_execution_end({ toolName: "bash", isError: true, durationMs });
	await s.events.message_end({
		message: {
			role: "assistant",
			provider: "fixture",
			model: "test",
			stopReason: "stop",
			content: [{ type: "text", text }],
		},
	});
	await s.events.agent_settled({ aborted: false }, s.ctx);
}

const resultOf = (job) => JSON.parse(readFileSync(join(dirname(job.file), "result-1.json"), "utf8"));

async function fixture({ repo, request, options } = {}) {
	if (!repo) {
		repo = newRepo("jobs");
		request = { kind: "commit", ref: commit(repo, { code: "new content" }) };
	}
	const { job, launch } = await prepareJob(repo, request, { selection, ...options });
	// Pi's name for the file of the conversation whose ID is "offline".
	write(job.sessionDir, { "2026-01-02T03-04-05-000Z_offline.jsonl": "" });
	const entries = SessionManager.open(launch.argv[launch.argv.indexOf("--session") + 1]).getEntries(),
		notices = [];
	function open({ flag = job.file, commands = ["review"], cwd = job.checkout.root } = {}) {
		const events = {};
		const pi = {
			registerFlag() {},
			getFlag: () => flag,
			getCommands: () => commands.map((name) => ({ name, source: "extension" })),
			// Like Pi, run every handler of an event in order.
			on: (kind, fn) => {
				const earlier = events[kind];
				events[kind] = earlier
					? async (...args) => {
							await earlier(...args);
							return fn(...args);
						}
					: fn;
			},
			appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
			getThinkingLevel: () => "high",
		};
		let closed = false;
		const ctx = {
			cwd,
			hasUI: true,
			model: { provider: "fixture", id: "test" },
			isProjectTrusted: () => false,
			shutdown: () => {
				closed = true;
			},
			ui: { notify: (text) => notices.push(text), setWidget() {} },
			sessionManager: {
				getSessionFile: () => "test.jsonl",
				getSessionId: () => "offline",
				getSessionDir: () => job.sessionDir,
				getEntries: () => entries,
			},
		};
		let calls = 0;
		const lifecycle = managedReview(pi, async (ctx, job) => {
			await lifecycle.accept(ctx, job);
			calls++;
		});
		return {
			events,
			ctx,
			start: () => events.session_start({ reason: "startup" }, ctx),
			closed: () => closed,
			calls: () => calls,
			currentJob: () => lifecycle.currentJob(),
			outcome: () => lifecycle.outcome(ctx),
		};
	}
	return { job, open, notices, entries };
}

test("a managed review acknowledges the exact job and records the model response", async () => {
	const { job, open } = await fixture();
	const s = open();
	await s.start();
	assert.equal(s.calls(), 1);
	assert.equal((await readStatus(job)).phase, "accepted");
	await s.events.agent_start();
	s.events.tool_execution_end({ toolName: "bash", isError: false, durationMs: 1 });
	await s.events.message_end({
		message: {
			role: "assistant",
			provider: "fixture",
			model: "test",
			stopReason: "stop",
			content: [
				{ type: "text", text: "The verdict" },
				{ type: "thinking", thinking: "not output" },
			],
		},
	});
	await s.events.agent_settled({ aborted: false }, s.ctx);
	const status = await readStatus(job);
	assert.equal(status.phase, "completed");
	const result = readFileSync(join(dirname(job.file), "result-1.json"), "utf8");
	assert.equal(JSON.parse(result).answer, "The verdict");
	assert.doesNotMatch(result, /not output/);
	assert.equal(status.detail.replyModel, "fixture/test");
	assert.equal(status.detail.thinking, "high");
});
for (const reason of ["startup", "new"]) {
	test(`a completed job survives ${reason} without another model request`, async () => {
		const { job, open, entries } = await fixture();
		const first = open();
		await first.start();
		await first.events.agent_start();
		first.events.tool_execution_end({ toolName: "bash", isError: false, durationMs: 1 });
		await first.events.message_end({
			message: {
				role: "assistant",
				provider: "fixture",
				model: "test",
				stopReason: "stop",
				content: [{ type: "text", text: "First verdict" }],
			},
		});
		await first.events.agent_settled({ aborted: false }, first.ctx);
		const completed = await readStatus(job);
		assert.equal(completed.phase, "completed");
		entries.length = 0; // the new runtime has no saved job marker
		const next = open();
		await next.events.session_start({ reason }, next.ctx);
		await next.events.session_shutdown({ reason: "quit" }, next.ctx);
		assert.equal(next.calls(), 0);
		assert.equal(next.closed(), reason === "startup", "/new opens an ordinary session");
		assert.deepEqual(await readStatus(job), completed);
		assert.equal(JSON.parse(readFileSync(join(dirname(job.file), "result-1.json"), "utf8")).answer, "First verdict");
	});
}

test("an answer without one tool that ran is not a completed review", async () => {
	const { job, open } = await fixture();
	const s = open();
	await s.start();
	await finish(s, "The verdict", { durationMs: undefined });
	const { phase, detail } = await readStatus(job);
	assert.deepEqual([phase, detail.code], ["failed", "NO_SOURCE_READ"]);
});
test("a launch from an earlier version, which names no session, still starts the review", async () => {
	const { job, open, entries } = await fixture();
	entries.length = 0;
	const s = open();
	await s.start();
	assert.equal(s.calls(), 1);
	assert.deepEqual(
		entries.map(({ data }) => data),
		[job.file],
	);
});
test("duplicate commands fail before the first model call and record a reason", async () => {
	const { job, open } = await fixture();
	const s = open({ commands: ["review:1", "review:2"] });
	await s.start();
	assert.equal(s.calls(), 0);
	assert.equal(s.closed(), true);
	const status = await readStatus(job);
	assert.equal(status.phase, "failed");
	assert.ok(status.detail.message);
});
test("--continue leaves an ordinary conversation in the worktree alone", async () => {
	const { job, open, entries } = await fixture();
	const first = open();
	await first.start();
	await finish(first);
	const completed = await readStatus(job);
	entries.splice(0, entries.length, { type: "message", message: { role: "user" } }); // started with /new
	const next = open();
	await next.start();
	assert.deepEqual([next.closed(), next.calls()], [false, 0]);
	assert.deepEqual(await next.events.input(), { action: "continue" });
	assert.deepEqual(await readStatus(job), completed);
});
for (const phase of ["completed", "interrupted"]) {
	test("--continue without the saved conversation names it instead of reviewing again: " + phase, async (t) => {
		const { job, open, entries, notices } = await fixture();
		const first = open();
		await first.start();
		await (phase === "completed" ? finish(first) : first.events.session_shutdown({ reason: "quit" }, first.ctx));
		const before = await readStatus(job);
		assert.equal(before.phase, phase);
		entries.length = 0; // Pi found no conversation of this folder and made a new one
		process.argv.push("--continue");
		t.after(() => process.argv.pop());
		const next = open();
		await next.start();
		assert.deepEqual([next.closed(), next.calls()], [true, 0]);
		assert.match(notices.at(-1), /'--session' '[^']+_offline\.jsonl'/);
		assert.deepEqual(await readStatus(job), before);
	});
}
test("relaunching an interrupted review that left files behind names its saved conversation and --retry", async () => {
	const { job, open, entries, notices } = await fixture();
	const first = open();
	await first.start();
	await first.events.session_shutdown({ reason: "quit" }, first.ctx);
	entries.length = 0; // the launch command makes a new conversation
	write(job.checkout.root, { "coverage.txt": "left by a test run" });
	const next = open();
	await next.start();
	assert.deepEqual([next.closed(), next.calls()], [true, 0]);
	assert.match(notices.at(-1), /--retry.*'--session' '[^']+_offline\.jsonl'/);
	assert.equal((await readStatus(job)).phase, "interrupted");
});
test("a review does not start outside its worktree", async () => {
	const { job, open } = await fixture();
	const s = open({ cwd: sandbox });
	await s.start();
	assert.deepEqual([s.calls(), s.closed(), (await readStatus(job)).phase], [0, true, "failed"]);
});
for (const [name, change, notice] of [
	// Fixing the findings changes files, so this needs no warning.
	["edits", (root) => write(root, { code: "preserve me" }), undefined],
	[
		"a commit on another branch",
		(root) => (sh(root, "switch", "-qc", "fix"), commit(root, { code: "fixed" })),
		/another revision or branch/,
	],
	[
		"the job record was removed",
		(_root, job) => rmSync(dirname(job.file), { recursive: true }),
		/no prepared review jobs/i,
	],
]) {
	test("a saved conversation opens without launch options after " + name, async () => {
		const { job, open, notices } = await fixture();
		const first = open();
		await first.start();
		await first.events.session_shutdown({ reason: "quit" }, first.ctx);
		change(job.checkout.root, job);
		const saved = open({ flag: null });
		await saved.start();
		assert.deepEqual([saved.closed(), saved.calls()], [false, 0]);
		assert.deepEqual(await saved.events.input(), { action: "continue" });
		if (!notice) {
			assert.equal(saved.outcome().warning, undefined);
			assert.ok(!notices.some((text) => /changed after|Recheck/.test(text)), notices.join("; "));
			return;
		}
		assert.match(saved.outcome()?.warning ?? "", notice);
		assert.ok(
			notices.some((text) => notice.test(text)),
			notices.join("; "),
		);
	});
}
test("late startup after a failed launch does not replace the original diagnostic", async () => {
	const { job, open } = await fixture();
	await writeStatus(job, "failed", { code: "starting-failed" });
	const s = open();
	await s.start();
	assert.equal(s.closed(), true);
	await s.events.session_shutdown({ reason: "quit" }, s.ctx);
	assert.equal((await readStatus(job)).detail.code, "starting-failed");
});

test("the result of a follow-up names the earlier review and keeps guidance private", needsGh, async () => {
	const { root, push } = published("acme/follow-up");
	const request = { kind: "pr", ref: "7" };
	const from = push({ "first.txt": "first" });
	const earlier = await fixture({ repo: root, request });
	const first = earlier.open();
	await first.start();
	await finish(first, "[P1] private earlier finding");
	const head = push({ "second.txt": "second" });

	const profile = { id: "sec", name: "Security", instructions: "private focus" };
	const options = { followUp: true, selection: { ...selection, profile } };
	const { job, open, notices } = await fixture({ repo: root, request, options });
	const s = open();
	assert.equal(s.currentJob(), undefined);
	await s.start();
	assert.equal(s.currentJob().id, job.id);
	assert.ok(notices.some((n) => n.includes(from.slice(0, 12)) && n.includes(head.slice(0, 12))));
	await finish(s);
	const result = resultOf(job);
	assert.deepEqual(
		[result.mode, result.from, result.previousId, result.head],
		["follow-up", from, earlier.job.id, head],
	);
	assert.deepEqual(result.profile, { id: "sec", name: "Security" });
	assert.doesNotMatch(JSON.stringify(result), /private/);
});

test(
	"an issue review prepared with the former --reproduce option opens as a normal issue review",
	needsGh,
	async () => {
		const { root } = published("acme/former-reproduce");
		const { job, open } = await fixture({ repo: root, request: { kind: "issue", ref: "42" } });
		writeFileSync(job.file, JSON.stringify({ ...job, reproduce: true }));
		const s = open();
		await s.start();
		assert.equal(s.calls(), 1);
		await finish(s);
		assert.equal((await readStatus(job)).phase, "completed");
	},
);

test("prompt events that Pi does not wait for never overwrite the final phase", async () => {
	const { job, open } = await fixture();
	const s = open();
	await s.start();
	await s.events.agent_start();
	const prompts = [];
	// Enough writes to still be under way when the review settles.
	for (let i = 0; i < 100; i++) {
		prompts.push(s.events.ui_prompt_start(), s.events.ui_prompt_end());
	}
	await s.events.agent_settled({ aborted: true }, s.ctx);
	await Promise.all(prompts);
	assert.equal((await readStatus(job)).phase, "cancelled");
});
