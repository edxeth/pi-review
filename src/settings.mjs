import { randomUUID } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { home } from "./home.mjs";

// Public types and behavior are documented in settings.d.mts.

export const TARGET_KINDS = Object.freeze(["issue", "pr", "branch", "commit", "uncommitted", "folder"]);
export const THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

const CHOICE_FIELDS = ["model", "thinking"];
const PROFILE_TEXT_FIELDS = ["name", "description", "instructions"];
/** The extension that runs the reviews. Without it, no review would start. */
const OWN_EXTENSION = "pi-review";
/** A sign and a name: one path segment, with the scope that an npm package can have in front of it. */
const EXTENSION_RULE = /^[+-](?:@[^\s/\\\p{C}]+\/)?(?!\.{1,2}$)[^\s/\\\p{C}](?:[^/\\\p{C}]*[^\s/\\\p{C}])?$/u;
/** What a single line cannot contain, and what text with several lines cannot. */
const LINE_CONTROLS = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const TEXT_CONTROLS = /[^\P{Cc}\t\r\n]/u;
const LOCK_WAIT_MS = 2000;
const LOCK_RETRY_MS = 25;

export class SettingsError extends Error {
	constructor(code, message, options) {
		super(message, options);
		this.name = "SettingsError";
		this.code = code;
	}
}

export function settingsPath(projectRoot) {
	if (projectRoot === undefined) {
		return path.join(agentDir(), "pi-review.json");
	}
	if (!path.isAbsolute(projectRoot)) {
		throw new TypeError("The project root must be an absolute path, got " + show(projectRoot) + ".");
	}
	return path.join(projectRoot, ".pi", "pi-review.json");
}

export function isProfileName(value) {
	return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
}

export function readSettings(projectRoot) {
	const global = readFrom(settingsPath()) ?? readFrom(legacySettingsPath()) ?? { version: 1 };
	return projectRoot === undefined ? global : mergeSettings(global, readProjectSettings(projectRoot));
}

export function readProjectSettings(projectRoot) {
	const file = projectFile(projectRoot, "settings-unreadable", "read");
	return readFrom(file) ?? { version: 1 };
}

/** See settings.d.mts. */
export function readScopedModels() {
	const file = path.join(agentDir(), "settings.json");
	let text;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") {
			return [];
		}
		throw new SettingsError("settings-unreadable", "Cannot read Pi's settings " + file + ": " + error.message, {
			cause: error,
		});
	}
	let enabledModels;
	try {
		// Like Pi, accept a byte order mark, and null for no scoped models.
		enabledModels = JSON.parse(text.replace(/^\uFEFF/, "")).enabledModels ?? [];
	} catch (error) {
		throw new SettingsError("settings-invalid", "Pi's settings " + file + " are not valid JSON: " + error.message, {
			cause: error,
		});
	}
	if (!Array.isArray(enabledModels) || enabledModels.some((entry) => typeof entry !== "string")) {
		throw new SettingsError(
			"settings-invalid",
			file + ": enabledModels must be a list of texts, got " + show(enabledModels) + ".",
		);
	}
	return enabledModels;
}

export function mergeSettings(base, overrides) {
	const entries = toEntries(base);
	for (const [key, choice] of toEntries(overrides)) {
		const below = entries.get(key);
		const { extensions } = choice;
		entries.set(key, {
			...below,
			...choice,
			...(extensions && {
				extensions: extensions.reduce(
					(list, rule) => withExtensionRule(list, nameIn(rule), rule[0]),
					below?.extensions,
				),
			}),
		});
	}
	return fromEntries(entries);
}

const nameIn = (rule) => rule.slice(1);

/** See settings.d.mts. */
export function excludedBy(...lists) {
	const signs = new Map(lists.flatMap((list = []) => list.map((rule) => [nameIn(rule), rule[0]])));
	const names = [...signs.keys()].filter((name) => signs.get(name) === "-");
	// By code unit, because a stored job is found again by this list in any locale.
	return names.sort((a, b) => (a < b ? -1 : 1));
}

/** See settings.d.mts. */
export function withExtensionRule(list = [], name, sign) {
	const others = list.filter((rule) => nameIn(rule) !== name);
	return sign === undefined ? others : [...others, sign + name];
}

export async function updateSettings(before, after, projectRoot) {
	const edited = parseSettings(after, "edited settings");
	const file = writableFile(projectRoot);
	const release = await lock(file);
	try {
		const stored = readFrom(file);
		const legacy = stored || projectRoot !== undefined ? undefined : readFrom(legacySettingsPath());
		const current = stored ?? legacy ?? { version: 1 };
		const entries = mergeEdits(toEntries(current), toEntries(before), toEntries(edited));
		if (!entries && !legacy) {
			return current;
		}
		const merged = entries ? fromEntries(entries) : current;
		// A project file is shared through Git, so it gets the user's normal permissions.
		replaceFile(file, JSON.stringify(merged, null, 2) + "\n", projectRoot === undefined ? 0o600 : 0o666);
		return merged;
	} finally {
		release();
	}
}

