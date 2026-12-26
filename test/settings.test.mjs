import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { promisify } from "node:util";
import { readSettings, resolveSettings, settingsPath, updateSettings } from "../lib/settings.mjs";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
let agentDir;

beforeEach(() => {
	agentDir = mkdtempSync(path.join(tmpdir(), "pi review settings é-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

function store(content) {
	mkdirSync(path.dirname(settingsPath()), { recursive: true });
	writeFileSync(settingsPath(), typeof content === "string" ? content : JSON.stringify(content));
}

test("model and thinking each come from the highest priority that sets them", () => {
	const layers = {
		override: { model: "p/override", thinking: "off" },
		"profile:quick": { model: "p/profile", thinking: "minimal" },
		"target:pr": { model: "p/target", thinking: "low" },
		defaults: { model: "p/defaults", thinking: "medium" },
		inherited: { model: "p/inherited", thinking: "high" },
	};
	const order = Object.keys(layers);
	const resolveFrom = (modelRank, thinkingRank) => {
		const at = (source) => {
			const rank = order.indexOf(source);
			return {
				...(rank >= modelRank && { model: layers[source].model }),
				...(rank >= thinkingRank && { thinking: layers[source].thinking }),
			};
		};
		return resolveSettings(
			// A different target's settings must never apply.
			{ version: 1, defaults: at("defaults"), targets: { pr: at("target:pr"), issue: { model: "p/issue", thinking: "max" } }, profiles: { quick: at("profile:quick") } },
			"pr",
			{ ...at("override"), profile: "quick" },
			at("inherited"),
		);
	};
	for (const [modelRank, modelSource] of order.entries()) {
		for (const [thinkingRank, thinkingSource] of order.entries()) {
			const { strictThinking, ...selection } = resolveFrom(modelRank, thinkingRank);
			assert.deepEqual(selection, {
				model: layers[modelSource].model,
				modelSource,
				thinking: layers[thinkingSource].thinking,
				thinkingSource,
			});
		}
	}
});

test("nothing set leaves model and thinking to Pi", () => {
	assert.deepEqual(resolveSettings({ version: 1 }, "folder"), { modelSource: "pi", thinkingSource: "pi", strictThinking: false });
});

test("thinking is strict only when set for reviews at the model's priority or above", () => {
	const settings = { version: 1, defaults: { thinking: "max" }, targets: { pr: { model: "p/target", thinking: "max" } } };
	const strict = (kind, overrides, inherited) => resolveSettings(settings, kind, overrides, inherited).strictThinking;
	assert.equal(strict("pr"), true, "same priority");
	assert.equal(strict("pr", { thinking: "high" }), true, "higher priority");
	assert.equal(strict("pr", { model: "p/flag" }), false, "lower priority");
	assert.equal(strict("issue", {}, { model: "p/session", thinking: "low" }), true, "review default over a session model");
	assert.equal(resolveSettings({ version: 1 }, "pr", {}, { model: "p/session", thinking: "max" }).strictThinking, false, "session thinking");
});

test("malformed selections and unknown profiles are rejected", () => {
	const settings = { version: 1, profiles: { quick: {} } };
	for (const [kind, overrides, code] of [
		["pr", { model: "model-without-provider" }, "invalid-selection"],
		["pr", { model: "" }, "invalid-selection"],
		["pr", { thinking: "extreme" }, "invalid-selection"],
		["pull", {}, "invalid-selection"],
		["pr", { profile: "missing" }, "unknown-profile"],
		["pr", { profile: "constructor" }, "unknown-profile"],
	]) {
		assert.throws(() => resolveSettings(settings, kind, overrides), { code }, JSON.stringify([kind, overrides]));
	}
});

test("invalid settings files are errors that name the file and field", () => {
	for (const [content, detail] of [
		["{", "not valid JSON"],
		[[], "must be an object"],
		[{ defaults: {} }, "version"],
		[{ version: 2 }, "version"],
		[{ version: 1, default: {} }, '"default"'],
		[{ version: 1, defaults: { thinkng: "high" } }, '"thinkng"'],
		[{ version: 1, targets: { pull: {} } }, '"pull"'],
		[{ version: 1, targets: { pr: { thinking: "extreme" } } }, "targets.pr"],
		[{ version: 1, profiles: { "a b": {} } }, '"a b"'],
		['{"version":1,"profiles":{"__proto__":{"model":"p/m"}}}', "__proto__"],
	]) {
		store(content);
		assert.throws(readSettings, (error) => {
			assert.equal(error.code, "settings-invalid");
			assert.ok(error.message.includes(settingsPath()) && error.message.includes(detail), error.message);
			return true;
		});
	}
});

test("a save keeps what other sessions changed since the settings were read", async () => {
	const before = readSettings();
	await updateSettings(before, { version: 1, targets: { issue: { thinking: "high" } }, profiles: { theirs: {} } });
	await updateSettings(before, { version: 1, defaults: { model: "router/vendor/model:free" } });
	assert.deepEqual(readSettings(), {
		version: 1,
		defaults: { model: "router/vendor/model:free" },
		targets: { issue: { thinking: "high" } },
		profiles: { theirs: {} },
	});
	assert.equal(statSync(settingsPath()).mode & 0o777, 0o600);
});

test("a save that would undo another session's change to the same choice writes nothing", async () => {
	const before = { version: 1, targets: { pr: { model: "p/a" } }, profiles: { quick: { thinking: "low" } } };
	store({ version: 1, targets: { pr: { model: "p/a", thinking: "low" } }, profiles: { quick: { thinking: "off" } } });
	const stored = readFileSync(settingsPath(), "utf8");
	// Editing the model must not silently combine with the thinking level that the other session chose.
	await assert.rejects(updateSettings(before, { ...before, targets: { pr: { model: "p/b" } } }), { code: "settings-conflict" });
	await assert.rejects(updateSettings(before, { version: 1, targets: before.targets }), { code: "settings-conflict" });
	assert.equal(readFileSync(settingsPath(), "utf8"), stored);
});

test("simultaneous saves from separate processes all survive", async () => {
	const module = new URL("../lib/settings.mjs", import.meta.url).href;
	const save = "const { updateSettings } = await import(process.argv[1]); await updateSettings({ version: 1 }, { version: 1, profiles: { [process.argv[2]]: {} } });";
	const names = Array.from({ length: 8 }, (_, index) => "p" + index);
	await Promise.all(names.map((name) => promisify(execFile)(process.execPath, ["--input-type=module", "-e", save, module, name])));
	assert.deepEqual(Object.keys(readSettings().profiles).sort(), names);
	assert.deepEqual(readdirSync(path.dirname(settingsPath())), ["settings.json"]);
});

test("a leftover lock blocks the save, names the lock file and is not removed", async () => {
	store({ version: 1 });
	const lockFile = settingsPath() + ".lock";
	writeFileSync(lockFile, "");
	await assert.rejects(updateSettings({ version: 1 }, { version: 1, defaults: { thinking: "low" } }), (error) => {
		assert.equal(error.code, "settings-locked");
		assert.ok(error.message.includes(lockFile));
		return true;
	});
	assert.ok(statSync(lockFile).isFile());
	assert.deepEqual(readSettings(), { version: 1 });
});

test("saving through a symlinked settings file updates its target", async () => {
	mkdirSync(path.dirname(settingsPath()));
	const target = path.join(agentDir, "dotfiles.json");
	writeFileSync(target, '{"version":1}');
	symlinkSync(target, settingsPath());
	await updateSettings({ version: 1 }, { version: 1, defaults: { thinking: "low" } });
	assert.ok(lstatSync(settingsPath()).isSymbolicLink());
	assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { version: 1, defaults: { thinking: "low" } });
});
