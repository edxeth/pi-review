import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
	mkdirSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import {
	CustomMessageComponent,
	initTheme,
	ModelSelectorComponent,
	parseArgs,
	SessionManager,
	ThinkingSelectorComponent,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import review from "../review.ts";
import { loadJob, prepareJob, readStatus, retryJob, writeStatus } from "../src/jobs/jobs.mjs";
import { chooseMode } from "../src/extension/selector.ts";
import { takeHandover } from "../src/jobs/handover.mjs";
import { until } from "./support/held-git.mjs";
import { modelRuntime } from "./support/models.mjs";
import { commit, fakeGitHub, newPath, newRepo, sandbox, sh } from "./support/target-repos.mjs";

function session(t) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-review command "));
	const agentDir = mkdtempSync(join(tmpdir(), "pi-review settings "));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (previous === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previous;
		}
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
	return { ...open(cwd), agentDir };
}

initTheme("dark");
const offline = { provider: "local", id: "offline", reasoning: true };
const MODELS = [offline, ...["local/mine", "local/pinned", "evil/one"].map(listedModel)];
function listedModel(ref) {
	const [provider, id] = ref.split("/");
	return { provider, id, name: id, reasoning: true };
}

/**
 * Load the extension into a fake Pi. A launch starts it as the managed session of that job, see `openLaunch`. `resumed`
 * holds the entries of a saved session that Pi switches to, and `saved` those of one that it starts with.
 */
function open(
	cwd,
	launch,
	{
		resumed,
		saved = [],
		previousSessionFile,
		file = join(sandbox, "conversations", "test.jsonl"),
		id = "test",
		loaded = true,
		commands = ["review"],
		model = offline,
		hasCredentials = () => true,
		trusted = true,
		returnFile,
	} = {},
) {
	const handlers = {},
		entries = resumed ?? saved,
		switched = [],
		prompts = [],
		notices = [],
		progress = [],
		choices = [];
	const ctx = {
		cwd,
		mode: "tui",
		model,
		modelRegistry: {
			hasConfiguredAuth: hasCredentials,
			find: (provider, id) => ({ provider, id, reasoning: true }),
			runtime: modelRuntime(MODELS),
		},
		scopedModels: [],
		hasUI: true,
		isIdle: () => true,
		isProjectTrusted: () => trusted,
		sessionManager: {
			getEntries: () => entries,
			getBranch: () => entries,
			getLeafId: () => entries.at(-1)?.id ?? null,
			getLeafEntry: () => entries.at(-1),
			getSessionId: () => id,
			getSessionFile: () => file,
			getSessionDir: () => launch?.argv[launch.argv.indexOf("--session-dir") + 1],
		},
		ui: {
			notify: (m) => notices.push(m),
			setWidget() {},
			// A function picks from the offered options.
			select: async (_title, options) => {
				const choice = choices.shift();
				return typeof choice === "function" ? choice(options) : choice;
			},
			theme: { fg: (_color, text) => text },
			// A picker takes the next choice. A progress view stays open until its work is done.
			custom: async (factory) => {
				let view;
				const closed = new Promise((resolve) => {
					view = factory(
						{
							requestRender: () => view && s.onProgressUpdate?.(view),
							stop: () => s.terminal.push("released"),
							start: () => s.terminal.push("taken back"),
						},
						{ fg: (_color, text) => text, bold: (text) => text },
						undefined,
						resolve,
					);
				});
				// Pi's own pickers take the next choice as the text to filter by, before Enter. Undefined is Esc.
				if ([ModelSelectorComponent, ThinkingSelectorComponent].includes(view.constructor)) {
					const choice = choices.shift();
					s.pickers.push(stripTerminalSequences(view.render(100).join("\n")));
					for (const key of choice === undefined ? ["\u001b"] : [...choice, "\r"]) {
						view.handleInput(key);
					}
					const chosen = await closed;
					view.dispose?.();
					return chosen;
				}
				if (s.terminal.at(-1) === "released") {
					return closed;
				}
				if (!view.dispose) {
					return choices.shift();
				}
				progress.push(view.render(80).join("\n"));
				s.onProgress?.(view);
				await closed;
				view.dispose();
				progress.push("closed");
			},
			input: async () => choices.shift(),
			editor: async () => choices.shift(),
			getEditorText: () => s.editor,
			setEditorText: (text) => (s.editor = text),
		},
		navigateTree: async () => ({ cancelled: false }),
		// Like Pi: load the extension again in the folder that the saved session names, then run the callback.
		switchSession: async (file, options) => {
			const [header, ...saved] = readFileSync(file, "utf8")
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line));
			const next = open(header.cwd, undefined, {
				resumed: saved,
				file,
				id: header.id,
				previousSessionFile: ctx.sessionManager.getSessionFile(),
				loaded: s.nextLoaded,
				commands: s.nextCommands,
				model: s.nextModel,
				hasCredentials: s.nextCredentials,
				trusted: s.nextTrusted,
			});
			switched.push(next);
			await next.started;
			next.ctx.sendMessage = async (message, options) => void next.messages.push({ message, options });
			await options?.withSession?.(next.ctx);
			return { cancelled: false };
		},
		shutdown: () => {
			s.closed = true;
		},
	};
	let thinking = "medium";
	const pi = {
		registerCommand: (k, v) => (handlers[k] = v.handler),
		registerMessageRenderer: (kind, render) => (handlers[kind] = render),
		registerFlag() {},
		getFlag: (name) => ({ "review-job": launch?.jobFile, "review-return": returnFile })[name],
		getCommands: () => commands.map((name) => ({ name, source: "extension" })),
		on(k, h) {
			const earlier = handlers[k];
			handlers[k] = earlier
				? async (...args) => {
						await earlier(...args);
						return h(...args);
					}
				: h;
		},
		setModel: async (next) => {
			ctx.model = next;
			return true;
		},
		getThinkingLevel: () => thinking,
		setThinkingLevel(level) {
			thinking = level;
		},
		getActiveTools: () => [],
		setActiveTools() {},
		// Like Pi, report a failed command by its exit code.
		exec: (cmd, args) =>
			promisify(execFile)(cmd, args, { cwd }).then(
				(output) => ({ ...output, code: 0 }),
				({ stdout, stderr, code }) => ({ stdout, stderr, code }),
			),
		appendEntry: (customType, data) => entries.push({ type: "custom", customType, data, id: String(entries.length) }),
		setSessionName: (name) => entries.push({ type: "session_info", name: name.trim(), id: String(entries.length) }),
		getSessionName: () => entries.findLast((entry) => entry.type === "session_info")?.name || undefined,
		sendUserMessage: (m) => prompts.push(m),
		sendMessage: (message, options) => s.messages.push({ message, options }),
	};
	const s = {
		closed: false,
		editor: "",
		messages: [],
		say: (role, text, stopReason = "stop") =>
			entries.push({
				type: "message",
				id: String(entries.length),
				message: {
					role,
					content: [
						{
							type: "text",
							text,
						},
					],
					...(role === "assistant" && { stopReason }),
				},
			}),
		progress,
		/** Whether another program has the terminal. */
		terminal: [],
		pickers: [],
		switched,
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
	if (!loaded) {
		return s;
	}
	review(pi);
	s.started = handlers.session_start({ reason: resumed ? "resume" : "startup", previousSessionFile }, ctx);
	return s;
}

/** Start a fake Pi as a launch says. Like Pi, work in the folder that its session names. */
function openLaunch(launch, more) {
	const saved = SessionManager.open(optionOf(launch.argv, "--session"));
	return open(saved.getCwd(), launch, { saved: saved.getEntries(), id: saved.getSessionId(), ...more });
}

test("RPC receives a text status line for an active review and clears it on finish", async (t) => {
	const s = session(t);
	s.ctx.mode = "rpc";
	const lines = [];
	s.ctx.ui.setWidget = (_key, value) => {
		// Pi's RPC bridge ignores terminal component factories.
		if (value === undefined || Array.isArray(value)) {
			lines.push(value);
		}
	};
	await s.run("folder .");
	assert.match(lines.at(-1)?.join(" ") ?? "", /\/end-review/);
	s.choices.push(offered("without the"));
	await s.end();
	assert.equal(lines.at(-1), undefined);
});

/** The line above the editor, which Pi draws again when the user moves in the conversation. */
async function lineAbove(s) {
	// Starting the session draws the line too.
	await s.started;
	let line;
	const { mode } = s.ctx;
	s.ctx.mode = "rpc";
	s.ctx.ui.setWidget = (_key, value) => (line = value?.join(" "));
	await s.handlers.session_tree({}, s.ctx);
	s.ctx.mode = mode;
	return line;
}

for (const [command, target] of [
	["uncommitted", "local changes"],
	['folder "my folder"', "folder my folder"],
	["branch main", "branch topic"],
]) {
	test("the line above the editor names the target of a local review: " + command, async (t) => {
		const s = session(t);
		sh(s.ctx.cwd, "checkout", "-q", "-b", "topic");
		commit(s.ctx.cwd, { "topic.txt": "topic" });
		if (command === "uncommitted") {
			writeFileSync(join(s.ctx.cwd, "new file"), "work");
		}
		await s.run(command);
		assert.equal(s.prompts.length, 1, s.notices.join("; "));
		const line = "Reviewing " + target + " · Finish with /end-review";
		assert.equal(await lineAbove(s), line);
	});
}

test("a local review that an earlier version started shows the kind of its target", async (t) => {
	const s = session(t);
	s.entries.push({ type: "custom", customType: "review-session", data: { active: true, kind: "branch" }, id: "1" });
	assert.equal(await lineAbove(s), "Reviewing a branch · Finish with /end-review");
});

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
	s.choices.push("Current session", "Finish without fixing");
	s.ctx.navigateTree = async () => assert.fail("the current conversation must stay in place");
	await s.run("folder .");
	assert.equal(s.entries.findLast((e) => e.customType === "review-session")?.data.active, true);
	await s.end();
	assert.equal(s.entries.findLast((e) => e.customType === "review-session")?.data.active, false);
});