export function resolveSettings(settings, kind, overrides = {}, inherited = {}) {
	if (!TARGET_KINDS.includes(kind)) {
		throw new SettingsError(
			"invalid-selection",
			"Cannot resolve review settings: unknown target kind " + show(kind) + ".",
		);
	}
	const { profile: id, ...flags } = overrides;
	const profile = id === undefined ? undefined : findProfile(settings, id);
	const layers = [
		{ source: "override", choice: parseChoice(flags, "override", "invalid-selection") },
		{ source: "profile:" + id, choice: profile ?? {} },
		{ source: "target:" + kind, choice: settings.targets?.[kind] ?? {} },
		{ source: "defaults", choice: settings.defaults ?? {} },
		{ source: "inherited", choice: parseChoice(inherited, "inherited", "invalid-selection") },
		{ source: "pi", choice: {} },
	];
	const rankOf = (field) => {
		const rank = layers.findIndex(({ choice }) => choice[field] !== undefined);
		return rank === -1 ? layers.length - 1 : rank;
	};
	const model = layers[rankOf("model")];
	const thinking = layers[rankOf("thinking")];
	const excluded = excludedBy(settings.defaults?.extensions, profile?.extensions);
	return {
		...choiceOf(model.choice.model, thinking.choice.thinking),
		modelSource: model.source,
		thinkingSource: thinking.source,
		// Thinking that the caller's session or Pi supplied is never a review requirement.
		strictThinking:
			thinking.source !== "inherited" && thinking.source !== "pi" && rankOf("thinking") <= rankOf("model"),
		...(profile && { profile: { id, name: id, ...textsOf(profile) } }),
		...(excluded.length > 0 && { excludedExtensions: excluded }),
	};
}

/** Where earlier versions kept the global settings. Only ever read. */
function legacySettingsPath() {
	return path.join(agentDir(), "pi-review", "settings.json");
}

/** Mirrors Pi's own handling of PI_CODING_AGENT_DIR. Read on every call: pi --agent-dir sets it after loading. */
function agentDir() {
	const configured = process.env.PI_CODING_AGENT_DIR;
	if (!configured) {
		return path.join(home(), ".pi", "agent");
	}
	if (configured === "~") {
		return home();
	}
	if (configured.startsWith("~/")) {
		return path.join(home(), configured.slice(2));
	}
	return path.resolve(configured.startsWith("file://") ? fileURLToPath(configured) : configured);
}

function findProfile(settings, id) {
	const profiles = settings.profiles ?? {};
	if (Object.hasOwn(profiles, id)) {
		return profiles[id];
	}
	const known = Object.keys(profiles);
	throw new SettingsError(
		"unknown-profile",
		"Unknown review profile " +
			show(id) +
			". " +
			(known.length > 0 ? "Configured profiles: " + known.join(", ") + "." : "No profiles are configured."),
	);
}

/** Returns undefined when the file does not exist. */
function readFrom(file) {
	let text;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") {
			return undefined;
		}
		throw fileError("settings-unreadable", "read", file, error);
	}
	let value;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new SettingsError("settings-invalid", "Review settings " + file + " are not valid JSON.", { cause: error });
	}
	return parseSettings(value, file);
}

function parseSettings(value, where) {
	const label = "Review settings " + where;
	expectObject(value, label, ["version", "defaults", "targets", "profiles"]);
	if (value.version !== 1) {
		throw new SettingsError("settings-invalid", label + ": version must be 1, got " + show(value.version) + ".");
	}
	const { defaults = {}, targets = {}, profiles = {} } = value;
	const entries = new Map([["defaults", parseDefaults(defaults, label + ": defaults")]]);
	expectObject(targets, label + ": targets", TARGET_KINDS);
	for (const [kind, choice] of Object.entries(targets)) {
		entries.set("targets." + kind, parseChoice(choice, label + ": targets." + kind));
	}
	expectObject(profiles, label + ": profiles");
	for (const [id, profile] of Object.entries(profiles)) {
		if (!isProfileName(id)) {
			throw new SettingsError(
				"settings-invalid",
				label +
					": invalid profile ID " +
					show(id) +
					". Use up to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.",
			);
		}
		entries.set("profiles." + id, parseProfile(profile, label + ": profiles." + id));
	}
	return fromEntries(entries);
}

