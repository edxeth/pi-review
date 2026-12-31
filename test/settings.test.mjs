import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { promisify } from "node:util";
import {
	mergeSettings,
	readProjectSettings,
	readSettings,
	resolveSettings,
	settingsPath,
	updateSettings,
} from "../src/settings.mjs";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
let scratch;
let agentDir;
let project;

beforeEach(() => {
	scratch = mkdtempSync(path.join(tmpdir(), "pi review settings é-"));
	agentDir = path.join(scratch, "agent");
	project = path.join(scratch, "project");
	mkdirSync(agentDir);
	mkdirSync(project);
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
	if (previousAgentDir === undefined) {
		delete process.env.PI_CODING_AGENT_DIR;
	} else {
		process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	}
	rmSync(scratch, { recursive: true, force: true });
});

function store(content, file = settingsPath()) {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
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
			{
				version: 1,
				defaults: at("defaults"),
				targets: { pr: at("target:pr"), issue: { model: "p/issue", thinking: "max" } },
				profiles: { quick: at("profile:quick") },
			},
			"pr",
			{ ...at("override"), profile: "quick" },
			at("inherited"),
		);
	};
	for (const [modelRank, modelSource] of order.entries()) {
		for (const [thinkingRank, thinkingSource] of order.entries()) {
			const { strictThinking: _strictThinking, ...selection } = resolveFrom(modelRank, thinkingRank);
			assert.deepEqual(selection, {
				model: layers[modelSource].model,
				modelSource,
				thinking: layers[thinkingSource].thinking,
				thinkingSource,
				profile: { id: "quick", name: "quick" },
			});
		}
	}
});

test("nothing set leaves model and thinking to Pi", () => {
	assert.deepEqual(resolveSettings({ version: 1 }, "folder"), {
		modelSource: "pi",
		thinkingSource: "pi",
		strictThinking: false,
	});
});

