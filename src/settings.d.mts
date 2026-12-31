/**
 * Review settings: the user's global ones, and overrides that a trusted project can add.
 *
 * Global file: <agent dir>/pi-review.json, where <agent dir> is PI_CODING_AGENT_DIR or ~/.pi/agent. While it does
 * not exist, the file of earlier versions, <agent dir>/pi-review/settings.json, is read instead. A save always
 * writes the new file and leaves the old one as it is.
 *
 * Project file: <repository root>/.pi/pi-review.json. Each field that it sets replaces the global one of the same
 * defaults, target or profile. It can replace a global value but not unset it.
 *
 * Both files have the same format. A missing file means no settings. Unknown fields and invalid values are errors,
 * never ignored.
 *
 * {
 *   "version": 1,
 *   "defaults": { "thinking": "medium", "extensions": ["-pi-langfuse"] },
 *   "targets": { "issue": { "model": "provider/model-a", "thinking": "high" } },
 *   "profiles": {
 *     "quick": {
 *       "name": "Quick pass",
 *       "description": "Obvious defects only",
 *       "instructions": "Report only defects that break existing behavior.",
 *       "model": "provider/model-b",
 *       "thinking": "low",
 *       "extensions": ["+pi-langfuse", "-pi-subagents"]
 *     }
 *   }
 * }
 *
 * Model and thinking resolve independently, highest priority first: override, selected profile, target,
 * defaults, inherited, Pi. Project overrides do not change this order: a global target still outranks project
 * defaults.
 *
 * Extensions resolve per name: "-name" excludes one from reviews and "+name" brings it back. The selected profile wins
 * over the defaults, and within each of them the project wins over the global file. Targets have no extensions.
 */

/** What a review looks at. */
export type TargetKind = "issue" | "pr" | "branch" | "commit" | "uncommitted" | "folder";

/** Every target kind, in display order. */
export const TARGET_KINDS: ReadonlyArray<TargetKind>;

/** Pi's thinking levels. A model supports a subset. */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Every thinking level, lowest first. */
export const THINKING_LEVELS: ReadonlyArray<ThinkingLevel>;

/** A model and thinking level. An absent field falls through to the next lower priority. */
export type Choice = {
	/** "provider/model". The model ID can contain further slashes and colons. */
	readonly model?: string;
	readonly thinking?: ThinkingLevel;
};

/** "-name" excludes the extension of that name, "+name" brings it back. See extensions.d.mts for the names. */
export type ExtensionRules = ReadonlyArray<string>;

/** What applies to every review. */
export type Defaults = Choice & {
	/** At most one rule per name, and none that excludes pi-review. */
	readonly extensions?: ExtensionRules;
};

/** A named choice for one reviewer. An absent model or thinking level falls through as in any {@link Choice}. */
export type Profile = Defaults & {
	/** One line that people see instead of the ID. */
	readonly name?: string;
	/** One line that tells people when to choose this profile. */
	readonly description?: string;
	/** Focus for the reviewer, possibly several lines. It grants no permission and overrides no review rule. */
	readonly instructions?: string;
};

/** The settings file, schema version 1. */
export type Settings = {
	readonly version: 1;
	readonly defaults?: Defaults;
	readonly targets?: { readonly [kind in TargetKind]?: Choice };
	/** Profiles by stable ID, selected per review. IDs satisfy {@link isProfileName}. */
	readonly profiles?: { readonly [id: string]: Profile };
};

/** Explicit choices for one review. They never change the saved settings. */
export type Overrides = {
	readonly model?: string;
	readonly thinking?: string;
	/** The ID of a configured profile. */
	readonly profile?: string;
};

/** The model and thinking level of the session that requests the review. */
export type Inherited = {
	readonly model?: string;
	readonly thinking?: string;
};

/**
 * The resolved choice for one review. An absent model or thinking level means: use Pi's own default.
 *
 * Sources are "override", "profile:<id>", "target:<kind>", "defaults", "inherited" or "pi" (nothing set).
 */
export type Selection = {
	readonly model?: string;
	readonly thinking?: string;
	readonly modelSource: string;
	readonly thinkingSource: string;
	/**
	 * True when the thinking level was set for reviews at the same or a higher priority than the model: a model
	 * without that level is then an error. When false, Pi's adjustment to a supported level applies.
	 */
	readonly strictThinking: boolean;
	/** The selected profile. Absent when the review uses none. */
	readonly profile?: {
		readonly id: string;
		/** The configured name, or the ID when there is none. */
		readonly name: string;
		readonly description?: string;
		readonly instructions?: string;
	};
	/** Names of the extensions that the review runs without, sorted. Absent when there are none, and in older jobs. */
	readonly excludedExtensions?: ReadonlyArray<string>;
};