/** A choice that can also name extensions. Targets cannot. */
function parseDefaults(value, label) {
	expectObject(value, label, [...CHOICE_FIELDS, "extensions"]);
	const { extensions, ...choice } = value;
	return { ...parseChoice(choice, label), ...parseExtensions(extensions, label) };
}

function parseExtensions(value, label) {
	if (value === undefined) {
		return {};
	}
	const refuse = (reason) => {
		throw new SettingsError("settings-invalid", label + ": " + reason);
	};
	if (!Array.isArray(value)) {
		refuse('extensions must be a list such as ["-name", "+name"], got ' + show(value) + ".");
	}
	const invalid = value.findIndex((rule) => typeof rule !== "string" || !EXTENSION_RULE.test(rule));
	if (invalid >= 0) {
		refuse(
			'extensions takes "-name" to exclude an extension and "+name" to bring it back, with its name and not a path, got ' +
				show(value[invalid]) +
				".",
		);
	}
	if (value.includes("-" + OWN_EXTENSION)) {
		refuse("extensions cannot have " + show("-" + OWN_EXTENSION) + ", because pi-review itself runs the review.");
	}
	const both = value.find((rule) => rule[0] === "+" && value.includes("-" + nameIn(rule)));
	if (both) {
		refuse("extensions has both " + show(both) + " and " + show("-" + nameIn(both)) + ". Keep one of them.");
	}
	return value.length > 0 ? { extensions: [...new Set(value)] } : {};
}

function parseProfile(value, label) {
	expectObject(value, label, [...CHOICE_FIELDS, "extensions", ...PROFILE_TEXT_FIELDS]);
	const { name, description, instructions, ...choice } = value;
	for (const [field, text] of Object.entries({ name, description })) {
		if (text !== undefined && !isTextWithout(LINE_CONTROLS, text)) {
			throw new SettingsError(
				"settings-invalid",
				label + ": " + field + " must be one line of text that is not blank and has no control characters.",
			);
		}
	}
	if (instructions !== undefined && !isTextWithout(TEXT_CONTROLS, instructions)) {
		throw new SettingsError(
			"settings-invalid",
			label +
				": instructions must be text that is not blank and has no control characters except tabs and line breaks.",
		);
	}
	return { ...parseDefaults(choice, label), ...textsOf(value) };
}

/** Control characters could forge terminal output where a profile is shown. */
function isTextWithout(controls, value) {
	return typeof value === "string" && value.trim() !== "" && !controls.test(value);
}

/** What a profile tells people and the reviewer, without its model and thinking level. */
function textsOf(profile) {
	return Object.fromEntries(
		PROFILE_TEXT_FIELDS.values()
			.filter((field) => profile[field] !== undefined)
			.map((field) => [field, profile[field]]),
	);
}

function parseChoice(value, label, code = "settings-invalid") {
	expectObject(value, label, CHOICE_FIELDS, code);
	const { model, thinking } = value;
	if (model !== undefined && !isModelRef(model)) {
		throw new SettingsError(code, label + ': model must be "provider/model", got ' + show(model) + ".");
	}
	if (thinking !== undefined && !THINKING_LEVELS.includes(thinking)) {
		throw new SettingsError(
			code,
			label + ": thinking must be one of " + THINKING_LEVELS.join(", ") + ", got " + show(thinking) + ".",
		);
	}
	return choiceOf(model, thinking);
}

function expectObject(value, label, keys, code = "settings-invalid") {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new SettingsError(code, label + " must be an object, got " + show(value) + ".");
	}
	const unknown = keys && Object.keys(value).find((key) => !keys.includes(key));
	if (unknown !== undefined) {
		throw new SettingsError(code, label + ": unknown field " + show(unknown) + ". Allowed: " + keys.join(", ") + ".");
	}
}

/** The model ID can itself contain slashes and colons; only the provider ends at the first slash. */
function isModelRef(value) {
	return typeof value === "string" && value.trim() === value && /^[^/\p{Cc}]+\/[^\p{Cc}]+$/u.test(value);
}

function choiceOf(model, thinking) {
	return { ...(model !== undefined && { model }), ...(thinking !== undefined && { thinking }) };
}

function show(value) {
	const text = JSON.stringify(value) ?? String(value);
	return text.length > 80 ? text.slice(0, 77) + "..." : text;
}

/**
 * One entry per independently editable choice. A choice is one unit because its fields have to fit together: the
 * model with the thinking level and the extension that supplies it, and a profile's description with its instructions.
 * An empty default or target means the same as an absent one; an empty profile exists.
 */
function toEntries(settings) {
	const entries = new Map([["defaults", settings.defaults ?? {}]]);
	for (const kind of TARGET_KINDS) {
		entries.set("targets." + kind, settings.targets?.[kind] ?? {});
	}
	for (const [name, choice] of Object.entries(settings.profiles ?? {})) {
		entries.set("profiles." + name, choice);
	}
	return entries;
}