test("thinking is strict only when set for reviews at the model's priority or above", () => {
	const settings = {
		version: 1,
		defaults: { thinking: "max" },
		targets: { pr: { model: "p/target", thinking: "max" } },
	};
	const strict = (kind, overrides, inherited) => resolveSettings(settings, kind, overrides, inherited).strictThinking;
	assert.equal(strict("pr"), true, "same priority");
	assert.equal(strict("pr", { thinking: "high" }), true, "higher priority");
	assert.equal(strict("pr", { model: "p/flag" }), false, "lower priority");
	assert.equal(
		strict("issue", {}, { model: "p/session", thinking: "low" }),
		true,
		"review default over a session model",
	);
	assert.equal(
		resolveSettings({ version: 1 }, "pr", {}, { model: "p/session", thinking: "max" }).strictThinking,
		false,
		"session thinking",
	);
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
		[{ version: 1, defaults: { instructions: "text" } }, '"instructions"'],
		[{ version: 1, targets: { pr: { name: "text" } } }, '"name"'],
		[{ version: 1, profiles: { a: { name: "two\nlines" } } }, "profiles.a: name"],
		[{ version: 1, profiles: { a: { description: "\u001b[2J" } } }, "profiles.a: description"],
		[{ version: 1, profiles: { a: { description: " " } } }, "profiles.a: description"],
		[{ version: 1, profiles: { a: { instructions: "\u009b2J" } } }, "profiles.a: instructions"],
		[{ version: 1, profiles: { a: { instructions: ["text"] } } }, "profiles.a: instructions"],
		[{ version: 1, targets: { pr: { extensions: ["-a"] } } }, '"extensions"'],
		[{ version: 1, defaults: { extensions: "-a" } }, '"-a"'],
		[{ version: 1, defaults: { extensions: ["-a", "plain"] } }, '"plain"'],
		[{ version: 1, defaults: { extensions: ["-/home/me/a.ts"] } }, '"-/home/me/a.ts"'],
		[{ version: 1, defaults: { extensions: ["-a/b"] } }, '"-a/b"'],
		[{ version: 1, profiles: { a: { extensions: ["+a", "-a"] } } }, 'profiles.a: extensions has both "+a" and "-a"'],
		[{ version: 1, defaults: { extensions: ["-pi-review"] } }, "pi-review itself"],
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

test("each extension follows the profile before the defaults, and the project before the global settings", () => {
	store({
		version: 1,
		defaults: { extensions: ["-a", "-b", "-@scope/c", "-builtin:mcp"] },
		profiles: { deep: { extensions: ["+a", "-d"] }, plain: {} },
	});
	store(
		{ version: 1, defaults: { extensions: ["+b", "-e"] }, profiles: { deep: { extensions: ["+d"] } } },
		settingsPath(project),
	);
	const excluded = (root, profile) => resolveSettings(readSettings(root), "pr", { profile }).excludedExtensions;
	assert.deepEqual(excluded(undefined, undefined), ["@scope/c", "a", "b", "builtin:mcp"]);
	assert.deepEqual(excluded(undefined, "plain"), ["@scope/c", "a", "b", "builtin:mcp"]);
	assert.deepEqual(excluded(undefined, "deep"), ["@scope/c", "b", "builtin:mcp", "d"]);
	assert.deepEqual(excluded(project, undefined), ["@scope/c", "a", "builtin:mcp", "e"]);
	assert.deepEqual(excluded(project, "deep"), ["@scope/c", "builtin:mcp", "e"]);
	assert.equal(resolveSettings({ version: 1, defaults: { extensions: ["+a"] } }, "pr").excludedExtensions, undefined);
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
	await assert.rejects(updateSettings(before, { ...before, targets: { pr: { model: "p/b" } } }), {
		code: "settings-conflict",
	});
	await assert.rejects(updateSettings(before, { version: 1, targets: before.targets }), { code: "settings-conflict" });
	assert.equal(readFileSync(settingsPath(), "utf8"), stored);
});

const PROFILE_FIELDS = ["model", "thinking", "name", "description", "instructions", "extensions"];
const profileOf = (who, thinking) => ({
	model: "p/" + who,
	thinking,
	name: who,
	description: who + " text",
	instructions: who + "\n\tmore",
	extensions: ["-" + who],
});

test("a save never drops or overwrites another session's change to any field of the same profile", async () => {
	const original = profileOf("original", "low");
	const theirs = profileOf("theirs", "high");
	const mine = profileOf("mine", "max");
	const before = { version: 1, profiles: { deep: original } };
	const withField = (values, field) => ({ version: 1, profiles: { deep: { ...original, [field]: values[field] } } });
	for (const field of PROFILE_FIELDS) {
		store(before);
		await updateSettings(before, withField(mine, field));
		assert.deepEqual(readSettings(), withField(mine, field), "an edit of " + field + " alone");
		for (const theirField of PROFILE_FIELDS) {
			store(withField(theirs, theirField));
			await assert.rejects(
				updateSettings(before, withField(mine, field)),
				{ code: "settings-conflict" },
				field + " against " + theirField,
			);
			assert.deepEqual(readSettings(), withField(theirs, theirField));
		}
	}
});

test("simultaneous saves from separate processes all survive", async () => {
	const module = new URL("../src/settings.mjs", import.meta.url).href;
	const save =
		"const { updateSettings } = await import(process.argv[1]); await updateSettings({ version: 1 }, { version: 1, profiles: { [process.argv[2]]: {} } });";
	const names = Array.from({ length: 8 }, (_, index) => "p" + index);
	await Promise.all(
		names.map((name) => promisify(execFile)(process.execPath, ["--input-type=module", "-e", save, module, name])),
	);
	assert.deepEqual(Object.keys(readSettings().profiles).sort(), names);
	assert.deepEqual(readdirSync(agentDir), ["pi-review.json"]);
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
	const target = path.join(scratch, "dotfiles.json");
	writeFileSync(target, '{"version":1}');
	symlinkSync(target, settingsPath());
	await updateSettings({ version: 1 }, { version: 1, defaults: { thinking: "low" } });
	assert.ok(lstatSync(settingsPath()).isSymbolicLink());
	assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { version: 1, defaults: { thinking: "low" } });
});

test("settings of earlier versions apply until the first save, which leaves the old file alone", async () => {
	const oldFile = path.join(agentDir, "pi-review", "settings.json");
	const old = { version: 1, defaults: { thinking: "low" }, profiles: { quick: { model: "p/m" } } };
	store(old, oldFile);
	const oldText = readFileSync(oldFile, "utf8");
	assert.deepEqual(readSettings(), old);

	await updateSettings(old, old);
	assert.deepEqual(
		JSON.parse(readFileSync(path.join(agentDir, "pi-review.json"), "utf8")),
		old,
		"a save without edits",
	);
	rmSync(settingsPath());
	await updateSettings(old, { version: 1, profiles: old.profiles });
	assert.deepEqual(readSettings(), { version: 1, profiles: old.profiles }, "the old default must not come back");
	assert.equal(readFileSync(oldFile, "utf8"), oldText);
	assert.deepEqual(readdirSync(path.dirname(oldFile)), ["settings.json"]);
});

test("project values replace global ones field by field without changing the order of the layers", () => {
	const order = [
		"override",
		"project profile",
		"global profile",
		"project target",
		"global target",
		"project defaults",
		"global defaults",
		"inherited",
	];
	const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "off"];
	const winner = (modelRank, thinkingRank) => {
		const at = (layer) => {
			const rank = order.indexOf(layer);
			return {
				...(rank >= modelRank && { model: "p/" + layer }),
				...(rank >= thinkingRank && { thinking: levels[rank] }),
			};
		};
		for (const [scope, file] of [
			["project", settingsPath(project)],
			["global", settingsPath()],
		]) {
			store(
				{
					version: 1,
					defaults: at(scope + " defaults"),
					targets: { pr: at(scope + " target") },
					profiles: { quick: at(scope + " profile") },
				},
				file,
			);
		}
		return resolveSettings(readSettings(project), "pr", { ...at("override"), profile: "quick" }, at("inherited"));
	};
	for (const modelRank of order.keys()) {
		for (const thinkingRank of order.keys()) {
			const { model, thinking } = winner(modelRank, thinkingRank);
			assert.deepEqual({ model, thinking }, { model: "p/" + order[modelRank], thinking: levels[thinkingRank] });
		}
	}
});