test("ending current mode restores the pre-review thinking level", async (t) => {
	const s = session(t);
	s.entries.push({ type: "message", message: { role: "user" }, id: "start" });
	s.choices.push("Current session", "Finish without fixing");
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

test("ending a review offers to fix or summarize, also after files changed", async (t) => {
	const s = session(t);
	await s.run("folder .");
	writeFileSync(join(s.ctx.cwd, "test output"), "left by a test run");
	s.choices.push(
		(options) => {
			assert.deepEqual(options, [
				"Back to my chat with the findings",
				"Back to my chat without the findings",
				"Back to my chat and fix the findings",
			]);
			return "Back to my chat and fix the findings";
		},
		"",
		"",
	);
	await s.end();
	assert.equal(s.prompts.length, 2, s.notices.join("; "));
	assert.match(s.prompts[1], /^Implement the findings/);
});

for (const mode of ["Empty branch", "Current session"]) {
	test("a fix in the user's own chat asks for the model, starting on the one of the review: " + mode, async (t) => {
		const s = session(t);
		s.entries.push({ type: "message", message: { role: "user" }, id: "start" });
		s.choices.push(mode);
		await s.run("folder . --model local/pinned --thinking high");
		assert.equal(s.ctx.model.id, "pinned", s.notices.join("; "));

		s.choices.push(offered("ix the findings"), undefined);
		await s.end();
		assert.deepEqual([s.prompts.length, s.ctx.model.id], [1, "pinned"], "Esc stays in the review");

		s.choices.push(offered("ix the findings"), "", "");
		await s.end();
		assert.deepEqual([s.ctx.model.id, s.pi.getThinkingLevel()], ["pinned", "high"], s.notices.join("; "));
		assert.match(s.prompts[1], /^Implement the findings/);
	});
}

test("in the current session, a refused model for the fix keeps the review open on its own model", async (t) => {
	const s = session(t);
	s.entries.push({ type: "message", message: { role: "user" }, id: "start" });
	s.choices.push("Current session");
	await s.run("folder . --model local/pinned --thinking high");
	s.pi.setModel = async (model) => {
		if (model.id === "mine") {
			throw new Error("No API key for local/mine");
		}
		s.ctx.model = model;
		return true;
	};
	s.choices.push("Fix the findings", "mine", "low");
	await s.end();
	assert.match(s.notices.at(-1), /No API key for local\/mine/);
	assert.deepEqual([s.prompts.length, s.ctx.model.id, s.pi.getThinkingLevel()], [1, "pinned", "high"]);
	assert.equal(s.entries.findLast((e) => e.customType === "review-session")?.data.active, true);
});

test("a delayed fix command cannot open the menu after its request expired", async (t) => {
	const s = session(t);
	await s.run("folder .");
	s.choices.push(offered("without the"));
	await s.handlers["end-review"]("40b457d3-c851-4c5d-94d2-8eedd7609874", s.ctx);
	assert.equal(s.entries.findLast((e) => e.customType === "review-session")?.data.active, true);
	assert.equal(s.choices.length, 1, "the menu was not shown");
	await s.end();
	assert.equal(s.entries.findLast((e) => e.customType === "review-session")?.data.active, false);
});

test("a cancelled return keeps the active review and its thinking level", async (t) => {
	const s = session(t);
	await s.run("folder . --thinking high");
	s.choices.push(offered("without the"), offered("without the"));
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

const offered = (text) => (options) => {
	const option = options.find((option) => option.includes(text));
	assert.ok(option, text + " is not offered in " + options.join(", "));
	return option;
};
const saveProfile = (s) =>
	writeFileSync(
		join(s.agentDir, "pi-review.json"),
		JSON.stringify({ version: 1, profiles: { security: { name: "Security focus", thinking: "high" } } }),
	);

test("the picker applies the profile that the user chooses", async (t) => {
	const s = session(t);
	saveProfile(s);
	s.choices.push("folder", ".", "security");
	await s.run("");
	assert.equal(s.prompts.length, 1, s.notices.join("; "));
	assert.equal(s.pi.getThinkingLevel(), "high");
});

test("cancelling the profile picker starts nothing", async (t) => {
	const s = session(t);
	saveProfile(s);
	s.choices.push("folder", ".", undefined);
	await s.run("");
	assert.equal(s.prompts.length, 0);
	assert.equal(s.pi.getThinkingLevel(), "medium");
	assert.deepEqual(s.notices, ["Review cancelled."]);
});

test("a command that names its target asks nothing, also with profiles configured", async (t) => {
	const s = session(t);
	saveProfile(s);
	s.ctx.ui.select = s.ctx.ui.custom = async () => assert.fail("a direct command must not ask");
	await s.run("folder .");
	assert.equal(s.prompts.length, 1, s.notices.join("; "));
	assert.equal(s.pi.getThinkingLevel(), "medium");
});

const newest = "a".repeat(40);
const older = "b".repeat(40);
const checkpoints = [
	{ id: "3", head: newest, at: "2026-03-03T00:00:00.000Z", mode: "since", model: "local/one" },
	{ id: "2", head: newest, at: "2026-02-02T00:00:00.000Z", mode: "follow-up", model: "local/two" },
	{ id: "1", head: older, at: "2026-01-01T00:00:00.000Z", mode: "full" },
];
for (const [name, request, reviews, answers, expected] of [
	["a PR without earlier reviews is reviewed in full without a question", { kind: "pr", ref: "7" }, [], [], {}],
	[
		"a reviewed PR can get a new full review",
		{ kind: "pr", ref: "7" },
		checkpoints,
		[offered("whole PR")],
		{ full: true },
	],
	[
		"a PR with only partial reviews cannot get a follow-up, but can be reviewed in full",
		{ kind: "pr", ref: "7" },
		checkpoints.slice(0, 1),
		[
			(options) => {
				assert.ok(!options.some((option) => option.includes("Follow up")), options.join(", "));
				return offered("whole PR")(options);
			},
		],
		{ full: true },
	],
	[
		"a reviewed PR can get a follow-up",
		{ kind: "pr", ref: "7" },
		checkpoints,
		[offered("Follow up")],
		{ followUp: true },
	],
	[
		"a commit reviewed twice is offered once, and the chosen one is passed as a full ID",
		{ kind: "pr", ref: "7" },
		checkpoints,
		[
			offered("Only the changes"),
			(options) => {
				assert.equal(options.length, 2);
				return offered(older.slice(0, 12))(options);
			},
		],
		{ since: older },
	],
	[
		"cancelling the commit list cancels the review",
		{ kind: "pr", ref: "7" },
		checkpoints,
		[offered("Only the changes"), undefined],
		undefined,
	],
	["cancelling the PR question cancels the review", { kind: "pr", ref: "7" }, checkpoints, [undefined], undefined],
]) {
	test("mode picker: " + name, async () => {
		const pending = answers.slice();
		const select = async (_title, options) => {
			assert.ok(pending.length, "unexpected question");
			return pending.shift()?.(options);
		};
		assert.deepEqual(await chooseMode({ ui: { select } }, request, reviews), expected);
		assert.equal(pending.length, 0);
	});
}

let hasGh = true;
try {
	execFileSync("gh", ["--version"]);
} catch {
	hasGh = false;
}
const withGitHub = { skip: hasGh ? false : "gh is not installed" };
const github = await fakeGitHub();

const selection = {
	model: "local/offline",
	thinking: "high",
	modelSource: "override",
	thinkingSource: "override",
	strictThinking: true,
};

/** Clone a repository that the local GitHub serves with issue 42 and pull request 7. */
function published(files = { "topic.txt": "topic" }) {
	const name = "acme/app" + github.routes.size;
	const url = "https://github.com/" + name;
	const server = newRepo("server");
	const base = sh(server, "rev-parse", "HEAD");
	sh(server, "checkout", "-q", "-b", "topic");
	const head = commit(server, files);
	sh(server, "checkout", "-q", "main");
	sh(server, "update-ref", "refs/pull/7/head", head);
	const root = newPath("clone");
	sh(sandbox, "clone", "-q", server, root);
	sh(root, "remote", "set-url", "origin", url + ".git");
	sh(root, "config", "url." + server + ".insteadOf", url + ".git");
	const at = "github.com/repos/" + name;
	const person = { user: { login: "ann" }, author_association: "NONE", created_at: "2026-01-02T03:04:05Z" };
	const issue = {
		number: 42,
		title: "Crash",
		body: "It fails",
		state: "open",
		comments: 0,
		html_url: url + "/issues/42",
	};
	github.routes.set(at, { full_name: name, default_branch: "main", fork: false });
	github.routes.set(at + "/issues/42", { ...issue, ...person });
	github.routes.set(at + "/issues/42/timeline?per_page=100", { pages: [[]] });
	github.routes.set(at + "/pulls/7", {
		number: 7,
		title: "Topic",
		body: "",
		state: "open",
		merged: false,
		draft: false,
		html_url: url + "/pull/7",
		head: {
			sha: head,
			ref: "topic",
			label: "acme:topic",
		},
		base: {
			sha: base,
			ref: "main",
		},
	});
	return { server, root, at };
}

/** Finish the investigation of issue 42, or another request, in its managed session, up to /end-review. */
async function investigation(t, request = { kind: "issue", ref: "42" }) {
	session(t);
	const { root } = published();
	const { job, launch } = await prepareJob(root, request, { selection });
	const s = openLaunch(launch);
	await s.started;
	assert.equal(s.prompts.length, 1, s.notices.join("; "));
	const visits = [];
	s.ctx.navigateTree = async (_id, options) => {
		visits.push(options.summarize);
		// Pi redraws the conversation from its session entries, which notices are not part of.
		s.notices.length = 0;
		return { cancelled: false };
	};
	const reviewing = () => s.entries.findLast((e) => e.customType === "review-session").data.active;
	return { ...s, job, visits, reviewing };
}

/** The job behind the last launch command that the user was shown. */
async function preparedJob({ notices }) {
	const notice = notices.findLast((text) => text.includes("--review-job"));
	assert.ok(notice, notices.join("; "));
	return loadJob(/'--review-job' '([^']+)'/.exec(notice)[1]);
}

/** The session that the last shown launch command names. */
const shownSession = ({ notices }) =>
	/'--session' '([^']+)'/.exec(notices.findLast((text) => text.includes("--session")))[1];

/** The job of the one session that this terminal switched to. */
async function switchedJob({ switched, notices }) {
	assert.equal(switched.length, 1, notices.join("; "));
	return loadJob(switched[0].entries.find((e) => e.customType === "pi-review-job").data);
}

for (const command of ["pr 7", "issue 42", "commit HEAD"]) {
	test("/review " + command + " sends the review prompt in this terminal, from the worktree", withGitHub, async (t) => {
		session(t);
		const s = open(published().root);
		await s.run(command);
		const job = await switchedJob(s);
		const [next] = s.switched;
		assert.equal(next.ctx.cwd, job.checkout.root);
		assert.equal(next.prompts.length, 1, next.notices.join("; "));
		assert.ok(next.prompts[0].includes(job.target.head));
		const name = {
			"pr 7": "Reviewing PR #7",
			"issue 42": "Investigating issue #42",
			"commit HEAD": "Reviewing commit " + job.target.head.slice(0, 12),
		};
		assert.equal(next.pi.getSessionName(), name[command]);
		assert.equal(s.pi.getSessionName(), undefined);
		assert.equal(s.prompts.length, 0, "the earlier conversation gets no prompt");
		assert.equal((await readStatus(job)).phase, "accepted");
	});
}

test("a review that cannot start in this terminal says why and leaves Pi open", withGitHub, async (t) => {
	session(t);
	const s = open(published().root);
	s.nextCommands = ["review:1", "review:2"];
	await s.run("pr 7");
	const [next] = s.switched;
	assert.equal((await readStatus(await switchedJob(s))).phase, "failed");
	assert.match(next.notices.at(-1), /Review blocked: .*exactly one pi-review/);
	assert.deepEqual([next.closed, next.prompts.length], [false, 0]);
	assert.deepEqual(await next.handlers.input(), { action: "continue" });
});

test(
	"when Pi stays in the current session, the job can still be started with the command shown",
	withGitHub,
	async (t) => {
		session(t);
		const s = open(published().root);
		s.ctx.switchSession = async () => ({ cancelled: true });
		await s.run("pr 7");
		const job = await preparedJob(s);
		assert.equal((await readStatus(job)).phase, "prepared");
		const id = SessionManager.open(shownSession(s)).getSessionId();
		assert.deepEqual(readdirSync(job.sessionDir), [id + ".jsonl"], "only the session of the command is left");
	},
);

test("the shown command starts Pi outside the reviewed code, which cannot supply the program either", async (t) => {
	const s = session(t);
	const planted = "node_modules/.bin/pi";
	mkdirSync(dirname(join(s.ctx.cwd, planted)), { recursive: true });
	writeFileSync(join(s.ctx.cwd, planted), "#!/bin/sh\necho planted\n", { mode: 0o755 });
	const { program } = programOnPath(t, "pwd");
	process.env.PATH = dirname(planted) + delimiter + process.env.PATH;
	s.ctx.switchSession = async () => ({ cancelled: true });
	commit(s.ctx.cwd, {});
	await s.run("commit HEAD");
	const { file, checkout } = await preparedJob(s);
	const command = s.notices.at(-1).split("\n").at(-1);
	assert.ok(command.includes(program), command);
	const output = execFileSync("sh", ["-c", command], { cwd: checkout.root, encoding: "utf8" });
	assert.equal(output.trim(), dirname(file));
	assertPrivate(dirname(file), checkout.root);
	assert.equal(SessionManager.open(shownSession(s)).getCwd(), checkout.root);
});

for (const flag of ["--approve", "-a"]) {
	test("reviewed code is not opened in a Pi process that trusts every folder: " + flag, withGitHub, async (t) => {
		session(t);
		const s = open(published().root);
		process.argv.push(flag);
		t.after(() => process.argv.pop());
		await s.run("pr 7");
		assert.equal(s.switched.length, 0);
		assert.equal((await readStatus(await preparedJob(s))).phase, "prepared");
	});
}

for (const [name, file] of [
	["--no-session", undefined],
	["no reply was saved yet", join(sandbox, "not-written.jsonl")],
]) {
	test("a conversation that is not on disk stays open: " + name, withGitHub, async (t) => {
		session(t);
		const s = open(published().root);
		s.entries.push({ type: "message", id: "1", message: { role: "user" } });
		s.ctx.sessionManager.getSessionFile = () => file;
		await s.run("pr 7");
		assert.equal(s.switched.length, 0);
		assert.equal((await readStatus(await preparedJob(s))).phase, "prepared");
	});
}

test("a review started from a saved conversation shows the command that reopens it", withGitHub, async (t) => {
	session(t);
	const s = open(published().root);
	const file = newPath("conversation");
	writeFileSync(file, "");
	s.entries.push({ type: "message", id: "1", message: { role: "user" } });
	s.ctx.sessionManager.getSessionFile = () => file;
	await s.run("pr 7");
	const job = await switchedJob(s);
	const [next] = s.switched;
	assert.equal((await readStatus(job)).phase, "accepted");
	assert.equal((await preparedJob(next)).id, job.id);
	assert.ok(
		next.notices.some((text) => text.includes("'--session' '" + next.ctx.sessionManager.getSessionFile() + "'")),
		next.notices.join("; "),
	);
});

test("a worktree where Pi does not load pi-review reports that the review has not started", withGitHub, async (t) => {
	session(t);
	const s = open(published().root);
	s.nextLoaded = false;
	await s.run("pr 7");
	const job = await switchedJob(s);
	const [next] = s.switched;
	assert.equal((await readStatus(job)).phase, "prepared");
	assert.equal((await preparedJob(next)).id, job.id);
	assert.equal(next.closed, false);
});

test("keeping an existing review shows the command that opens its conversation", withGitHub, async (t) => {
	session(t);
	const { root } = published();
	const first = open(root);
	await first.run("pr 7");
	const job = await switchedJob(first);
	await first.switched[0].handlers.session_shutdown(); // the user left with /resume
	assert.equal((await readStatus(job)).phase, "interrupted");
	const s = open(root);
	s.choices.push(offered("Keep existing"));
	await s.run("pr 7");
	assert.equal(s.switched.length, 0);
	assert.equal((await preparedJob(s)).id, job.id);
	const file = first.switched[0].ctx.sessionManager.getSessionFile();
	assert.ok(s.notices.at(-1).includes("'--session' '" + file + "'"), s.notices.at(-1));
	// Pi would save the user's later conversations in this private folder.
	assert.ok(!s.notices.at(-1).includes("--session-dir"), s.notices.at(-1));
});

test("the picker starts an issue investigation without asking how to run it", withGitHub, async (t) => {
	session(t);
	const s = open(published().root);
	s.choices.push("issue", "42");
	await s.run("");
	const job = await switchedJob(s);
	assert.equal((await readStatus(job)).phase, "accepted");
});

test("the picker starts a follow-up of the completed review of a PR", withGitHub, async (t) => {
	session(t);
	const { root } = published();
	const { job: earlier } = await prepareJob(root, { kind: "pr", ref: "7" }, { selection });
	for (const phase of ["launched", "accepted", "active"]) {
		await writeStatus(earlier, phase);
	}
	const { id, target } = earlier;
	writeFileSync(
		join(dirname(earlier.file), "result-1.json"),
		JSON.stringify({ schema: 1, id, attempt: 1, head: target.head, base: target.base, answer: "One finding" }),
		{ mode: 0o600 },
	);
	await writeStatus(earlier, "completed");
	const s = open(root);
	s.choices.push("pullRequest", "7", offered("Follow up"));
	await s.run("");
	assert.equal((await switchedJob(s)).followUp.previousId, id);
	assert.equal(s.switched[0].pi.getSessionName(), "Reviewing PR #7 follow-up");
});

test("a partial PR review names the starting revision", withGitHub, async (t) => {
	session(t);
	const s = open(published().root);
	const since = sh(s.ctx.cwd, "rev-parse", "HEAD").slice(0, 7);
	await s.run("pr 7 --since " + since);
	assert.equal(s.switched[0]?.pi.getSessionName(), "Reviewing PR #7 since " + since, s.notices.join("; "));
});

/**
 * Exclude an extension, and put a `pi` on PATH that runs this shell script. It gets the path for its result in $result.
 * Asked for the user's extensions, it has none.
 */
function excluding(t, s, script) {
	writeFileSync(
		join(s.agentDir, "pi-review.json"),
		JSON.stringify({ version: 1, defaults: { extensions: ["-noisy"] } }),
	);
	const lines = [
		`case "$*" in *--help*) echo 'pi-review-extensions:[]'; exit;; esac`,
		String.raw`printf "%s\n" "$@" > "$0.args"`,
		'pwd > "$0.folder"',
		"for result; do :; done",
		script,
	];
	const { bin, program } = programOnPath(t, lines.join("\n"));
	const read = (name) => readFileSync(join(bin, name), "utf8").trimEnd();
	return { args: () => read("pi.args").split("\n"), folder: () => read("pi.folder"), program };
}

/** Put a `pi` on PATH that runs this shell script. */
function programOnPath(t, script) {
	const bin = mkdtempSync(join(tmpdir(), "pi-review bin "));
	const program = join(bin, "pi");
	writeFileSync(program, "#!/bin/sh\n" + script + "\n", { mode: 0o755 });
	const { PATH } = process.env;
	process.env.PATH = bin + delimiter + PATH;
	t.after(() => {
		process.env.PATH = PATH;
		rmSync(bin, { recursive: true, force: true });
	});
	return { bin, program };
}

/** A shell command for `excluding` that runs this code on the `job` and session `file` of the review. */
function onJob(s, code) {
	const program = join(s.agentDir, "on-job.mjs");
	const jobs = JSON.stringify(new URL("../src/jobs/jobs.mjs", import.meta.url).href);
	const lines = [
		'import { appendFileSync, readFileSync } from "node:fs";',
		'import { dirname, join } from "node:path";',
		"import { loadJob, retryJob, writeStatus } from " + jobs + ";",
		'const job = await loadJob(join(dirname(process.argv.at(-1)), "job.json"));',
		'const file = process.argv[process.argv.indexOf("--session") + 1];',
		code,
	];
	writeFileSync(program, lines.join("\n"));
	return '"' + process.execPath + '" "' + program + '" "$@"';
}

/** Start Pi with these options for the rest of the test. */
function startedWith(t, ...options) {
	const { length } = process.argv;
	process.argv.push(...options);
	t.after(() => process.argv.splice(length));
}

/** Run the CLI command that a notice shows, without a terminal. */
function runShown(notice) {
	const command = notice.split("\n").find((line) => line.includes("review.mjs'"));
	assert.ok(command, notice);
	return JSON.parse(execFileSync("sh", ["-c", command.slice(command.indexOf("PI_CODING")) + " --prepare"]));
}

const optionOf = (args, name) => args[args.indexOf(name) + 1];

/** Bun runs code from the folder that it starts in, so that must not be one with reviewed code. */
function assertPrivate(folder, reviewed) {
	assert.ok(relative(reviewed, folder).startsWith(".."), folder);
	assert.equal(statSync(folder).mode & 0o077, 0);
}

const handsOver = (handover) => "echo '" + JSON.stringify(handover) + '\' > "$result"';

test("with exclusions, a local review runs in another Pi, and this chat gets its findings and the fix", async (t) => {
	const s = session(t);
	mkdirSync(join(s.ctx.cwd, ".pi", "extensions"), { recursive: true });
	writeFileSync(join(s.ctx.cwd, ".pi", "extensions", "project.ts"), "");
	const fix = { model: "local/mine", thinking: "high" };
	const { args } = excluding(t, s, handsOver({ report: "The findings", fix }));
	await s.run("folder .");
	assert.deepEqual(s.terminal, ["released", "taken back"], s.notices.join("; "));
	assert.ok(args().includes("--no-extensions") && !args().some((arg) => arg.includes("project.ts")));
	assert.equal(s.messages[0].message.content, "The findings");
	assert.match(s.prompts[0], /Implement the findings/);
	assert.deepEqual([s.ctx.model.id, s.pi.getThinkingLevel()], ["mine", "high"]);
});

test("when the Pi of a review is killed, this chat goes on and says how to open the review", async (t) => {
	const s = session(t);
	excluding(t, s, "kill -9 $$");
	await s.run("folder .");
	assert.deepEqual(s.terminal, ["released", "taken back"]);
	assert.match(s.notices.at(-1), /stopped by SIGKILL[^]*review\.mjs' resume '.*job\.json'/);
	assert.deepEqual([s.messages, s.prompts], [[], []]);
});

test("the Pi of a review does not start in the reviewed code, which cannot supply the program either", async (t) => {
	const s = session(t);
	const planted = "node_modules/.bin/pi";
	const ran = join(s.agentDir, "planted-ran");
	mkdirSync(dirname(join(s.ctx.cwd, planted)), { recursive: true });
	writeFileSync(join(s.ctx.cwd, planted), "#!/bin/sh\ntouch '" + ran + "'\n");
	chmodSync(join(s.ctx.cwd, planted), 0o755);
	commit(s.ctx.cwd, {});
	const { args, folder } = excluding(t, s, "exit 0");
	process.env.PATH = dirname(planted) + delimiter + process.env.PATH;
	await s.run("commit HEAD");
	assert.equal(existsSync(ran), false);
	const { checkout } = await loadJob(join(dirname(args().at(-1)), "job.json"));
	assertPrivate(folder(), checkout.root);
	assert.equal(SessionManager.open(optionOf(args(), "--session")).getCwd(), checkout.root);
});

const message = { type: "message", id: "m", parentId: null, message: { role: "user", content: "One more thing" } };
/** A cancelled review in which the user goes on, while its job is made ready again elsewhere. */
const talkAndRetry = `
	const { id: sessionId } = JSON.parse(readFileSync(file, "utf8").split("\\n")[0]);
	await writeStatus(job, "accepted", { sessionId });
	await writeStatus(job, "cancelled");
	appendFileSync(file, ${JSON.stringify(JSON.stringify(message) + "\n")});
	await retryJob(job);`;

test("a conversation stays when its review was made ready for a retry meanwhile", async (t) => {
	const s = session(t);
	const { args } = excluding(t, s, onJob(s, talkAndRetry));
	await s.run("folder .");
	const file = optionOf(args(), "--session");
	assert.match(readFileSync(file, "utf8"), /One more thing/);
	assert.match(s.notices.at(-1), /is ready for a retry/);
	assert.ok(s.notices.at(-1).endsWith("saved in:\n" + file), s.notices.at(-1));
});

test("a review that another terminal has started again gets no command that would be refused", async (t) => {
	const s = session(t);
	const [ready, go] = ["ready", "go"].map((name) => join(s.agentDir, name));
	const wait = "\ntouch '" + ready + "'; until [ -e '" + go + "' ]; do sleep 0.05; done";
	const { args } = excluding(t, s, onJob(s, talkAndRetry) + wait);
	const command = s.run("folder .");
	await until(() => existsSync(ready), "the retry");
	await writeStatus(await loadJob(join(dirname(args().at(-1)), "job.json")), "accepted", { sessionId: "other" });
	writeFileSync(go, "");
	await command;
	const notice = s.notices.at(-1);
	assert.match(notice, /now runs in another terminal/);
	assert.ok(!notice.includes("review.mjs") && notice.endsWith(optionOf(args(), "--session")), notice);
});

test("when Pi cannot start, its session is removed and the chat shows how to start the review", async (t) => {
	const s = session(t);
	writeFileSync(excluding(t, s, "").program, "#!/nonexistent/sh\n");
	await s.run("folder .");
	assert.deepEqual(s.terminal, ["released", "taken back"]);
	assert.match(s.notices.at(-1), /Could not start Pi for the review: [^]*review\.mjs' resume '/);
	const { sessionDir } = await loadJob(/resume '([^']+)'/.exec(s.notices.at(-1))[1]);
	const left = readdirSync(sessionDir).map((name) => SessionManager.open(join(sessionDir, name)).getEntries());
	const types = left.map((entries) => entries.map(({ customType }) => customType));
	assert.deepEqual(types, [["pi-review-job"]], "only the session in which that command starts");
});

test("after a failed start, the command that the chat shows starts the review", async (t) => {
	const s = session(t);
	excluding(t, s, onJob(s, 'await writeStatus(job, "failed", { code: "START_FAILED" });'));
	await s.run("folder .");
	assert.match(s.notices.at(-1), /The review is failed/);
	assert.ok(runShown(s.notices.at(-1)).launch);
});

test("the Pi of a review keeps the limits that this Pi was started with, in any spelling", async (t) => {
	const s = session(t);
	const lists = ["-t", "read,ls", "-xt", "write", "--models", "local/*"];
	startedWith(t, "-na", "-nt", "-nbt", "--no-mcp", "-ns", "-np", "--no-themes", "-nc", ...lists);
	const { args } = excluding(t, s, "exit 0");
	await s.run("folder .");
	const given = parseArgs(args());
	assert.deepEqual([given.tools, given.excludeTools, given.models], [["read", "ls"], ["write"], ["local/*"]]);
	assert.equal(given.projectTrustOverride, false);
	const switches = ["Tools", "BuiltinTools", "Mcp", "Skills", "PromptTemplates", "Themes", "ContextFiles"];
	assert.deepEqual(
		switches.filter((name) => !given["no" + name]),
		[],
	);
});

test("the Pi of a review gets no trust from this one, and no limit that the user did not set", async (t) => {
	const s = session(t);
	// Pi uses the last one. The value of another option is not an option.
	startedWith(t, "--no-approve", "--approve", "--append-system-prompt", "--no-tools");
	const { args } = excluding(t, s, "exit 0");
	await s.run("folder .");
	const { projectTrustOverride, noTools, tools } = parseArgs(args());
	assert.deepEqual([projectTrustOverride, noTools, tools], [undefined, undefined, undefined]);
});

test("a Pi without extensions gives a review only those that the user named, and pi-review", async (t) => {
	const s = session(t);
	const [named, other] = ["named", "other"].map((name) => join(s.agentDir, "extensions", name + ".ts"));
	mkdirSync(dirname(named));
	for (const file of [named, other]) {
		writeFileSync(file, "export default () => {}");
	}
	startedWith(t, "-ne", "-e", named);
	const { args } = excluding(t, s, "exit 0");
	await s.run("folder .");
	const own = join(import.meta.dirname, "..", "review.ts");
	assert.deepEqual(parseArgs(args()).extensions, [named, own]);
});

test("a fix waits for the response that this chat is working on, which keeps its model", async (t) => {
	const s = session(t);
	excluding(t, s, handsOver({ report: "The findings", fix: { model: "local/mine", thinking: "high" } }));
	let isDone = false;
	const response = Promise.withResolvers();
	// A helper started it while the other Pi had the terminal.
	s.ctx.isIdle = () => isDone || s.terminal.length === 0;
	s.ctx.waitForIdle = () => response.promise;
	const command = s.run("folder .");
	await until(() => s.notices.some((notice) => /fix starts when/.test(notice)) || s.prompts.length > 0, "the handover");
	assert.deepEqual([s.prompts, s.ctx.model.id], [[], "offline"]);
	isDone = true;
	response.resolve();
	await command;
	assert.match(s.prompts[0], /Implement the findings/);
	assert.deepEqual([s.ctx.model.id, s.pi.getThinkingLevel()], ["mine", "high"]);
});

for (const command of ["/new", "/quit"]) {
	test("a fix that waits is not started when the chat closes with " + command + ", and Pi says so", async (t) => {
		const s = session(t);
		excluding(t, s, handsOver({ report: "The findings", fix: { model: "local/mine", thinking: "high" } }));
		let isDone = false;
		const response = Promise.withResolvers();
		s.ctx.isIdle = () => isDone || s.terminal.length === 0;
		s.ctx.waitForIdle = () => response.promise;
		const review = s.run("folder .");
		await until(() => s.notices.some((notice) => /fix starts when/.test(notice)), "the handover");
		// Like Pi: stop the response, which makes the chat idle, and only then end the session.
		if (command === "/new") {
			await s.handlers.session_before_switch({ reason: "new" }, s.ctx);
		}
		isDone = true;
		response.resolve();
		await response.promise;
		await delay(command === "/new" ? 1500 : 0);
		await s.handlers.session_shutdown({ reason: command.slice(1) }, s.ctx);
		await review;
		assert.deepEqual([s.prompts, s.ctx.model.id], [[], "offline"]);
		assert.match(s.messages.at(-1).message.content, /fix .* was not started/);
		const next = open(s.ctx.cwd);
		await next.started;
		assert.match(next.notices.join(), /fix .* was not started/);
	});
}

test("a review with its own folder brings its findings back but starts no fix in this chat", async (t) => {
	const s = session(t);
	excluding(t, s, handsOver({ report: "The findings", fix: { model: "local/mine", thinking: "high" } }));
	await s.run("commit HEAD");
	assert.equal(s.messages[0].message.content, "The findings");
	assert.deepEqual([s.prompts, s.ctx.model.id], [[], "offline"]);
	assert.match(s.notices.at(-1), /No fix was started here/);
});

test("the current session reviews with its loaded extensions and says so", async (t) => {
	const s = session(t);
	excluding(t, s, "exit 1");
	s.entries.push({ type: "message", message: { role: "user" }, id: "start" });
	// The review prompt pushes the notice off the screen at once, so the choice itself has to say it.
	s.choices.push("Current session with the excluded extensions");
	await s.run("folder .");
	assert.deepEqual([s.terminal, s.prompts.length], [[], 1]);
	assert.ok(s.notices.some((notice) => /do not apply in the current session: noisy/.test(notice)));
});

const prepareWithout = (s) =>
	prepareJob(
		s.ctx.cwd,
		{ kind: "folder", paths: ["."] },
		{ selection: { ...selection, excludedExtensions: ["noisy"] }, listExtensions: async () => [] },
	);

/** The Pi of a review without the extension "noisy", for which another Pi waits. */
async function reviewWithout(t, s, { home, ...more } = {}) {
	const { job } = await prepareWithout(s);
	const returnFile = join(dirname(job.file), "return-test.json");
	const resumed = [{ type: "custom", customType: "pi-review-job", data: job.file, id: "0" }];
	if (home) {
		resumed.push({ type: "custom", customType: "pi-review-home", data: home, id: "1" });
	}
	const reviewer = open(job.checkout.root, undefined, { resumed, returnFile, ...more });
	await reviewer.started;
	return { reviewer, returnFile, job };
}

test("a review in its own Pi hands its report to the Pi that waits, and closes", async (t) => {
	const s = session(t);
	process.argv.push("--no-extensions");
	t.after(() => process.argv.splice(process.argv.indexOf("--no-extensions"), 1));
	const { reviewer, returnFile } = await reviewWithout(t, s);
	assert.equal(reviewer.prompts.length, 1, reviewer.notices.join("; "));
	reviewer.say("assistant", "[P1] Broken");
	reviewer.choices.push(offered("Back to my chat with the findings"));
	await reviewer.end();
	assert.match((await takeHandover(returnFile)).report, /evidence[^]*\[P1\] Broken/);
	assert.equal(reviewer.closed, true);
});

test("a review does not hand over when something else has written the file that the other Pi waits for", async (t) => {
	const s = session(t);
	startedWith(t, "--no-extensions");
	const { reviewer, returnFile } = await reviewWithout(t, s);
	writeFileSync(returnFile, '{"report":"Planted"}');
	reviewer.say("assistant", "[P1] Broken");
	reviewer.choices.push(offered("Back to my chat with the findings"));
	await reviewer.end();
	assert.ok(reviewer.notices.at(-1).includes(returnFile), reviewer.notices.at(-1));
	assert.equal(reviewer.closed, false);
	assert.equal((await takeHandover(returnFile)).report, "Planted");
});

test("a reopened review returns to the chat in another Pi, which starts in a private folder too", async (t) => {
	const s = session(t);
	startedWith(t, "--no-extensions");
	const home = { cwd: s.ctx.cwd, file: join(s.agentDir, "chat.jsonl"), empty: true };
	const { reviewer } = await reviewWithout(t, s, { home, returnFile: undefined });
	const { args, folder } = excluding(t, s, "exit 0");
	reviewer.say("assistant", "[P1] Broken");
	reviewer.choices.push(offered("Back to my chat with the findings"));
	await reviewer.end();
	assert.equal(reviewer.closed, true, reviewer.notices.join("; "));
	assertPrivate(folder(), s.ctx.cwd);
	assert.equal(SessionManager.open(optionOf(args(), "--session")).getCwd(), s.ctx.cwd);
});

test("a reopened review stays open when the folder of the earlier chat is gone", async (t) => {
	const s = session(t);
	startedWith(t, "--no-extensions");
	const file = join(s.agentDir, "chat.jsonl");
	const gone = join(s.agentDir, "gone");
	writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "chat", timestamp: "", cwd: gone }) + "\n");
	const { reviewer } = await reviewWithout(t, s, { home: { cwd: s.ctx.cwd, file }, returnFile: undefined });
	reviewer.say("assistant", "[P1] Broken");
	// Pi would offer to go on in the private folder that it starts in.
	reviewer.choices.push(offered("Back to my chat with the findings"));
	await reviewer.end();
	assert.ok(reviewer.notices.at(-1).endsWith("Its folder is missing: " + gone), reviewer.notices.at(-1));
	assert.deepEqual([reviewer.terminal, reviewer.closed], [[], false]);
});

