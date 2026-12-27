import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { prepareJob, readStatus, retryJob, writeStatus } from "../lib/jobs.mjs";
import { newPath, newRepo, commit, fakeGitHub, write, sandbox, sh } from "./support/target-repos.mjs";
import { managedReview } from "../managed.ts";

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

async function finish(s, text = "The verdict", call = { action: "files" }) {
	await s.events.agent_start();
	await s.tools.review_source.execute("tool", call);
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

async function fixture(t, { repo, request, options, reproduction } = {}) {
	if (!repo) {
		repo = newRepo("jobs");
		request = { kind: "commit", ref: commit(repo, { code: "new content" }) };
	}
	const { job, launch } = await prepareJob(repo, request, { selection, ...options });
	const argv = process.argv;
	process.argv = [...argv, ...launch.argv];
	t.after(() => (process.argv = argv));
	const entries = [],
		notices = [];
	function open({ flag = job.file, commands = ["review"] } = {}) {
		const events = {},
			tools = {};
		let activeTools = [];
		const pi = {
			registerFlag() {},
			getFlag: () => flag,
			getCommands: () => commands.map((name) => ({ name, source: "extension" })),
			registerTool: (tool) => (tools[tool.name] = tool),
			setActiveTools: (names) => (activeTools = names),
			on: (kind, fn) => (events[kind] = fn),
			appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
			getThinkingLevel: () => "high",
		};
		let closed = false;
		const ctx = {
			cwd: launch.cwd,
			hasUI: true,
			model: { provider: "fixture", id: "test" },
			shutdown: () => {
				closed = true;
			},
			ui: { notify: (text) => notices.push(text) },
			sessionManager: {
				getSessionFile: () => "test.jsonl",
				getSessionId: () => "offline",
				getSessionDir: () => job.sessionDir,
				getEntries: () => entries,
			},
		};
		let calls = 0;
		const lifecycle = managedReview(
			pi,
			async (ctx, job) => {
				await lifecycle.accept(ctx, job);
				calls++;
			},
			reproduction,
		);
		return {
			events,
			ctx,
			tools,
			start: () => events.session_start({ reason: "startup" }, ctx),
			closed: () => closed,
			calls: () => calls,
			activeTools: () => activeTools,
			currentJob: () => lifecycle.currentJob(),
		};
	}
	return { job, open, notices, entries };
}

test("a managed review acknowledges the exact job, restricts tools, and records the model response", async (t) => {
	const { job, open } = await fixture(t);
	const s = open();
	assert.equal((await s.events.project_trust({ cwd: job.checkout.root })).trusted, "no");
	await s.start();
	assert.equal(s.calls(), 1);
	assert.equal((await readStatus(job)).phase, "accepted");
	assert.deepEqual(s.activeTools(), ["review_source"]);
	assert.ok((await s.events.tool_call({ toolName: "bash" })).block);
	await s.events.agent_start();
	await s.tools.review_source.execute("tool", { action: "diff" });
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
	test(`a completed job survives ${reason} without another model request`, async (t) => {
		const { job, open, entries } = await fixture(t);
		const first = open();
		await first.start();
		await first.events.agent_start();
		await first.tools.review_source.execute("tool", { action: "diff" });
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
		await next.events.session_shutdown();
		assert.equal(next.calls(), 0);
		assert.deepEqual(await readStatus(job), completed);
		assert.equal(JSON.parse(readFileSync(join(dirname(job.file), "result-1.json"), "utf8")).answer, "First verdict");
	});
}

test("a normal assistant stop without pinned source inspection is not a completed review", async (t) => {
	const { job, open } = await fixture(t);
	const s = open();
	await s.start();
	await s.events.agent_start();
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
	assert.equal((await readStatus(job)).phase, "failed");
	assert.equal((await readStatus(job)).detail.code, "NO_SOURCE_READ");
});
test("duplicate commands fail before the first model call and record a reason", async (t) => {
	const { job, open } = await fixture(t);
	const s = open({ commands: ["review:1", "review:2"] });
	await s.start();
	assert.equal(s.calls(), 0);
	assert.equal(s.closed(), true);
	const status = await readStatus(job);
	assert.equal(status.phase, "failed");
	assert.ok(status.detail.message);
});
test("unsafe resume is refused, but safely reopening after edits retains the conversation", async (t) => {
	const { job, open, notices } = await fixture(t);
	const first = open();
	await first.start();
	await first.events.session_shutdown();
	const unsafe = open({ flag: false });
	await unsafe.start();
	assert.equal(unsafe.closed(), true);
	assert.ok(notices.some((n) => n.includes("--no-approve") && n.includes("--session")));
	write(job.checkout.root, { code: "preserve me" });
	const saved = open();
	await saved.start();
	assert.equal(saved.closed(), false);
	assert.equal(saved.calls(), 0);
	assert.ok(notices.some((n) => n.includes("files have changed")));
	assert.equal((await readStatus(job)).phase, "interrupted");
});
test("late startup after a failed launch does not replace the original diagnostic", async (t) => {
	const { job, open } = await fixture(t);
	await writeStatus(job, "failed", { code: "starting-failed" });
	const s = open();
	await s.start();
	assert.equal(s.closed(), true);
	await s.events.session_shutdown();
	assert.equal((await readStatus(job)).detail.code, "starting-failed");
});

test(
	"a follow-up reads only the new changes by default and its result names the earlier review",
	needsGh,
	async (t) => {
		const { root, push } = published("acme/follow-up");
		const request = { kind: "pr", ref: "7" };
		const from = push({ "first.txt": "first" });
		const earlier = await fixture(t, { repo: root, request });
		const first = earlier.open();
		await first.start();
		await finish(first, "[P1] private earlier finding");
		const head = push({ "second.txt": "second" });

		const profile = { id: "sec", name: "Security", instructions: "private focus" };
		const options = { followUp: true, selection: { ...selection, profile } };
		const { job, open, notices } = await fixture(t, { repo: root, request, options });
		const s = open();
		assert.equal(s.currentJob(), undefined);
		await s.start();
		assert.equal(s.currentJob().id, job.id);
		assert.ok(notices.some((n) => n.includes(from.slice(0, 12)) && n.includes(head.slice(0, 12))));
		const read = async (params) => (await s.tools.review_source.execute("tool", params)).content[0].text;
		const changes = await read({ action: "diff" });
		assert.match(changes, /second\.txt/);
		assert.doesNotMatch(changes, /first\.txt/);
		assert.match(await read({ action: "diff", side: "base" }), /first\.txt[^]*second\.txt/);
		assert.doesNotMatch(await read({ action: "files", side: "previous" }), /second\.txt/);
		await finish(s);
		const result = resultOf(job);
		assert.deepEqual(
			[result.mode, result.from, result.previousId, result.head],
			["follow-up", from, earlier.job.id, head],
		);
		assert.deepEqual(result.profile, { id: "sec", name: "Security" });
		assert.doesNotMatch(JSON.stringify(result), /private/);
	},
);

test(
	"a follow-up at an unchanged head completes only after the reviewer received pinned content",
	needsGh,
	async (t) => {
		const { root, push } = published("acme/unchanged");
		const request = { kind: "pr", ref: "7" };
		// The text that an unsuccessful search returns, to tell a file with it from such a search.
		push({ "first.txt": "(no matches)" });
		const earlier = await fixture(t, { repo: root, request });
		const first = earlier.open();
		await first.start();
		await finish(first, "[P1] earlier finding");

		const { job, open, entries } = await fixture(t, { repo: root, request, options: { followUp: true } });
		assert.equal(job.followUp.from, job.target.head);
		const attempt = async (call) => {
			entries.length = 0; // a new process has no saved job marker
			const s = open();
			await s.start();
			await finish(s, "All fixed", call);
			const { phase, detail } = await readStatus(job);
			return [phase, detail.code];
		};
		assert.deepEqual(await attempt({ action: "diff" }), ["failed", "NO_SOURCE_READ"]);
		await retryJob(job);
		assert.deepEqual(await attempt({ action: "search", query: "absent text" }), ["failed", "NO_SOURCE_READ"]);
		await retryJob(job);
		assert.deepEqual(await attempt({ action: "file", path: "first.txt" }), ["completed", undefined]);
	},
);

for (const [name, files, call, phase] of [
	["the header of a commit without changes is not", {}, { action: "diff" }, "failed"],
	["a page past the end is not", { code: "needle" }, { action: "file", path: "code", offset: 100 }, "failed"],
	["a search with a match is", { code: "needle" }, { action: "search", query: "needle" }, "completed"],
]) {
	test(`${name} evidence of reading the source`, async (t) => {
		const repo = newRepo("evidence");
		const { job, open } = await fixture(t, { repo, request: { kind: "commit", ref: commit(repo, files) } });
		const s = open();
		await s.start();
		await finish(s, "The verdict", call);
		assert.equal((await readStatus(job)).phase, phase);
	});
}

test(
	"only an issue job that asked for reproduction gets the tool, also after a resume, and its result keeps the runs",
	needsGh,
	async (t) => {
		const { root } = published("acme/reproduce");
		const request = { kind: "issue", ref: "42" };
		const evidence = { outcome: "declined" };
		const reproduction = (pi, job, onRun) =>
			pi.registerTool({ name: "review_reproduce", execute: async () => onRun(evidence) });
		const allowed = async (s) => {
			const names = ["review_source", "review_reproduce", "bash", "codemode"];
			const blocks = await Promise.all(names.map((toolName) => s.events.tool_call({ toolName })));
			return names.filter((_, i) => !blocks[i]?.block);
		};

		const plain = await fixture(t, { repo: root, request, reproduction });
		const without = plain.open();
		await without.start();
		assert.deepEqual(await allowed(without), ["review_source"]);
		assert.equal(without.tools.review_reproduce, undefined);
		await finish(without);
		assert.equal("runs" in resultOf(plain.job), false);

		const { job, open } = await fixture(t, { repo: root, request, options: { reproduce: true }, reproduction });
		const s = open();
		await s.start();
		assert.deepEqual(s.activeTools(), ["review_source", "review_reproduce"]);
		assert.deepEqual(await allowed(s), ["review_source", "review_reproduce"]);
		for (let i = 0; i < 51; i++) {
			await s.tools.review_reproduce.execute();
		}
		await finish(s);
		const result = resultOf(job);
		assert.equal(result.mode, "reproduce");
		assert.equal(result.runCount, 51);
		assert.deepEqual(
			result.runs,
			Array.from({ length: 50 }, () => evidence),
		);

		const resumed = open();
		await resumed.start();
		assert.equal(resumed.calls(), 0);
		assert.deepEqual(resumed.activeTools(), ["review_source", "review_reproduce"]);
		assert.deepEqual(await allowed(resumed), ["review_source", "review_reproduce"]);
	},
);

test("prompt events that Pi does not wait for never overwrite the final phase", async (t) => {
	const { job, open } = await fixture(t);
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
