import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
	TUI_KEYBINDINGS,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { readProjectSettings, readSettings, resolveSettings, settingsPath, updateSettings } from "../src/settings.mjs";
import {
	applySelection,
	chooseProfile,
	configureSettings,
	currentSelection,
	restoreSelection,
} from "../src/extension/settings-ui.ts";
import { modelRuntime } from "./support/models.mjs";

initTheme("dark");

const MODELS = [
	{ provider: "acme", id: "deep", name: "Deep", reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" } },
	{ provider: "acme", id: "basic", name: "Basic", reasoning: true },
	{ provider: "acme", id: "plain", name: "Plain", reasoning: false },
	{ provider: "router", id: "vendor/model:free", name: "Routed", reasoning: true },
	{ provider: "locked", id: "model", name: "No credentials", reasoning: true },
];
const ENTER = "\r";
const ESCAPE = "\u001b";

/**
 * Follows AgentSession in Pi 1.12.0: setModel resets thinking to Pi's default, thinking levels are clamped to the
 * model, and setModel resolves to false without credentials.
 */
function fakePi({ model = "acme/deep", thinking = "max", defaultThinking = "medium", mode = "tui" } = {}) {
	const find = (provider, id) => MODELS.find((candidate) => candidate.provider === provider && candidate.id === id);
	const byRef = (ref) => MODELS.find((candidate) => candidate.provider + "/" + candidate.id === ref);
	const isConfigured = (candidate) => candidate.provider !== "locked";
	const session = {
		model: model && byRef(model),
		thinking,
		notices: [],
		screens: [],
		answers: [],
		failSetModel: undefined,
	};
	const pi = {
		async setModel(next) {
			if (!isConfigured(next)) {
				return false;
			}
			session.model = next;
			pi.setThinkingLevel(defaultThinking);
			session.failSetModel?.(next);
			return true;
		},
		getThinkingLevel: () => session.thinking,
		setThinkingLevel(level) {
			session.thinking = clampThinkingLevel(session.model, level);
		},
	};
	const theme = { fg: (_color, text) => text, bold: (text) => text };
	const nextAnswer = (screen) => {
		session.screens.push(screen);
		assert.ok(session.answers.length > 0, "unexpected prompt:\n" + screen);
		return session.answers.shift();
	};
	const ctx = {
		mode,
		hasUI: mode !== "print",
		get model() {
			return session.model;
		},
		cwd: agentDir,
		isProjectTrusted: () => false,
		scopedModels: [],
		modelRegistry: {
			find,
			hasConfiguredAuth: isConfigured,
			getAvailable: () => MODELS.filter(isConfigured),
			runtime: modelRuntime(MODELS.filter(isConfigured)),
		},
		ui: {
			notify: (message, type) => session.notices.push({ message, type }),
			confirm: async (title) => nextAnswer(title),
			input: async (title) => nextAnswer(title),
			// Like Pi's editor, an answer of undefined cancels. A function edits the text that is already there.
			editor: async (title, prefill = "") => {
				const answer = nextAnswer(title + "\n" + prefill);
				return typeof answer === "function" ? answer(prefill) : answer;
			},
			select: async (title, options) => {
				const answer = nextAnswer([title, ...options].join("\n"));
				return options.find((option) => option.startsWith(answer));
			},
			// An answer is the text to filter by before Enter, or ESCAPE.
			custom: (factory) =>
				new Promise((resolve, reject) => {
					const component = factory({ requestRender() {} }, theme, getKeybindings(), resolve);
					try {
						const answer = nextAnswer(component.render(100).join("\n"));
						for (const key of answer === ESCAPE ? [ESCAPE] : [...answer, ENTER]) {
							component.handleInput(key);
						}
						for (const line of component.render(20)) {
							assert.ok(visibleWidth(line) <= 20, "line too wide: " + line);
						}
					} catch (error) {
						reject(error);
					}
				}),
		},
	};
	return { pi, ctx, session, active: () => currentSelection(ctx, pi) };
}

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
let agentDir;

beforeEach(() => {
	agentDir = mkdtempSync(path.join(tmpdir(), "pi-review-settings-ui-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
	if (previousAgentDir === undefined) {
		delete process.env.PI_CODING_AGENT_DIR;
	} else {
		process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	}
	rmSync(agentDir, { recursive: true, force: true });
});

const select = (overrides, inherited) => resolveSettings({ version: 1 }, "pr", overrides, inherited);

test("a review selection becomes active and the original one comes back", async () => {
	const { pi, ctx, session, active } = fakePi();
	const original = active();
	await applySelection(pi, ctx, select({ model: "router/vendor/model:free", thinking: "low" }));
	assert.deepEqual(active(), { model: "router/vendor/model:free", thinking: "low" });
	assert.match(session.notices[0].message, /router\/vendor\/model:free \(from override\).*low \(from override\)/);
	await restoreSelection(pi, ctx, original);
	assert.deepEqual(active(), { model: "acme/deep", thinking: "max" });
});

test("a selection inherited from the session changes and reports nothing", async () => {
	const { pi, ctx, session, active } = fakePi();
	const original = active();
	await applySelection(pi, ctx, select({}, original));
	assert.deepEqual(active(), original);
	assert.deepEqual(session.notices, []);
});

test("inherited thinking that the review model lacks is adjusted with a warning", async () => {
	const { pi, ctx, session, active } = fakePi();
	await applySelection(pi, ctx, select({ model: "acme/basic" }, active()));
	assert.deepEqual(active(), { model: "acme/basic", thinking: "high" });
	assert.equal(session.notices[0].type, "warning");
	assert.match(session.notices[0].message, /high instead of max \(from inherited\)/);
});

test("selections that Pi cannot honor are rejected before the session changes", async () => {
	for (const [overrides, code] of [
		[{ model: "acme/missing" }, "model-not-found"],
		[{ model: "locked/model" }, "model-unavailable"],
		[{ model: "acme/basic", thinking: "max" }, "thinking-unsupported"],
	]) {
		const { pi, ctx, session, active } = fakePi();
		session.failSetModel = () => assert.fail("the model was switched");
		await assert.rejects(applySelection(pi, ctx, select(overrides)), { code });
		assert.deepEqual(active(), { model: "acme/deep", thinking: "max" });
	}
	const { pi, ctx } = fakePi({ model: null });
	await assert.rejects(applySelection(pi, ctx, select({})), { code: "no-model" });
});

test("a switch that fails halfway or is overridden restores the original selection", async () => {
	for (const interfere of [
		() => {
			throw new Error("handler failed");
		},
		(session) => {
			session.model = MODELS[2];
		},
	]) {
		const { pi, ctx, session, active } = fakePi();
		session.failSetModel = (next) => {
			if (next.id === "basic") {
				interfere(session);
			}
		};
		await assert.rejects(applySelection(pi, ctx, select({ model: "acme/basic", thinking: "low" })), {
			code: "selection-not-applied",
		});
		assert.deepEqual(active(), { model: "acme/deep", thinking: "max" });
	}
});

test("a failed restore is reported", async () => {
	const { pi, ctx } = fakePi();
	await assert.rejects(restoreSelection(pi, ctx, { model: "locked/model", thinking: "low" }), {
		code: "restore-failed",
	});
	await assert.rejects(restoreSelection(pi, ctx, { model: "acme/basic", thinking: "max" }), { code: "restore-failed" });
});

test("settings are edited by searching and written only on save", async () => {
	const { pi, ctx, session, active } = fakePi();
	const original = active();
	session.answers = [
		"Pull request",
		"Model",
		"vendor",
		"Thinking",
		"high",
		ESCAPE,
		"Add profile",
		"quick",
		"Model",
		"basic",
		ESCAPE,
		"Save",
	];
	await configureSettings(pi, ctx);
	assert.deepEqual(readSettings(), {
		version: 1,
		targets: { pr: { model: "router/vendor/model:free", thinking: "high" } },
		profiles: { quick: { model: "acme/basic" } },
	});
	assert.deepEqual(active(), original);
});

test("extensions are switched off for all reviews and back on for a profile, without typing a name", async () => {
	mkdirSync(path.join(agentDir, "extensions", "pi-context"), { recursive: true });
	for (const file of ["noisy.ts", "pi-context/index.ts"]) {
		writeFileSync(path.join(agentDir, "extensions", file), "export default () => {}");
	}
	await updateSettings({ version: 1 }, { version: 1, defaults: { extensions: ["-gone"] }, profiles: { deep: {} } });
	const { pi, ctx, session } = fakePi();
	const defaults = ["All reviews", "Extensions", "noisy", "pi-context", ESCAPE, ESCAPE];
	const profile = ["Profile deep", "Extensions", "noisy", "builtin:mcp", ESCAPE, ESCAPE];
	session.answers = [...defaults, ...profile, "Save"];
	await configureSettings(pi, ctx);
	assert.deepEqual(readSettings(), {
		version: 1,
		defaults: { extensions: ["-gone", "-noisy", "-pi-context"] },
		profiles: { deep: { extensions: ["+noisy", "-builtin:mcp"] } },
	});
	assert.match(session.screens[2], /gone +excluded, not installed/);
	assert.match(session.screens[8], /noisy +excluded by All reviews/);
	assert.ok(session.notices.some(({ message }) => message.includes("pi-context.json")));
	// Back to what the profile inherits leaves no rule behind.
	session.answers = ["Profile deep", "Extensions", "noisy", "builtin:mcp", ESCAPE, ESCAPE, "Save"];
	await configureSettings(pi, ctx);
	assert.deepEqual(readSettings().profiles, { deep: {} });
});

test("values can be unset, reset and deleted", async () => {
	await updateSettings(
		{ version: 1 },
		{
			version: 1,
			defaults: { model: "acme/deep", thinking: "low" },
			targets: { issue: { model: "acme/basic" } },
			profiles: { gone: {}, kept: {} },
		},
	);
	const { pi, ctx, session } = fakePi();
	session.answers = ["All reviews", "Clear model", ESCAPE, "Issue", "Reset", "Profile gone", "Delete", "Save"];
	await configureSettings(pi, ctx);
	assert.deepEqual(readSettings(), { version: 1, defaults: { thinking: "low" }, profiles: { kept: {} } });

	session.answers = ["Reset everything", "Save"];
	await configureSettings(pi, ctx);
	assert.deepEqual(readSettings(), { version: 1 });
});

test("a profile's name, description and instructions are edited without losing its other fields", async () => {
	const { pi, ctx, session } = fakePi();
	const quick = {
		model: "acme/deep",
		thinking: "low",
		name: "Quick pass",
		description: "Obvious defects only",
		instructions: "Check tests.\nSkip style.",
	};
	session.answers = [
		"Add profile",
		"quick",
		"Instructions",
		" Check tests.\nSkip style.\n",
		"Name",
		"Quick pass",
		"Description",
		"Obvious defects\nonly ",
		"Model",
		"deep",
		"Thinking",
		"low",
		ESCAPE,
		"Save",
	];
	await configureSettings(pi, ctx);
	assert.deepEqual(readSettings().profiles, { quick });

	session.answers = [
		"Quick pass",
		"Name",
		"",
		"Description",
		undefined,
		"Instructions",
		(text) => text + "\nBe brief.",
		"Clear model",
		ESCAPE,
		"Save",
	];
	await configureSettings(pi, ctx);
	const { name: _name, model: _model, ...kept } = quick;
	assert.deepEqual(readSettings().profiles, { quick: { ...kept, instructions: quick.instructions + "\nBe brief." } });
});

test("a review profile is found by name, ID or description and returned as its ID", async () => {
	const settings = {
		version: 1,
		profiles: {
			sec: { name: "Security", description: "Trust boundaries and secrets" },
			api: { name: "Security", description: "Public contracts" },
			plain: { model: "acme/basic" },
		},
	};
	for (const mode of ["tui", "rpc"]) {
		const { ctx, session } = fakePi({ mode });
		const answers =
			mode === "tui"
				? ["boundaries", "api", "plain", "No profile", ESCAPE]
				: ["Security (sec)", "Security (api)", "plain", "No profile", ESCAPE];
		for (const [index, expected] of ["sec", "api", "plain", null, undefined].entries()) {
			session.answers = [answers[index]];
			assert.equal(await chooseProfile(ctx, settings), expected);
		}
		assert.match(session.screens[0], /Security \(sec\):? +Trust boundaries and secrets/);
		assert.match(session.screens[0], /plain:? +acme\/basic/);
	}
	assert.equal(await chooseProfile(fakePi().ctx, { version: 1 }), null, "nothing to ask without profiles");
});

test("cancelling discards edits only after confirmation", async () => {
	const { pi, ctx, session } = fakePi();
	session.answers = ["Folder", "Thinking", "low", ESCAPE, ESCAPE, false, ESCAPE, true];
	await configureSettings(pi, ctx);
	assert.deepEqual(session.answers, []);
	assert.equal(existsSync(settingsPath()), false);
	session.answers = [ESCAPE];
	await configureSettings(pi, ctx);
});

test("a combination that the model does not support is not saved", async () => {
	const { pi, ctx, session } = fakePi();
	session.answers = ["Commit", "Thinking", "max", "Model", "basic", ESCAPE, "Save", ESCAPE, true];
	await configureSettings(pi, ctx);
	assert.equal(existsSync(settingsPath()), false);
	assert.match(session.notices[0].message, /acme\/basic does not support thinking max/);
});

test("thinking choices are limited to what the effective model supports", async () => {
	const { pi, ctx, session } = fakePi();
	session.answers = ["All reviews", "Model", "plain", ESCAPE, "Branch", "Thinking", ESCAPE, ESCAPE, ESCAPE, true];
	await configureSettings(pi, ctx);
	const screen = session.screens.find((text) => text.includes("Thinking Level"));
	assert.match(screen, /\boff\b/);
	assert.doesNotMatch(screen, /\bhigh\b/);
});

test("a long profile name does not hide the selected settings on a narrow terminal", async () => {
	const defaults = { model: "acme/deep", thinking: "high" };
	const profiles = { remote: { name: "Long running project review with multiple reviewers" } };
	await updateSettings({ version: 1 }, { version: 1, defaults, profiles });
	const { pi, ctx, session } = fakePi();
	const show = ctx.ui.custom;
	ctx.ui.custom = (factory) =>
		show((...args) => {
			const picker = factory(...args);
			const text = picker.render(50).join("\n");
			assert.match(text, /acme\/deep, thinking high/);
			picker.handleInput("\u001b[B");
			assert.match(picker.render(50).join("\n"), /not set/);
			return picker;
		});
	session.answers = [ESCAPE];
	await configureSettings(pi, ctx);
});

test("the picker's hints name the keys that the user configured", async (t) => {
	const previous = getKeybindings();
	t.after(() => setKeybindings(previous));
	setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.confirm": "ctrl+y", "tui.select.up": [] }));
	const { pi, ctx, session } = fakePi();
	session.answers = [ESCAPE];
	await configureSettings(pi, ctx);
	assert.match(session.screens[0], /ctrl\+y select/);
	assert.match(session.screens[0], /(?<!\/)down move/);
	assert.doesNotMatch(session.screens[0], /\benter\b/);
});

test("a conflicting save keeps the other session's value and can reload", async () => {
	const { pi, ctx, session } = fakePi();
	const custom = ctx.ui.custom;
	session.answers = ["All reviews", "Thinking", "low", ESCAPE, "Save", true, ESCAPE];
	ctx.ui.custom = async (...args) => {
		if (session.answers[0] === "Save") {
			await updateSettings({ version: 1 }, { version: 1, defaults: { thinking: "high" } });
		}
		return custom(...args);
	};
	await configureSettings(pi, ctx);
	assert.deepEqual(session.answers, []);
	assert.match(session.screens.at(-1), /thinking high/);
	assert.deepEqual(readSettings(), { version: 1, defaults: { thinking: "high" } });
});

test("project settings are edited as overrides of the visible global ones", async () => {
	const project = path.join(agentDir, "project");
	mkdirSync(project);
	const global = {
		version: 1,
		defaults: { model: "acme/deep", thinking: "max" },
		profiles: { quick: { model: "acme/basic", thinking: "low", instructions: "Be brief." } },
	};
	await updateSettings({ version: 1 }, global);
	const { pi, ctx, session } = fakePi();

	session.answers = ["Profile quick", "Thinking", "high", ESCAPE, "Issue", "Thinking", "low", ESCAPE, "Save"];
	await configureSettings(pi, ctx, project);
	assert.match(session.screens[0], /Profile quick +acme\/basic \(global\), thinking low \(global\)/);
	assert.match(session.screens[1], /Instructions +Be brief\. \(global\)/);
	assert.match(session.screens[2], /\bhigh\b/);
	assert.doesNotMatch(session.screens[2], /\bmax\b/, "acme/basic has no such level");
	assert.deepEqual(readProjectSettings(project), {
		version: 1,
		targets: { issue: { thinking: "low" } },
		profiles: { quick: { thinking: "high" } },
	});

	session.answers = ["Profile quick", "Reset", "Issue", "Clear thinking", ESCAPE, "Save"];
	await configureSettings(pi, ctx, project);
	assert.deepEqual(readProjectSettings(project), { version: 1 });

	// The global thinking level still applies to the project's model.
	session.answers = ["All reviews", "Model", "basic", ESCAPE, "Save", ESCAPE, true];
	await configureSettings(pi, ctx, project);
	assert.match(session.notices.at(-1).message, /acme\/basic does not support thinking max/);
	assert.deepEqual(readProjectSettings(project), { version: 1 });
	assert.deepEqual(readSettings(), global);
});

test("hosts without a terminal use dialogs, and sessions without a user interface get an error", async () => {
	const { pi, ctx, session } = fakePi({ mode: "rpc" });
	session.answers = ["Issue", "Thinking", "low", ESCAPE, "Save"];
	await configureSettings(pi, ctx);
	assert.deepEqual(readSettings(), { version: 1, targets: { issue: { thinking: "low" } } });
	await assert.rejects(configureSettings(pi, fakePi({ mode: "print" }).ctx), { code: "ui-required" });
});