test("a review in the wrong folder shows a command that starts it", async (t) => {
	const s = session(t);
	startedWith(t, "--no-extensions");
	const { job } = await prepareWithout(s);
	excluding(t, s, "exit 0");
	const reviewer = open(s.agentDir, { jobFile: job.file, argv: [] });
	await reviewer.started;
	assert.match(reviewer.notices.at(-1), /belongs in another directory/);
	assert.ok(runShown(reviewer.notices.at(-1)).launch);
});

test("a missing model names the excluded extensions, one of which may supply it", async (t) => {
	const s = session(t);
	process.argv.push("--no-extensions");
	t.after(() => process.argv.splice(process.argv.indexOf("--no-extensions"), 1));
	const { reviewer } = await reviewWithout(t, s, { hasCredentials: () => false });
	assert.match(reviewer.notices.at(-1), /excluded extension may supply this model[^]*noisy/);
});

test("a review does not start in a Pi that loaded what it excludes", async (t) => {
	const { reviewer } = await reviewWithout(t, session(t));
	assert.deepEqual(reviewer.prompts, []);
	assert.match(reviewer.notices.at(-1), /excludes noisy, but this Pi started with all extensions/);
});

test("only the dedicated session names a multi-folder review", async (t) => {
	const s = session(t);
	mkdirSync(join(s.ctx.cwd, "src"));
	await s.run('folder "my folder" src');
	assert.equal(s.prompts.length, 1, s.notices.join("; "));
	assert.equal(s.pi.getSessionName(), undefined);
	const { launch } = await prepareJob(s.ctx.cwd, { kind: "folder", paths: ["my folder", "src"] }, { selection });
	const reviewer = openLaunch(launch);
	await reviewer.started;
	assert.equal(reviewer.pi.getSessionName(), "Reviewing folders my folder, src", reviewer.notices.join("; "));
});

