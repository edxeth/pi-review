import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// Public types and behavior are documented in settings.d.mts.

export const TARGET_KINDS = Object.freeze(["issue", "pr", "branch", "commit", "uncommitted", "folder"]);
export const THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

const LOCK_WAIT_MS = 2000;
const LOCK_RETRY_MS = 25;

export class SettingsError extends Error {
	constructor(code, message, options) {
		super(message, options);
		this.name = "SettingsError";
		this.code = code;
	}
}

export function settingsPath() {
	return path.join(agentDir(), "pi-review", "settings.json");
}

export function isProfileName(value) {
	return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
}

export function readSettings() {
	return readFrom(settingsPath());
}

export async function updateSettings(before, after) {
	const edited = parseSettings(after, "edited settings");
	const file = writableFile();
	const release = await lock(file);
	try {
		const current = readFrom(file);
		const entries = mergeEdits(toEntries(current), toEntries(before), toEntries(edited));
		if (!entries) return current;
		const merged = fromEntries(entries);
		replaceFile(file, JSON.stringify(merged, null, 2) + "\n");
		return merged;
	} finally {
		release();
	}
}

export function resolveSettings(settings, kind, overrides = {}, inherited = {}) {
	if (!TARGET_KINDS.includes(kind)) {
		throw new SettingsError("invalid-selection", "Cannot resolve review settings: unknown target kind " + show(kind) + ".");
	}
	const { profile, ...flags } = overrides;
	const layers = [
		{ source: "override", choice: parseChoice(flags, "override", "invalid-selection") },
		{ source: "profile:" + profile, choice: profile === undefined ? {} : findProfile(settings, profile) },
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
	return {
		...choiceOf(model.choice.model, thinking.choice.thinking),
		modelSource: model.source,
		thinkingSource: thinking.source,
		// Thinking that the caller's session or Pi supplied is never a review requirement.
		strictThinking:
			thinking.source !== "inherited" && thinking.source !== "pi" && rankOf("thinking") <= rankOf("model"),
	};
}

/** Mirrors Pi's own handling of PI_CODING_AGENT_DIR. Read on every call: pi --agent-dir sets it after loading. */
function agentDir() {
	const configured = process.env.PI_CODING_AGENT_DIR;
	if (!configured) return path.join(homedir(), ".pi", "agent");
	if (configured === "~") return homedir();
	if (configured.startsWith("~/")) return path.join(homedir(), configured.slice(2));
	return path.resolve(configured.startsWith("file://") ? fileURLToPath(configured) : configured);
}

function findProfile(settings, name) {
	const profiles = settings.profiles ?? {};
	if (Object.hasOwn(profiles, name)) return profiles[name];
	const known = Object.keys(profiles);
	throw new SettingsError(
		"unknown-profile",
		"Unknown review profile " + show(name) + ". " +
			(known.length > 0 ? "Configured profiles: " + known.join(", ") + "." : "No profiles are configured."),
	);
}

function readFrom(file) {
	let text;
	try {
		text = readFileSync(file, "utf8");
	} catch (cause) {
		if (cause.code === "ENOENT") return { version: 1 };
		throw fileError("settings-unreadable", "read", file, cause);
	}
	let value;
	try {
		value = JSON.parse(text);
	} catch (cause) {
		throw new SettingsError("settings-invalid", "Review settings " + file + " are not valid JSON.", { cause });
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
	const entries = new Map([["defaults", parseChoice(defaults, label + ": defaults")]]);
	expectObject(targets, label + ": targets", TARGET_KINDS);
	for (const [kind, choice] of Object.entries(targets)) {
		entries.set("targets." + kind, parseChoice(choice, label + ": targets." + kind));
	}
	expectObject(profiles, label + ": profiles");
	for (const [name, choice] of Object.entries(profiles)) {
		if (!isProfileName(name)) {
			throw new SettingsError(
				"settings-invalid",
				label + ": invalid profile name " + show(name) + ". Use up to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.",
			);
		}
		entries.set("profiles." + name, parseChoice(choice, label + ": profiles." + name));
	}
	return fromEntries(entries);
}

function parseChoice(value, label, code = "settings-invalid") {
	expectObject(value, label, ["model", "thinking"], code);
	const { model, thinking } = value;
	if (model !== undefined && !isModelRef(model)) {
		throw new SettingsError(code, label + ": model must be \"provider/model\", got " + show(model) + ".");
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
 * One entry per independently editable choice. A choice is one unit because its model and thinking level
 * have to fit together. An empty default or target means the same as an absent one; an empty profile exists.
 */
function toEntries(settings) {
	const entries = new Map([["defaults", settings.defaults ?? {}]]);
	for (const kind of TARGET_KINDS) entries.set("targets." + kind, settings.targets?.[kind] ?? {});
	for (const [name, choice] of Object.entries(settings.profiles ?? {})) entries.set("profiles." + name, choice);
	return entries;
}

function fromEntries(entries) {
	const settings = { version: 1 };
	const isSet = (choice) => choice !== undefined && Object.keys(choice).length > 0;
	const defaults = entries.get("defaults");
	if (isSet(defaults)) settings.defaults = defaults;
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
	const same = (a, b) => a === b || (a !== undefined && b !== undefined && a.model === b.model && a.thinking === b.thinking);
	const merged = new Map(current);
	const conflicts = [];
	let changed = false;
	for (const key of new Set([...before.keys(), ...after.keys()])) {
		const wanted = after.get(key);
		if (same(before.get(key), wanted) || same(current.get(key), wanted)) continue;
		if (!same(current.get(key), before.get(key))) conflicts.push(key);
		changed = true;
		if (wanted === undefined) merged.delete(key);
		else merged.set(key, wanted);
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
function writableFile() {
	const file = settingsPath();
	try {
		mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		return realpathSync(file);
	} catch (cause) {
		if (cause.code === "ENOENT") return file;
		throw fileError("settings-unwritable", "write", file, cause);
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
		} catch (cause) {
			if (cause.code !== "EEXIST") throw fileError("settings-unwritable", "lock", file, cause);
			if (Date.now() >= deadline) {
				throw new SettingsError(
					"settings-locked",
					"Review settings not saved: " + lockFile + " exists. If no other Pi session is saving review settings, delete that file and save again.",
				);
			}
		}
		await sleep(LOCK_RETRY_MS);
	}
}

function replaceFile(file, text) {
	const temporary = file + "." + randomUUID() + ".tmp";
	try {
		const mode = statSync(file, { throwIfNoEntry: false })?.mode ?? 0o600;
		const descriptor = openSync(temporary, "wx", mode & 0o777);
		try {
			writeFileSync(descriptor, text);
			fsyncSync(descriptor);
		} finally {
			closeSync(descriptor);
		}
		renameSync(temporary, file);
	} catch (cause) {
		rmSync(temporary, { force: true });
		throw fileError("settings-unwritable", "write", file, cause);
	}
}

function fileError(code, operation, file, cause) {
	return new SettingsError(code, "Cannot " + operation + " review settings " + file + " (" + (cause.code ?? "unknown error") + ").", { cause });
}