function fromEntries(entries) {
	const settings = { version: 1 };
	const isSet = (choice) => choice !== undefined && Object.keys(choice).length > 0;
	const defaults = entries.get("defaults");
	if (isSet(defaults)) {
		settings.defaults = defaults;
	}
	const targets = TARGET_KINDS.filter((kind) => isSet(entries.get("targets." + kind)));
	if (targets.length > 0) {
		settings.targets = Object.fromEntries(targets.map((kind) => [kind, entries.get("targets." + kind)]));
	}
	const profiles = [...entries].filter(([key]) => key.startsWith("profiles."));
	if (profiles.length > 0) {
		settings.profiles = Object.fromEntries(profiles.map(([key, choice]) => [key.slice("profiles.".length), choice]));
	}
	return settings;
}

/** Applies the edits between before and after to current. Returns undefined when current already has them. */
function mergeEdits(current, before, after) {
	const merged = new Map(current);
	const conflicts = [];
	let changed = false;
	for (const key of new Set([...before.keys(), ...after.keys()])) {
		const wanted = after.get(key);
		if (isDeepStrictEqual(before.get(key), wanted) || isDeepStrictEqual(current.get(key), wanted)) {
			continue;
		}
		if (!isDeepStrictEqual(current.get(key), before.get(key))) {
			conflicts.push(key);
		}
		changed = true;
		if (wanted === undefined) {
			merged.delete(key);
		} else {
			merged.set(key, wanted);
		}
	}
	if (conflicts.length > 0) {
		throw new SettingsError(
			"settings-conflict",
			"Review settings not saved: another session changed " + conflicts.join(", ") + " in the meantime.",
		);
	}
	return changed ? merged : undefined;
}

/** Follows a symlinked settings file, so that a save updates its target instead of replacing the link. */
function writableFile(projectRoot) {
	if (projectRoot !== undefined) {
		return projectFile(projectRoot, "settings-unwritable", "write");
	}
	const file = settingsPath();
	try {
		mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		return realPath(file) ?? file;
	} catch (error) {
		throw fileError("settings-unwritable", "write", file, error);
	}
}

/**
 * The project's settings file with symlinks resolved. The repository supplies those symlinks, so one that leads
 * out of it is an error. Before a write, creates the directory.
 */
function projectFile(projectRoot, code, operation) {
	const file = settingsPath(projectRoot);
	const directory = path.dirname(file);
	let root;
	let real;
	try {
		root = realpathSync(projectRoot);
		// Never creates anything behind a symlink: mkdir fails on a dangling one.
		if (operation === "write") {
			mkdirSync(directory, { recursive: true });
		}
		const realDirectory = realPath(directory);
		if (realDirectory === undefined) {
			return file;
		}
		real = realPath(file) ?? path.join(realDirectory, path.basename(file));
	} catch (error) {
		throw fileError(code, operation, file, error);
	}
	const relative = path.relative(root, real);
	if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
		throw new SettingsError(
			code,
			"Cannot " + operation + " review settings " + file + ": a symlink leads outside the project " + root + ".",
		);
	}
	return real;
}

/** Returns undefined when nothing exists there. */
function realPath(file) {
	try {
		return realpathSync(file);
	} catch (error) {
		if (error.code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
}

/** Never breaks an existing lock: a leftover one cannot be told from a slow writer. */
async function lock(file) {
	const lockFile = file + ".lock";
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			closeSync(openSync(lockFile, "wx", 0o600));
			return () => rmSync(lockFile, { force: true });
		} catch (error) {
			if (error.code !== "EEXIST") {
				throw fileError("settings-unwritable", "lock", file, error);
			}
			if (Date.now() >= deadline) {
				throw new SettingsError(
					"settings-locked",
					"Review settings not saved: " +
						lockFile +
						" exists. If no other Pi session is saving review settings, delete that file and save again.",
				);
			}
		}
		await sleep(LOCK_RETRY_MS);
	}
}

function replaceFile(file, text, newFileMode) {
	const temporary = file + "." + randomUUID() + ".tmp";
	try {
		const mode = statSync(file, { throwIfNoEntry: false })?.mode ?? newFileMode;
		const descriptor = openSync(temporary, "wx", mode & 0o777);
		try {
			writeFileSync(descriptor, text);
			fsyncSync(descriptor);
		} finally {
			closeSync(descriptor);
		}
		renameSync(temporary, file);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw fileError("settings-unwritable", "write", file, error);
	}
}

function fileError(code, operation, file, cause) {
	return new SettingsError(
		code,
		"Cannot " + operation + " review settings " + file + " (" + (cause.code ?? "unknown error") + ").",
		{ cause },
	);
}