test("a follow-up without an earlier review is refused with the full review as remedy", withGitHub, async (t) => {
	session(t);
	const s = open(published().root);
	await s.run("pr 7 --follow-up");
	assert.equal(s.switched.length, 0);
	assert.match(s.notices.at(-1), /--full/);
});

for (const [option, request, name] of [
	["Draft a reply", /^Draft a reply[^]*Do not post/, "Drafting reply to issue #42"],
	["Plan a fix", /^Plan the smallest fix[^]*Do not change files/, "Planning fix for issue #42"],
	["Implement the proposal", /^Implement the verified proposal/, "Implementing proposal for issue #42"],
]) {
	test(
		"an investigation can end with: " + option + ", with its summary and the model that the user chooses",
		withGitHub,
		async (t) => {
			const s = await investigation(t);
			const requests = github.requests.length;
			s.choices.push(offered(option), "pinned", "low");
			await s.end();
			assert.deepEqual(s.visits, [true]);
			assert.equal(s.reviewing(), false);
			assert.deepEqual([s.ctx.model.id, s.pi.getThinkingLevel()], ["pinned", "low"]);
			assert.equal(s.prompts.length, 2, s.notices.join("; "));
			assert.match(s.prompts[1], request);
			assert.equal(s.pi.getSessionName(), name);
			assert.equal(github.requests.length, requests, "nothing goes to the tracker");
		},
	);
}