/** Stable codes of {@link SettingsError}. */
export type SettingsErrorCode =
	/** The settings file has invalid JSON, fields or values. */
	| "settings-invalid"
	| "settings-unreadable"
	| "settings-unwritable"
	/** Another session changed the same choice since it was read. Nothing was written. */
	| "settings-conflict"
	/** A lock file did not go away in time. Nothing was written. */
	| "settings-locked"
	| "unknown-profile"
	/** An override, inherited value or target kind is malformed. */
	| "invalid-selection"
	/** Neither the selection nor the session has a model. */
	| "no-model"
	| "model-not-found"
	/** The model's provider has no credentials. */
	| "model-unavailable"
	| "thinking-unsupported"
	/** Pi did not end up with the requested model and thinking level. */
	| "selection-not-applied"
	| "restore-failed"
	/** The settings screen needs a session with a user interface. */
	| "ui-required";

/** A known failure. The message is safe to show and names the remedy where there is one. */
export class SettingsError extends Error {
	constructor(code: SettingsErrorCode, message: string, options?: ErrorOptions);
	readonly code: SettingsErrorCode;
}

/**
 * The absolute path of the settings file. It need not exist.
 *
 * @param projectRoot - The absolute root of a repository, for its project file. Omit for the global file.
 */
export function settingsPath(projectRoot?: string): string;

/** Whether a value can be a profile ID: 1 to 64 letters, digits, ".", "-" or "_", starting with a letter or digit. */
export function isProfileName(value: unknown): value is string;

/**
 * Read the global settings, or the settings that apply to reviews in a project.
 *
 * @param projectRoot - The absolute root of a repository whose overrides apply. Pass it only when the user trusts
 * the project: this function does not check that. Omit for the global settings alone.
 * @throws SettingsError settings-invalid, or settings-unreadable, also when a symlink leads the project file outside
 * the repository.
 */
export function readSettings(projectRoot?: string): Settings;

/**
 * Read only the overrides in a project file, for editing them.
 *
 * @param projectRoot - The absolute root of a trusted repository.
 * @throws SettingsError as {@link readSettings}.
 */
export function readProjectSettings(projectRoot: string): Settings;

/**
 * The models that the user scoped in their own Pi settings, as written there: "provider/model", possibly with a wildcard
 * or a thinking level. Empty when there are none. Never those of a project, because a reviewed change could name others.
 *
 * @throws SettingsError settings-unreadable or settings-invalid.
 */
export function readScopedModels(): ReadonlyArray<string>;

/** Apply overrides to settings: a field set in both comes from the overrides, and of the extensions each name. */
export function mergeSettings(base: Settings, overrides: Settings): Settings;

/** The names that these lists exclude together, sorted. For the same name, a later list wins over an earlier one. */
export function excludedBy(...lists: ReadonlyArray<ExtensionRules | undefined>): Array<string>;

/** The list with this rule for a name in place of any other one, or without a rule for it when there is no sign. */
export function withExtensionRule(list: ExtensionRules | undefined, name: string, sign?: "+" | "-"): Array<string>;

/**
 * Save the edits between two versions of the settings, keeping what other sessions saved since.
 *
 * The defaults, each target and each profile are merged as one unit each.
 *
 * @param before - The settings as they were read before editing.
 * @param after - The edited settings.
 * @param projectRoot - The absolute root of a trusted repository, to save its overrides. Both versions then come from
 * {@link readProjectSettings}, not from the merged settings. Omit to save the global settings.
 * @returns The settings now in that file, including other sessions' changes.
 * @throws SettingsError settings-conflict, settings-locked, settings-invalid, settings-unreadable or settings-unwritable.
 */
export function updateSettings(before: Settings, after: Settings, projectRoot?: string): Promise<Settings>;

/**
 * Resolve the model, thinking level and profile for one review. Does not check that Pi knows the model.
 *
 * @throws SettingsError unknown-profile or invalid-selection.
 */
export function resolveSettings(
	settings: Settings,
	kind: TargetKind,
	overrides?: Overrides,
	inherited?: Inherited,
): Selection;
