import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import review from "../review.ts";

function session(t) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-review command "));
	const agentDir = mkdtempSync(join(tmpdir(), "pi-review settings "));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(agentDir, { force: true, recursive: true });
	});
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	const git = (...args) =>
		execFileSync(
			"git",
			["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args],
			{ cwd },
		);
	git("init", "-q", "-b", "main");
	mkdirSync(join(cwd, "my folder"));
	writeFileSync(join(cwd, "my folder", "feature.txt"), "hello");
	git("add", ".");
	git("commit", "-qm", "Initial");
	const handlers = {},
		entries = [],
		prompts = [],
		notices = [],
		choices = [];
	const model = { provider: "local", id: "offline", reasoning: true };
	const ctx = {
		cwd,
		model,
		modelRegistry: { hasConfiguredAuth: () => true },
		hasUI: true,
		isIdle: () => true,
		isProjectTrusted: () => true,
		sessionManager: {
			getEntries: () => entries,
			getBranch: () => entries,
			getLeafId: () => entries.at(-1)?.id ?? null,
			getSessionId: () => "test",
		},
		ui: {
			notify: (m) => notices.push(m),
			setWidget() {},
			select: async () => choices.shift(),
			getEditorText: () => "",
			setEditorText() {},
		},
		navigateTree: async () => ({ cancelled: false }),
	};
	let thinking = "medium";
	const pi = {
		registerCommand: (k, v) => (handlers[k] = v.handler),
		registerTool() {},
		registerFlag() {},
		getFlag() {},
		on(k, h) {
			handlers[k] = h;
		},
		getThinkingLevel: () => thinking,
		setThinkingLevel(level) {
			thinking = level;
		},
		getActiveTools: () => [],
		setActiveTools() {},
		exec: async (cmd, args) => ({ ...(await promisify(execFile)(cmd, args, { cwd })), code: 0 }),
		appendEntry: (customType, data) => entries.push({ type: "custom", customType, data, id: String(entries.length) }),
		sendUserMessage: (m) => prompts.push(m),
	};
	review(pi);
	handlers.session_start({ reason: "startup" }, ctx);
	return {
		handlers,
		pi,
		run: (s) => handlers.review(s, ctx),
		end: () => handlers["end-review"]("", ctx),
		ctx,
		entries,
		prompts,
		notices,
		choices,
	};
}
test("direct review retains a quoted folder path as one target", async (t) => {
	const s = session(t);
	await s.run('folder "my folder"');
	assert.equal(s.prompts.length, 1, s.notices.join("; "));
	assert.match(s.prompts[0], /my folder/);
});
test("uncommitted review includes staged, unstaged and untracked changes", async (t) => {
	const s = session(t);
	writeFileSync(join(s.ctx.cwd, "new file"), "work");
	await s.run('uncommitted --extra "look at error recovery"');
	assert.match(s.prompts[0], /staged.*unstaged.*untracked/i);
	assert.match(s.prompts[0], /look at error recovery/);
});
test("current session can end a review without navigating to a different branch", async (t) => {
	const s = session(t);
	s.entries.push({ type: "message", message: { role: "user" }, id: "start" });
	s.choices.push("Current session", "Return only");
	s.ctx.navigateTree = async () => assert.fail("the current conversation must stay in place");
	await s.run("folder .");
	assert.equal(s.entries.findLast((e) => e.customType === "review-session")?.data.active, true);
	await s.end();
	assert.equal(s.entries.findLast((e) => e.customType === "review-session")?.data.active, false);
});

test("ending current mode restores the pre-review thinking level", async (t) => {
	const s = session(t);
	s.entries.push({ type: "message", message: { role: "user" }, id: "start" });
	s.choices.push("Current session", "Return only");
	await s.run("folder . --thinking high");
	assert.equal(s.pi.getThinkingLevel(), "high", s.notices.join("; "));
	await s.end();
	assert.equal(s.pi.getThinkingLevel(), "medium");
});

test("exiting through /tree also restores model controls, without restoring working files", async (t) => {
	const s = session(t);
	await s.run("folder . --thinking high");
	assert.equal(s.pi.getThinkingLevel(), "high");
	const before = s.entries.splice(0, 1);
	s.ctx.sessionManager.getBranch = () => before;
	await s.handlers.session_tree({}, s.ctx);
	assert.equal(s.pi.getThinkingLevel(), "medium");
});

test("a late edit while returning from review prevents a fix request", async (t) => {
	const s = session(t);
	await s.run("folder .");
	s.choices.push("Return and fix findings");
	s.ctx.navigateTree = async () => {
		writeFileSync(join(s.ctx.cwd, "new work"), "unrelated");
		return { cancelled: false };
	};
	await s.end();
	assert.equal(s.prompts.length, 1, s.notices.join("; "));
	assert.ok(s.notices.some((n) => n.includes("Checkout changed")));
});

test("a cancelled return keeps the active review and its thinking level", async (t) => {
	const s = session(t);
	await s.run("folder . --thinking high");
	s.choices.push("Return only", "Return only");
	s.ctx.navigateTree = async () => ({ cancelled: true });
	await s.end();
	assert.equal(s.pi.getThinkingLevel(), "high");
	s.ctx.navigateTree = async () => ({ cancelled: false });
	await s.end();
	assert.equal(s.pi.getThinkingLevel(), "medium");
});

test("busy sessions cannot start a second task or switch thinking", async (t) => {
	const s = session(t);
	s.ctx.isIdle = () => false;
	await s.run("folder . --thinking high");
	assert.equal(s.prompts.length, 0);
	assert.equal(s.pi.getThinkingLevel(), "medium");
});
test("failed startup after navigation returns to the original conversation", async (t) => {
	const s = session(t);
	s.entries.push(
		{ type: "message", message: { role: "user" }, id: "start" },
		{ type: "message", message: { role: "assistant" }, id: "last" },
	);
	s.choices.push("Empty branch");
	const destinations = [];
	s.ctx.navigateTree = async (id) => {
		destinations.push(id);
		return { cancelled: false };
	};
	s.ctx.modelRegistry.hasConfiguredAuth = () => false;
	await s.run("folder .");
	assert.deepEqual(destinations, ["start", "last"]);
	assert.equal(s.prompts.length, 0);
});

for (const trusted of [true, false]) {
	test(`project review settings are ${trusted ? "applied" : "ignored"} when project trust is ${trusted}`, async (t) => {
		const s = session(t);
		s.ctx.isProjectTrusted = () => trusted;
		s.ctx.ui.confirm = async () => trusted;
		mkdirSync(join(s.ctx.cwd, ".pi"));
		writeFileSync(
			join(s.ctx.cwd, ".pi", "pi-review.json"),
			JSON.stringify({ version: 1, targets: { folder: { thinking: "high" } } }),
		);
		await s.run("folder .");
		assert.equal(s.prompts.length, 1, s.notices.join("; "));
		assert.equal(s.pi.getThinkingLevel(), trusted ? "high" : "medium");
	});
}

test("a default-trusted session cannot silently apply a repository model choice", async (t) => {
	const s = session(t);
	mkdirSync(join(s.ctx.cwd, ".pi"));
	writeFileSync(
		join(s.ctx.cwd, ".pi", "pi-review.json"),
		JSON.stringify({ version: 1, targets: { folder: { thinking: "high" } } }),
	);
	let asked = false;
	s.ctx.ui.confirm = async () => {
		asked = true;
		return false;
	};
	await s.run("folder .");
	assert.ok(asked);
	assert.equal(s.pi.getThinkingLevel(), "medium");
});