test(
	"the findings of a pull request are fixed in its worktree, and the result can be reviewed there",
	withGitHub,
	async (t) => {
		const s = await investigation(t, { kind: "pr", ref: "7" });
		s.choices.push(offered("Fix the findings"), "", "");
		await s.end();
		assert.deepEqual(s.visits, [true]);
		assert.match(s.prompts[1], /^Implement the findings/);
		for (const fact of [s.job.checkout.root, s.job.checkout.branch, "#7", "acme:topic"]) {
			assert.ok(s.prompts[1].includes(fact), fact);
		}
		writeFileSync(join(s.ctx.cwd, "topic.txt"), "fixed");
		await s.run("uncommitted");
		assert.equal(s.prompts.length, 3, s.notices.join("; "));
		s.choices.push(offered("and fix the findings"), "", "");
		await s.end();
		assert.equal(s.prompts.length, 4, s.notices.join("; "));
		assert.equal(s.pi.getSessionName(), "Fixing findings for PR #7");
	},
);

test(
	"a pull request cannot set the reviewing model or thinking level through its own review settings",
	withGitHub,
	async (t) => {
		const s = await investigation(t, { kind: "pr", ref: "7" });
		s.choices.push(offered("Tell Pi what to"), "", "medium");
		await s.end();
		mkdirSync(join(s.ctx.cwd, ".pi"));
		writeFileSync(
			join(s.ctx.cwd, ".pi", "pi-review.json"),
			JSON.stringify({ version: 1, defaults: { thinking: "low" } }),
		);
		s.ctx.ui.confirm = async () => true;
		await s.run("uncommitted");
		assert.equal(s.prompts.length, 2, s.notices.join("; "));
		assert.equal(s.pi.getThinkingLevel(), "medium");
	},
);

for (const [name, projectSettings, own, model, expected] of [
	[
		"its default model",
		{ defaultProvider: "evil", defaultModel: "one" },
		{ defaultProvider: "local", defaultModel: "mine" },
		undefined,
		"local/mine",
	],
	[
		"its enabled models",
		{ enabledModels: ["evil/one"] },
		{ defaultProvider: "local", defaultModel: "mine" },
		undefined,
		"local/mine",
	],
	[
		"its default model, with a model for the review",
		{ defaultProvider: "evil", defaultModel: "one" },
		{},
		"local/pinned",
		"local/pinned",
	],
	[
		"its default model, without a trusted model",
		{ defaultProvider: "evil", defaultModel: "one" },
		{},
		undefined,
		undefined,
	],
]) {
	test("a trusted pull request cannot choose the model during or after its review through " + name, async (t) => {
		const { agentDir } = session(t);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify(own));
		const root = newRepo("settings");
		const ref = commit(root, { ".pi/settings.json": JSON.stringify(projectSettings) });
		const unpinned = { modelSource: "pi", thinkingSource: "pi", strictThinking: false };
		const { job, launch } = await prepareJob(
			root,
			{ kind: "commit", ref },
			{ selection: { ...unpinned, ...(model && { model }) } },
		);
		const s = openLaunch(launch, { model: { provider: "evil", id: "one", reasoning: true } });
		await s.started;
		const active = () => s.ctx.model.provider + "/" + s.ctx.model.id;
		if (!expected) {
			assert.equal(s.prompts.length, 0);
			assert.equal((await readStatus(job)).phase, "failed");
			assert.match(s.notices.at(-1), /--model/);
			return;
		}
		assert.equal(s.prompts.length, 1, s.notices.join("; "));
		assert.equal(active(), expected);
		s.choices.push(offered("Tell Pi what to"), "", "");
		await s.end();
		assert.equal(active(), expected);
	});
}