test("a selected profile takes each field from the project, else from the global settings", () => {
	const global = profileOf("global", "low");
	const local = profileOf("project", "high");
	const subset = (values, mask) =>
		Object.fromEntries(
			PROFILE_FIELDS.values()
				.filter((_, bit) => mask & (1 << bit))
				.map((field) => [field, values[field]]),
		);
	for (let globalMask = 0; globalMask < 32; globalMask++) {
		for (let localMask = 0; localMask < 32; localMask++) {
			const settings = mergeSettings(
				{ version: 1, profiles: { deep: subset(global, globalMask) } },
				{ version: 1, profiles: { deep: subset(local, localMask) } },
			);
			const { model, thinking, profile } = resolveSettings(settings, "pr", { profile: "deep" });
			const actual = { model, thinking, ...profile };
			for (const [bit, field] of PROFILE_FIELDS.entries()) {
				const fallback = field === "name" ? "deep" : undefined;
				const expected = localMask & (1 << bit) ? local[field] : globalMask & (1 << bit) ? global[field] : fallback;
				assert.equal(actual[field], expected, field + " " + globalMask + " " + localMask);
			}
			assert.equal(profile.id, "deep");
		}
	}
});

test("a project save stores only overrides, which can be removed again", async () => {
	const global = { version: 1, defaults: { model: "p/global", thinking: "low" }, profiles: { mine: {} } };
	store(global);
	assert.deepEqual(readSettings(project), global, "a project without overrides");
	const overrides = { version: 1, defaults: { thinking: "high" }, profiles: { constructor: { model: "p/m" } } };
	await updateSettings({ version: 1 }, overrides, project);
	assert.deepEqual(JSON.parse(readFileSync(path.join(project, ".pi", "pi-review.json"), "utf8")), overrides);
	assert.deepEqual(readSettings(project), {
		version: 1,
		defaults: { model: "p/global", thinking: "high" },
		profiles: { mine: {}, constructor: { model: "p/m" } },
	});
	await updateSettings(readProjectSettings(project), { version: 1 }, project);
	assert.deepEqual(readSettings(project), global);
	assert.deepEqual(readSettings(), global);
});

test("project settings never reach outside the repository through symlinks", async () => {
	const outside = path.join(scratch, "outside");
	const target = path.join(outside, "pi-review.json");
	const dotPi = path.join(project, ".pi");
	const edited = { version: 1, defaults: { thinking: "low" } };
	const linkDirectory = () => symlinkSync(outside, dotPi);
	const linkFile = () => {
		mkdirSync(dotPi);
		symlinkSync(path.join("..", "..", "outside", "pi-review.json"), settingsPath(project));
	};
	for (const link of [linkDirectory, linkFile]) {
		store({ version: 1 }, target);
		link();
		assert.throws(() => readSettings(project), { code: "settings-unreadable" });
		await assert.rejects(updateSettings({ version: 1 }, edited, project), { code: "settings-unwritable" });
		assert.deepEqual(readdirSync(outside), ["pi-review.json"]);
		assert.equal(readFileSync(target, "utf8"), '{"version":1}');
		rmSync(dotPi, { recursive: true });
	}

	rmSync(outside, { recursive: true });
	linkDirectory();
	await assert.rejects(updateSettings({ version: 1 }, edited, project), { code: "settings-unwritable" });
	assert.equal(existsSync(outside), false, "a dangling link must not create its target");
});

test("a project can keep its settings file behind a symlink inside the repository", async () => {
	const target = path.join(project, "config", "review.json");
	store({ version: 1 }, target);
	mkdirSync(path.join(project, ".pi"));
	symlinkSync(path.join("..", "config", "review.json"), settingsPath(project));
	const edited = { version: 1, defaults: { thinking: "low" } };
	await updateSettings({ version: 1 }, edited, project);
	assert.ok(lstatSync(settingsPath(project)).isSymbolicLink());
	assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), edited);
	assert.deepEqual(readSettings(project), edited);
});

test("a project root that is relative or missing is an error, not a project without settings", async () => {
	assert.throws(() => readSettings("project"), TypeError);
	const missing = path.join(scratch, "missing");
	assert.throws(() => readSettings(missing), { code: "settings-unreadable" });
	await assert.rejects(updateSettings({ version: 1 }, { version: 1 }, missing), { code: "settings-unwritable" });
	assert.equal(existsSync(missing), false);
});