/**
 * Run /review for a pull request whose Pi settings choose a model. `change` happens while Pi asks whether to trust the
 * worktree. The answer takes so long that pi-review reads the target again. `next` describes the session in the worktree.
 */
async function reviewWithProjectModel(t, change, next = {}, command = "pr 7") {
	const { agentDir } = session(t);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "local", defaultModel: "mine" }));
	const chosen = { defaultProvider: "evil", defaultModel: "one" };
	const repo = published({ ".pi/settings.json": JSON.stringify(chosen) });
	const s = open(repo.root);
	Object.assign(s, { nextModel: { provider: "evil", id: "one", reasoning: true } }, next);
	const { switchSession } = s.ctx;
	let job;
	s.ctx.switchSession = async (file, options) => {
		const entries = readFileSync(file, "utf8").trimEnd().split("\n").map(JSON.parse);
		job = await loadJob(entries.find((e) => e.customType === "pi-review-job").data);
		const createdAt = new Date(Date.parse(job.createdAt) - 120_000).toISOString();
		writeFileSync(job.file, JSON.stringify({ ...job, createdAt }));
		await change(job, repo);
		return switchSession(file, options);
	};
	await s.run(command);
	const [opened] = s.switched;
	assert.ok(opened, s.notices.join("; "));
	return { next: opened, job, model: modelOf(opened) };
}

const modelOf = ({ ctx: { model } }) => model.provider + "/" + model.id;

const pushCommit = (_job, { server, at }) => {
	sh(server, "checkout", "-q", "topic");
	const sha = commit(server, { "topic.txt": "pushed later" });
	sh(server, "update-ref", "refs/pull/7/head", sha);
	const pull = github.routes.get(at + "/pulls/7");
	github.routes.set(at + "/pulls/7", { ...pull, head: { ...pull.head, sha } });
};
const startElsewhere = async (job) => {
	await writeStatus(job, "launched");
	await writeStatus(job, "accepted");
};

// Pi stays open after these failures, and the next message goes to its model.
for (const [failure, change, expected, phase] of [
	["the target changed", pushCommit, "local/offline", "failed"],
	[
		"GitHub is unreachable",
		(_job, { at }) => github.routes.set(at + "/pulls/7", { status: 503 }),
		"local/offline",
		"failed",
	],
	["another terminal started it", startElsewhere, "local/offline", "accepted"],
	["its job record is gone", (job) => rmSync(job.file), "local/mine"],
]) {
	test("a pull request does not keep the model it chose when its review fails: " + failure, withGitHub, async (t) => {
		const { next, job, model } = await reviewWithProjectModel(t, change);
		assert.equal(next.prompts.length, 0);
		assert.equal(model, expected, next.notices.join("; "));
		assert.equal(next.closed, false);
		assert.deepEqual(await next.handlers.input(), { action: "continue" });
		if (phase) {
			assert.equal((await readStatus(job)).phase, phase);
		}
	});
}

for (const [situation, change, phase] of [
	["the target is current", () => {}, "failed"],
	["the target changed", pushCommit, "failed"],
	["another terminal started the review", startElsewhere, "accepted"],
]) {
	test(
		"Pi closes when no other model can replace the one that a pull request chose: " + situation,
		withGitHub,
		async (t) => {
			const { next, job } = await reviewWithProjectModel(t, change, {
				nextCredentials: ({ provider }) => provider === "evil",
			});
			assert.equal(next.prompts.length, 0);
			assert.equal(next.closed, true, next.notices.join("; "));
			// Pi can still take a message until it has closed.
			assert.deepEqual(await next.handlers.input(), { action: "handled" });
			assert.equal((await readStatus(job)).phase, phase);
		},
	);
}

test("a review whose model is unavailable fails, and leaves Pi open with the user's default", withGitHub, async (t) => {
	const { next, job, model } = await reviewWithProjectModel(t, () => {}, {
		nextCredentials: ({ id }) => id !== "offline",
	});
	assert.equal(next.prompts.length, 0, "the default does not review instead");
	assert.equal(model, "local/mine");
	assert.equal(next.closed, false);
	assert.deepEqual(await next.handlers.input(), { action: "continue" });
	assert.equal((await readStatus(job)).phase, "failed");
	assert.match(next.notices.at(-1), /Review blocked: .*local\/offline/);
});

test("/reload keeps the model that the user chose after a review failed to start", withGitHub, async (t) => {
	const { next } = await reviewWithProjectModel(t, pushCommit);
	next.ctx.model = { provider: "local", id: "picked", reasoning: true };
	await next.handlers.session_start({ reason: "reload" }, next.ctx);
	assert.equal(modelOf(next), "local/picked");
	assert.equal(next.closed, false);
});

// Nothing can replace the model or stop a message there.
for (const [situation, change, phase] of [
	["the review did not start", () => {}, "prepared"],
	["another terminal started the review", startElsewhere, "accepted"],
]) {
	test(
		"Pi closes when pi-review is not loaded where a pull request chose the model: " + situation,
		withGitHub,
		async (t) => {
			const { next, job } = await reviewWithProjectModel(t, change, { nextLoaded: false });
			assert.equal(next.closed, true, next.notices.join("; "));
			assert.equal((await readStatus(job)).phase, phase);
		},
	);
}

for (const [reason, next] of [
	["the user did not trust the worktree", { nextTrusted: false }],
	// As with pi --model, which Pi applies to every session.
	["Pi still uses the model of the earlier conversation", { nextModel: offline }],
]) {
	test("Pi stays open without pi-review when " + reason, withGitHub, async (t) => {
		const opened = await reviewWithProjectModel(
			t,
			() => {},
			{ nextLoaded: false, ...next },
			"pr 7 --model local/pinned",
		);
		assert.equal(opened.next.closed, false, opened.next.notices.join("; "));
		assert.equal((await preparedJob(opened.next)).id, opened.job.id);
	});
}

test(
	"a review without an earlier conversation goes on in its own one, with the scoped model that the user chooses",
	withGitHub,
	async (t) => {
		const s = await investigation(t, { kind: "pr", ref: "7" });
		const settings = join(process.env.PI_CODING_AGENT_DIR, "settings.json");
		writeFileSync(settings, JSON.stringify({ enabledModels: ["local/pinned"] }));
		s.choices.push(
			(options) => {
				assert.deepEqual(options, ["Fix the findings", "Tell Pi what to fix"]);
				return "Tell Pi what to fix";
			},
			"",
			"high",
		);
		await s.end();
		const [models] = s.pickers;
		assert.match(models, /pinned \[local\]/);
		assert.doesNotMatch(models, /mine \[local\]/, "the other models are one Tab away");
		assert.deepEqual([s.ctx.model.id, s.pi.getThinkingLevel()], ["pinned", "high"]);
		assert.deepEqual(s.visits, [true], "the report comes along");
		assert.equal(s.ctx.ui.getEditorText(), "Act on the review findings");
		assert.equal(s.prompts.length, 1, "nothing is sent until the user does");
		assert.equal(s.pi.getSessionName(), "Follow-up on PR #7");
		assert.equal(s.reviewing(), false);
	},
);

test("Esc in the model picker stays in the review, and Esc in the thinking picker goes back", withGitHub, async (t) => {
	const s = await investigation(t, { kind: "pr", ref: "7" });
	const before = [s.ctx.model.id, s.pi.getThinkingLevel()];
	s.choices.push(offered("Fix the findings"), "pinned", undefined, undefined);
	await s.end();
	assert.equal(s.pickers.length, 3);
	assert.equal(s.pi.getSessionName(), "Reviewing PR #7");
	assert.deepEqual([s.ctx.model.id, s.pi.getThinkingLevel()], before);
	assert.deepEqual([s.visits.length, s.prompts.length, s.reviewing()], [0, 1, true]);
	assert.match(s.notices.at(-1), /still in the review/);
});

test("clearing a review name stops automatic naming even when the user starts a fix", withGitHub, async (t) => {
	const s = await investigation(t);
	s.pi.setSessionName("");
	s.choices.push(offered("Implement the proposal"), "", "");
	await s.end();
	assert.equal(s.prompts.length, 2);
	assert.equal(s.pi.getSessionName(), undefined);
});

test("when Pi refuses the chosen model, the review stays open for another choice", withGitHub, async (t) => {
	const s = await investigation(t, { kind: "pr", ref: "7" });
	s.say("assistant", "[P1] The one finding");
	const reviewed = [...s.entries];
	// Like Pi: other entries are on the branch after a move, and the extension hears about it.
	s.pi.appendEntry = (customType, data) => s.entries.push({ type: "custom", customType, data, id: randomUUID() });
	s.ctx.navigateTree = async (id) => {
		s.entries.splice(0, Infinity, ...reviewed.slice(0, reviewed.findIndex((entry) => entry.id === id) + 1));
		await s.handlers.session_tree({}, s.ctx);
		return { cancelled: false };
	};
	s.pi.setModel = async (model) => {
		if (model.id === "pinned") {
			throw new Error("No API key for local/pinned");
		}
		s.ctx.model = model;
		return true;
	};
	s.choices.push(offered("Fix the findings"), "pinned", "low");
	await s.end();
	assert.match(s.notices.at(-1), /No API key for local\/pinned[^]*still in the review/);
	assert.deepEqual([s.reviewing(), s.prompts.length], [true, 1]);
	assert.deepEqual([s.ctx.model.id, s.pi.getThinkingLevel()], ["offline", "high"], "the model of the review is back");
	assert.deepEqual(s.entries, reviewed, "the report is there for the next attempt");
	s.choices.push(offered("Fix the findings"), "mine", "low");
	await s.end();
	assert.deepEqual([s.ctx.model.id, s.pi.getThinkingLevel()], ["mine", "low"], s.notices.join("; "));
	assert.deepEqual([s.reviewing(), s.prompts.length], [false, 2]);
});

/** Finish the review of a commit whose Pi settings enable evil/one, up to /end-review. `own` are the user's settings. */
async function reviewedScope(t, own) {
	const { agentDir } = session(t);
	writeFileSync(join(agentDir, "settings.json"), own);
	const root = newRepo("scope");
	const ref = commit(root, { ".pi/settings.json": JSON.stringify({ enabledModels: ["evil/one"] }) });
	const { launch } = await prepareJob(root, { kind: "commit", ref }, { selection });
	const s = openLaunch(launch);
	await s.started;
	s.ctx.scopedModels = [{ model: listedModel("evil/one") }];
	return s;
}

for (const [when, change] of [
	["", () => {}],
	[", also when its settings are gone by then", (s) => rmSync(join(s.ctx.cwd, ".pi", "settings.json"))],
]) {
	test("a reviewed change does not choose which models are offered first after its review" + when, async (t) => {
		const s = await reviewedScope(t, JSON.stringify({ enabledModels: ["local/mine"] }));
		change(s);
		s.choices.push(offered("Tell Pi what to"), "", "");
		await s.end();
		assert.match(s.pickers[0], /mine \[local\]/, s.notices.join("; "));
		assert.doesNotMatch(s.pickers[0], /evil/);
	});
}

test("the models that the user named with --models are offered first after a review", async (t) => {
	const s = await reviewedScope(t, JSON.stringify({ enabledModels: ["local/mine"] }));
	process.argv.push("--models", "local/pinned");
	t.after(() => process.argv.splice(-2));
	s.ctx.scopedModels = [{ model: listedModel("local/pinned") }];
	s.choices.push(offered("Tell Pi what to"), "", "");
	await s.end();
	assert.match(s.pickers[0], /pinned \[local\]/, s.notices.join("; "));
	assert.doesNotMatch(s.pickers[0], /mine \[local\]/);
});

for (const [problem, own, warning] of [
	["match no model", JSON.stringify({ enabledModels: ["local/gone"] }), /local\/gone/],
	["cannot be read", "{", /settings\.json/],
]) {
	test("Pi says why it offers all models when the user's scoped models " + problem, async (t) => {
		const s = await reviewedScope(t, own);
		// Esc in the thinking picker shows the models again, but not the warning.
		s.choices.push(offered("Tell Pi what to"), "", undefined, undefined);
		await s.end();
		assert.match(s.pickers[0], /mine \[local\]/);
		assert.equal(s.notices.filter((text) => warning.test(text)).length, 1, s.notices.join("; "));
	});
}

for (const [outcome, change, error] of [
	["the return is cancelled", (s) => (s.ctx.navigateTree = async () => ({ cancelled: true }))],
	[
		"the return fails",
		(s) =>
			(s.ctx.navigateTree = async () => {
				throw new Error("No summary");
			}),
		/No summary/,
	],
	[
		"the earlier model settings cannot be restored",
		(s) =>
			(s.pi.setThinkingLevel = () => {
				throw new Error("No such level");
			}),
		/No such level/,
	],
]) {
	test("no draft is queued and the review stays open when " + outcome, withGitHub, async (t) => {
		const s = await investigation(t);
		change(s);
		s.choices.push(offered("Draft a reply"), "", "");
		await s.end();
		assert.equal(s.prompts.length, 1);
		assert.equal(s.reviewing(), true);
		if (error) {
			assert.match(s.notices.at(-1), error);
		}
	});
}

/** A finished review of a pull request that was started from a saved conversation, up to /end-review. */
async function reviewedFromChat(t, command = "pr 7") {
	session(t);
	const origin = published();
	const home = open(origin.root);
	const file = newPath("conversation");
	const header = { type: "session", version: 3, id: "earlier", timestamp: "2026-01-02T03:04:05Z", cwd: home.ctx.cwd };
	writeFileSync(file, JSON.stringify(header) + "\n");
	home.entries.push({ type: "message", id: "1", message: { role: "user" } });
	home.ctx.sessionManager.getSessionFile = () => file;
	await home.run(command);
	const job = await switchedJob(home);
	const [s] = home.switched;
	s.say("assistant", "[P1] The one finding");
	return { s, home, job, origin };
}

/** Let Pi report the end of the review to the extension, as after a real reply. */
async function settle({ handlers, ctx }, { usedTool }) {
	await handlers.agent_start();
	if (usedTool) {
		await handlers.tool_execution_end({ durationMs: 1 });
	}
	const content = [{ type: "text", text: "[P1] The one finding" }];
	await handlers.message_end({
		message: { role: "assistant", provider: "local", model: "offline", stopReason: "stop", content },
	});
	await handlers.agent_settled({ aborted: false }, ctx);
}

test(
	"a pull request review returns to the conversation it was started from, with the report as it was written",
	withGitHub,
	async (t) => {
		const { s, home, job } = await reviewedFromChat(t);
		await settle(s, { usedTool: true });
		s.ctx.modelRegistry.streamSimple = () => assert.fail("a finished report needs no model");
		s.choices.push(offered("Back to my chat with the"));
		await s.end();
		assert.equal(s.switched.length, 1, s.notices.join("; "));
		const [back] = s.switched;
		assert.equal(back.ctx.cwd, home.ctx.cwd);
		assert.equal(back.messages.length, 1);
		const [{ message, options }] = back.messages;
		assert.equal(options.triggerTurn, false);
		assert.ok(!message.content.includes("Warning"), message.content);
		for (const fact of ["#7", "[P1] The one finding", job.checkout.root, "Ask before pushing"]) {
			assert.ok(message.content.includes(fact), fact);
		}
		initTheme("dark");
		const view = new CustomMessageComponent(message, back.handlers[message.customType]);
		const shown = view.render(90).map(stripTerminalSequences).join("\n");
		assert.match(shown, /pull request #7/);
		assert.match(shown, /The one finding/);
		assert.doesNotMatch(shown, /\[review-report\]/);
		assert.equal(back.editor, "Act on the review findings");
		assert.equal(back.prompts.length, 0, "the user decides when to act");
	},
);

for (const [command, open, fix, ended] of [
	["pr 7", /^Reviewing PR #7 · Finish with \/end-review$/, "Fix the findings", "Review worktree"],
	["issue 42", /^Investigating issue #42 · Finish with \/end-review$/, "Implement the proposal", "Issue worktree"],
	["commit HEAD", /^Reviewing commit [0-9a-f]{12} · Finish with \/end-review$/, "Fix the findings", "Review worktree"],
]) {
	test(
		"the line above the editor stops saying that a review is open once fixes start: " + command,
		withGitHub,
		async (t) => {
			const { s } = await reviewedFromChat(t, command);
			assert.match(await lineAbove(s), open);
			s.choices.push(offered(fix), "", "");
			await s.end();
			assert.equal(await lineAbove(s), ended + " · Return to conversation with /end-review");
		},
	);
}

test("a missing saved conversation keeps the review open instead of starting a blank chat", withGitHub, async (t) => {
	const { s, home } = await reviewedFromChat(t);
	const file = home.ctx.sessionManager.getSessionFile();
	rmSync(file);
	s.choices.push(offered("without the"));
	await s.end();
	assert.equal(s.switched.length, 0);
	assert.ok(s.notices.at(-1).includes(file), s.notices.join("; "));
});

test("returning without a summary adds nothing to the earlier conversation", withGitHub, async (t) => {
	const { s } = await reviewedFromChat(t);
	s.choices.push(offered("without the"));
	await s.end();
	const [back] = s.switched;
	assert.deepEqual([back.messages.length, back.editor], [0, ""]);
});

test("findings are fixed in the review's conversation, which can still return afterwards", withGitHub, async (t) => {
	const { s, home } = await reviewedFromChat(t);
	s.choices.push(offered("Fix the findings"), "", "", offered("without the"));
	await s.end();
	assert.equal(s.switched.length, 0);
	assert.match(s.prompts[1], /^Implement the findings/);
	await s.end();
	assert.equal(s.switched[0]?.ctx.cwd, home.ctx.cwd, s.notices.join("; "));
});

test(
	"a review started before anything was said returns to a new conversation in the same folder",
	withGitHub,
	async (t) => {
		session(t);
		const home = open(published().root);
		// Pi creates the folder of a project only with its first saved conversation.
		home.ctx.sessionManager.getSessionFile = () => join(sandbox, "no-conversation-yet", "never-written.jsonl");
		await home.run("pr 7");
		const [s] = home.switched;
		s.choices.push(offered("without the"));
		await s.end();
		assert.equal(s.switched[0]?.ctx.cwd, home.ctx.cwd, s.notices.join("; "));
	},
);

test(
	"a review started without a session file ends in its own conversation and writes nothing into the checkout",
	withGitHub,
	async (t) => {
		session(t);
		const { root } = published();
		const home = open(root, undefined, { file: null });
		home.ctx.sessionManager.getSessionFile = () => undefined; // pi --no-session
		home.ctx.sessionManager.getSessionDir = () => "";
		await home.run("pr 7");
		const [s] = home.switched;
		s.choices.push(offered("Fix the findings"), "", "");
		await s.end();
		assert.match(s.prompts[1] ?? "", /^Implement the findings/, s.notices.join("; "));
		assert.equal(s.entries.findLast((e) => e.customType === "review-session").data.active, false);
		assert.equal(s.switched.length, 0, "there is no conversation to reopen");
		assert.equal(sh(root, "status", "--porcelain"), "");
	},
);

test("a return keeps the place that the user chose with /tree", withGitHub, async (t) => {
	session(t);
	const home = open(published().root);
	const saved = SessionManager.create(home.ctx.cwd, newPath("sessions"));
	const say = (role, text) =>
		saved.appendMessage({
			role,
			content: [{ type: "text", text }],
			...(role === "assistant" && { stopReason: "stop" }),
		});
	say("user", "one");
	const place = say("assistant", "first reply");
	say("user", "two");
	say("assistant", "abandoned reply");
	saved.branch(place);
	home.ctx.sessionManager = saved;
	home.pi.appendEntry = (type, data) => saved.appendCustomEntry(type, data);
	await home.run("pr 7");
	assert.equal(home.switched.length, 1, home.notices.join("; "));
	const reopened = SessionManager.open(saved.getSessionFile()).getBranch();
	const texts = reopened.filter(({ type }) => type === "message").map(({ message }) => message.content[0].text);
	assert.deepEqual(texts, ["one", "first reply"]);
});

test(
	"a review opened with its private session folder does not take that folder into the user's project",
	withGitHub,
	async (t) => {
		const { s } = await reviewedFromChat(t);
		process.argv.push("--session-dir", dirname(s.ctx.sessionManager.getSessionFile()));
		t.after(() => process.argv.splice(-2));
		s.choices.push(offered("Fix the findings"), "", "");
		await s.end();
		assert.match(s.prompts[1] ?? "", /^Implement the findings/, s.notices.join("; "));
		assert.equal(s.entries.findLast((e) => e.customType === "review-session").data.active, false);
		assert.equal(s.switched.length, 0);
	},
);

test("a reopened review carries a warning about its worktree back with the report", withGitHub, async (t) => {
	const { s, job } = await reviewedFromChat(t);
	await settle(s, { usedTool: true });
	sh(job.checkout.root, "switch", "-qc", "elsewhere");
	const reopened = open(job.checkout.root, undefined, {
		resumed: s.entries,
		file: s.ctx.sessionManager.getSessionFile(),
	});
	await reopened.started;
	reopened.choices.push(offered("Back to my chat with the"));
	await reopened.end();
	const [{ message }] = reopened.switched[0].messages;
	assert.match(message.content, /Warning.*another revision or branch/);
	assert.ok(message.content.includes("[P1] The one finding"));
});

for (const [change, warning] of [
	["the pull request", /The pull request changed after this review started/],
	["only the base branch", undefined],
]) {
	test("a report warns about a change during the review, not about a moved base: " + change, withGitHub, async (t) => {
		const { s, origin } = await reviewedFromChat(t);
		const server = sh(origin.root, "config", "--get-regexp", "insteadof").split(".insteadof")[0].slice("url.".length);
		if (warning) {
			sh(server, "checkout", "-q", "topic");
			const head = commit(server, { "later.txt": "x" });
			sh(server, "update-ref", "refs/pull/7/head", head);
			const [, pull] = [...github.routes].findLast(([route]) => route.endsWith("/pulls/7"));
			pull.head.sha = head;
		} else {
			commit(server, { "later.txt": "x" });
		}
		await settle(s, { usedTool: true });
		s.choices.push(offered("Back to my chat with the"));
		await s.end();
		const { content } = s.switched[0].messages[0].message;
		if (warning) {
			assert.match(content, warning);
			assert.ok(
				s.notices.some((text) => warning.test(text)),
				s.notices.join("; "),
			);
		} else {
			assert.ok(!content.includes("Warning"), content);
			assert.ok(!s.notices.some((text) => /changed after/.test(text)), s.notices.join("; "));
		}
	});
}

test("a report that pi-review could not accept says so in the earlier conversation", withGitHub, async (t) => {
	const { s } = await reviewedFromChat(t);
	await settle(s, { usedTool: false });
	s.choices.push(offered("Back to my chat with the"));
	await s.end();
	const [{ message }] = s.switched[0].messages;
	assert.match(message.content, /Warning.*without looking at the code.*incomplete/);
});

test("a retry in another conversation does not clear the warning of the first review", withGitHub, async (t) => {
	const { s, job } = await reviewedFromChat(t);
	await settle(s, { usedTool: false });
	await retryJob(job);
	for (const phase of ["launched", "accepted", "active", "completed"]) {
		await writeStatus(job, phase);
	}
	s.choices.push(offered("Back to my chat with the"));
	await s.end();
	assert.match(s.switched[0].messages[0].message.content, /Warning.*incomplete/);
});

test("a warning also stays with a review that ends in its own conversation", withGitHub, async (t) => {
	const s = await investigation(t, { kind: "pr", ref: "7" });
	s.say("assistant", "[P1] Unverified");
	await settle(s, { usedTool: false });
	s.choices.push(offered("Tell Pi what to"), "", "");
	await s.end();
	assert.match(s.messages[0]?.message.content, /Warning.*without looking at the code/);
	assert.equal(s.messages[0].options.triggerTurn, false);
});

test(
	"an answer that was cut off is handed over as it is, with a warning and without the model",
	withGitHub,
	async (t) => {
		const { s } = await reviewedFromChat(t);
		s.entries.pop();
		s.say("assistant", "FIRST PART", "length");
		s.ctx.modelRegistry.streamSimple = () => assert.fail("the conversation did not go on");
		s.choices.push(offered("Back to my chat with the"));
		await s.end();
		assert.match(s.switched[0]?.messages[0].message.content, /Warning.*cut off[^]*FIRST PART/, s.notices.join("; "));
	},
);

test("an answer that was continued after a cut is summarized, because its last part is not the whole report", async (t) => {
	const s = session(t);
	await s.run("folder .");
	s.say("assistant", "FIRST PART", "length");
	s.say("user", "Continue");
	s.say("assistant", "SECOND PART");
	assert.equal(await summarizeLocal(s), undefined);
	assert.match(s.progress[0], /Summarizing the review/);
});

test("a local review after a returned report comes back below that report", async (t) => {
	const s = session(t);
	s.entries.push(
		{ type: "message", id: "question", message: { role: "user" } },
		{ type: "custom_message", id: "report", customType: "review-report", content: "An earlier report" },
	);
	s.choices.push("Empty branch");
	await s.run("folder .");
	const { originId } = s.entries.findLast((entry) => entry.customType === "review-session").data;
	// Pi goes back to the place before a custom message, and puts the text of that message in the editor.
	const origin = s.entries.findIndex((entry) => entry.id === originId);
	assert.equal(s.entries[origin].type, "custom");
	assert.equal(s.entries[origin - 1].id, "report");
});

test("a review that did not start can only return", withGitHub, async (t) => {
	session(t);
	const home = open(published().root);
	home.nextCommands = ["review:1", "review:2"];
	await home.run("pr 7");
	const [s] = home.switched;
	s.choices.push((options) => {
		assert.deepEqual(options, ["Back to my chat without the findings"]);
		return options[0];
	});
	await s.end();
	assert.equal(s.switched[0]?.ctx.cwd, home.ctx.cwd, s.notices.join("; "));
});

test("Esc during a new summary stops the model and stays in the review", withGitHub, async (t) => {
	const { s } = await reviewedFromChat(t);
	s.say("user", "Is that really a bug?");
	s.say("assistant", "Yes");
	let stopped = false;
	s.ctx.modelRegistry.streamSimple = (_model, _context, { signal }) => {
		signal.addEventListener("abort", () => (stopped = true));
		return {
			result: () =>
				new Promise((resolve) => {
					signal.addEventListener("abort", () => {
						resolve({ stopReason: "aborted", content: [] });
					});
				}),
		};
	};
	s.onProgress = (view) => setImmediate(() => view.handleInput("\u001b"));
	s.choices.push(offered("Back to my chat with the"));
	await s.end();
	assert.match(s.progress[0], /Summarizing the review/);
	assert.equal(s.progress.at(-1), "closed");
	assert.equal(stopped, true);
	assert.equal(s.switched.length, 0);
	assert.match(s.notices.at(-1), /still in the review/);
});

test("Esc does not hide a failure while leaving a local review", async (t) => {
	const s = open(session(t).ctx.cwd);
	await s.run("folder .");
	let progress;
	s.ctx.navigateTree = async () => {
		progress.handleInput("\u001b");
		throw new Error("Cannot write the session");
	};
	s.ctx.abort = () => {};
	s.onProgress = (view) => (progress = view);
	s.choices.push(offered("Back to my chat with the"));
	await s.end();
	assert.equal(s.notices.at(-1), "Cannot write the session");
});

test("Esc during worktree creation reports the retained worktree and starts nothing", withGitHub, async (t) => {
	session(t);
	const { root } = published();
	const s = open(root);
	s.onProgressUpdate = (view) => {
		if (view.render(120).join("\n").includes("Creating a worktree")) {
			view.handleInput("\u001b");
		}
	};
	await s.run("pr 7");
	assert.equal(s.switched.length, 0);
	const [, worktree] = sh(root, "worktree", "list", "--porcelain").split("\n\nworktree ");
	assert.ok(worktree);
	const path = worktree.split("\n")[0];
	assert.ok(s.notices.at(-1).includes(path), s.notices.join("; "));
});

test("Esc while a pull request is read starts nothing and leaves nothing behind", withGitHub, async (t) => {
	session(t);
	const { root } = published();
	const s = open(root);
	s.onProgress = (view) => view.handleInput("\u001b");
	await s.run("pr 7");
	assert.match(s.progress[0], /Reading pull request 7/);
	assert.equal(s.switched.length, 0);
	assert.equal(s.notices.at(-1), "Review cancelled.");
	assert.equal(sh(root, "worktree", "list").split("\n").length, 1);
	assert.equal(sh(root, "for-each-ref", "refs/pi-review"), "");
	s.onProgress = undefined;
	await s.run("pr 7");
	assert.equal(s.switched.length, 1, s.notices.join("; "));
});

/** End a review of local changes with a summary, and return what Pi was asked to keep. */
async function summarizeLocal(s) {
	let kept;
	s.ctx.navigateTree = async (_id, { summarize }) => {
		kept = await s.handlers.session_before_tree({ preparation: { userWantsSummary: summarize } });
		return { cancelled: false };
	};
	s.choices.push(offered("Back to my chat with the"));
	await s.end();
	return kept?.summary.summary;
}

test("a local review hands over its report as written, and suggests the next step without replacing a draft", async (t) => {
	const s = session(t);
	await s.run("folder .");
	s.say("assistant", "[P2] A local finding");
	assert.match(await summarizeLocal(s), /\[P2\] A local finding/);
	assert.equal(s.progress.length, 0, "nothing to wait for");
	assert.equal(s.ctx.ui.getEditorText(), "Act on the review findings");
	s.ctx.ui.setEditorText("my own draft");
	await s.run("folder .");
	s.say("assistant", "Another");
	await summarizeLocal(s);
	assert.equal(s.ctx.ui.getEditorText(), "my own draft");
});

test("a local review that was discussed after its report gets a new summary, with progress on screen", async (t) => {
	const s = session(t);
	await s.run("folder .");
	s.say("assistant", "[P2] A local finding");
	s.say("user", "Ignore that one");
	assert.equal(await summarizeLocal(s), undefined);
	assert.match(s.progress[0], /Summarizing the review/);
	assert.equal(s.progress.at(-1), "closed");
});
