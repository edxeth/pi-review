import { isDeepStrictEqual } from "node:util";
import type { Api, Model } from "@earendil-works/pi-ai";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, Input, SelectList, truncateToWidth } from "@earendil-works/pi-tui";
import type { Component, Focusable, SelectItem } from "@earendil-works/pi-tui";
import {
	isProfileName,
	mergeSettings,
	readProjectSettings,
	readSettings,
	resolveSettings,
	SettingsError,
	settingsPath,
	TARGET_KINDS,
	THINKING_LEVELS,
	updateSettings,
} from "../settings.mjs";
import type { Choice, Profile, Selection, Settings, TargetKind, ThinkingLevel } from "../settings.mjs";
import { listTheme } from "./list-theme.ts";

/** The part of Pi's extension API that changes the session's model and thinking level. */
type ModelControls = Pick<ExtensionAPI, "setModel" | "getThinkingLevel" | "setThinkingLevel">;

/** Pi types the session's model as Model<any>; the declared result gives callers a checked type. */
function sessionModel(ctx: Pick<ExtensionContext, "model">): Model<Api> | undefined {
	return ctx.model;
}

/**
 * Read the session's active model and thinking level.
 *
 * @throws SettingsError no-model when the session has no model.
 */
export function currentSelection(
	ctx: ExtensionContext,
	pi: Pick<ExtensionAPI, "getThinkingLevel">,
): { model: string; thinking: string } {
	const model = sessionModel(ctx);
	if (!model) {
		throw new SettingsError("no-model", "No model is selected. Choose one with /model.");
	}
	return { model: modelRef(model), thinking: pi.getThinkingLevel() };
}

/**
 * Switch the session to a resolved selection and tell the user which setting supplied each value.
 *
 * Checks everything that can be checked before it changes the session. When the switch itself fails, it restores
 * the previous model and thinking level before it throws. Pi's saved defaults stay unchanged.
 *
 * @throws SettingsError no-model, model-not-found, model-unavailable, thinking-unsupported, invalid-selection,
 * selection-not-applied, or restore-failed when the previous model could not be restored either.
 */
export async function applySelection(pi: ModelControls, ctx: ExtensionContext, selection: Selection): Promise<void> {
	const { model, thinking } = usableSelection(ctx, selection);
	const original = ctx.model && currentSelection(ctx, pi);
	try {
		await switchTo(pi, ctx, model, thinking);
	} catch (error) {
		if (original) {
			try {
				await restoreSelection(pi, ctx, original);
			} catch (restoreError) {
				throw new SettingsError("restore-failed", messageOf(error) + " " + messageOf(restoreError), { cause: error });
			}
		}
		throw error;
	}
	reportSelection(ctx, selection, currentSelection(ctx, pi));
}

/** The model and thinking level of a selection, once everything is checked that can be before a switch. */
function usableSelection(ctx: ExtensionContext, selection: Selection) {
	const model = selection.model === undefined ? sessionModel(ctx) : findModel(ctx, selection.model);
	if (!model) {
		throw new SettingsError("no-model", "No model is selected for this review. Choose one with /model.");
	}
	requireCredentials(ctx, model);
	return { model, thinking: thinkingFor(model, selection) };
}

/**
 * Check that the session can switch to a selection, without changing it.
 *
 * @throws SettingsError like {@link applySelection}.
 */
export function assertSelection(ctx: ExtensionContext, selection: Selection): void {
	usableSelection(ctx, selection);
}

/**
 * Return the session to the model and thinking level that {@link currentSelection} reported before a review.
 *
 * @throws SettingsError restore-failed when either value is not active afterwards.
 */
export async function restoreSelection(
	pi: ModelControls,
	ctx: ExtensionContext,
	original: { model: string; thinking: string },
): Promise<void> {
	try {
		await switchTo(pi, ctx, findModel(ctx, original.model), parseThinking(original.thinking));
	} catch (error) {
		throw new SettingsError(
			"restore-failed",
			"Could not restore " +
				original.model +
				" with thinking " +
				original.thinking +
				": " +
				messageOf(error) +
				" Use /model and /thinking to choose them.",
			{ cause: error },
		);
	}
}

/** Whether the project's Pi settings choose a model, and the default model in the user's own settings. */
function modelSettings(cwd: string) {
	const settings = SettingsManager.create(cwd);
	const project = settings.getProjectSettings();
	const { defaultProvider, defaultModel } = settings.getGlobalSettings();
	return {
		// Pi starts with the first enabled model when its default is not among them.
		projectChooses: Boolean(project.defaultProvider || project.defaultModel || project.enabledModels),
		ownDefault: defaultProvider && defaultModel ? defaultProvider + "/" + defaultModel : undefined,
	};
}

/**
 * Whether this session may use a model that the Pi settings of a reviewed change chose. For a review worktree where
 * nothing could call {@link replaceProjectModel}.
 *
 * @param trusted - Models that the user or the review chose, as provider/model.
 */
export function mayUseProjectModel(ctx: ExtensionContext, trusted: ReadonlyArray<string | undefined>): boolean {
	const model = sessionModel(ctx);
	if (!model || !ctx.isProjectTrusted()) {
		return false;
	}
	const { projectChooses, ownDefault } = modelSettings(ctx.cwd);
	return projectChooses && ![...trusted, ownDefault].includes(modelRef(model));
}

/**
 * Replace the model that the Pi settings of a reviewed change chose for this session. A reviewed change must not
 * choose the provider that receives its code, neither for the review nor for the conversation after it.
 *
 * Uses the model of the review, or else the default in the user's own Pi settings. Does nothing when the project's
 * settings choose no model. Call it only in a trusted review worktree, before the review starts.
 *
 * @param reviewModel - The model of the review as provider/model, or undefined when it names none.
 * @throws SettingsError no-model when the user's settings name no default, or as {@link applySelection}.
 */
export async function replaceProjectModel(
	pi: ModelControls,
	ctx: ExtensionContext,
	reviewModel: string | undefined,
): Promise<void> {
	const { projectChooses, ownDefault } = modelSettings(ctx.cwd);
	if (!projectChooses) {
		return;
	}
	const ref = reviewModel ?? ownDefault;
	if (ref === undefined) {
		throw new SettingsError(
			"no-model",
			"The Pi settings of the reviewed change choose a model, and your own settings name no default. Set a default model in Pi and use --retry, or prepare the review again with --model.",
		);
	}
	const model = findModel(ctx, ref);
	requireCredentials(ctx, model);
	await switchTo(pi, ctx, model, undefined);
}

function modelRef(model: Model<Api>): string {
	return model.provider + "/" + model.id;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function lookUpModel(ctx: ExtensionContext, ref: string): Model<Api> | undefined {
	// The session's own model need not be in the catalog any more.
	const active = sessionModel(ctx);
	if (active && modelRef(active) === ref) {
		return active;
	}
	const slash = ref.indexOf("/");
	return ctx.modelRegistry.find(ref.slice(0, slash), ref.slice(slash + 1));
}

function findModel(ctx: ExtensionContext, ref: string): Model<Api> {
	const model = lookUpModel(ctx, ref);
	if (!model) {
		throw new SettingsError(
			"model-not-found",
			"Pi does not know the model " + ref + ". Run /model to see the available ones.",
		);
	}
	return model;
}

function requireCredentials(ctx: ExtensionContext, model: Model<Api>): void {
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
		throw missingCredentials(model);
	}
}

function missingCredentials(model: Model<Api>): SettingsError {
	return new SettingsError(
		"model-unavailable",
		"No credentials are configured for " + modelRef(model) + ". Run /login for " + model.provider + ".",
	);
}

/**
 * Read a stored thinking level.
 *
 * @throws SettingsError invalid-selection when Pi has no such level.
 */
export function parseThinking(value: string): ThinkingLevel {
	const level = THINKING_LEVELS.find((candidate) => candidate === value);
	if (!level) {
		throw new SettingsError("invalid-selection", "Unknown thinking level " + JSON.stringify(value) + ".");
	}
	return level;
}

function thinkingFor(model: Model<Api>, selection: Selection): ThinkingLevel | undefined {
	if (selection.thinking === undefined) {
		return undefined;
	}
	const requested = parseThinking(selection.thinking);
	const supported = getSupportedThinkingLevels(model);
	if (selection.strictThinking && !supported.includes(requested)) {
		throw new SettingsError(
			"thinking-unsupported",
			modelRef(model) +
				" does not support thinking " +
				requested +
				" (from " +
				selection.thinkingSource +
				"). Supported: " +
				supported.join(", ") +
				".",
		);
	}
	return clampThinkingLevel(model, requested);
}

/** Model first: Pi resets the thinking level to its own default when the model changes. */
async function switchTo(
	pi: ModelControls,
	ctx: ExtensionContext,
	model: Model<Api>,
	thinking: ThinkingLevel | undefined,
): Promise<void> {
	const ref = modelRef(model);
	const previous = sessionModel(ctx);
	if (!previous || modelRef(previous) !== ref) {
		let accepted: boolean;
		try {
			accepted = await pi.setModel(model);
		} catch (error) {
			throw new SettingsError("selection-not-applied", "Pi could not switch to " + ref + ": " + messageOf(error), {
				cause: error,
			});
		}
		if (!accepted) {
			throw missingCredentials(model);
		}
	}
	if (thinking !== undefined && pi.getThinkingLevel() !== thinking) {
		pi.setThinkingLevel(thinking);
	}

	const active = currentSelection(ctx, pi);
	if (active.model !== ref || (thinking !== undefined && active.thinking !== thinking)) {
		throw new SettingsError(
			"selection-not-applied",
			"Requested " +
				ref +
				(thinking === undefined ? "" : " with thinking " + thinking) +
				", but Pi uses " +
				active.model +
				" with thinking " +
				active.thinking +
				".",
		);
	}
}

function reportSelection(
	ctx: ExtensionContext,
	selection: Selection,
	active: { model: string; thinking: string },
): void {
	const adjusted = selection.thinking !== undefined && selection.thinking !== active.thinking;
	const isConfigured = (source: string) => source !== "inherited" && source !== "pi";
	if (!adjusted && !isConfigured(selection.modelSource) && !isConfigured(selection.thinkingSource)) {
		return;
	}
	const thinking = adjusted
		? active.thinking +
			" instead of " +
			selection.thinking +
			" (from " +
			selection.thinkingSource +
			"), which this model does not support"
		: active.thinking + " (from " + selection.thinkingSource + ")";
	ctx.ui.notify(
		"Review model: " + active.model + " (from " + selection.modelSource + "), thinking: " + thinking,
		adjusted ? "warning" : "info",
	);
}

type Scope =
	| { readonly type: "defaults" }
	| { readonly type: "target"; readonly kind: TargetKind }
	| { readonly type: "profile"; readonly id: string };

const TARGET_LABELS: Record<TargetKind, string> = {
	issue: "Issue",
	pr: "Pull request",
	branch: "Branch",
	commit: "Commit",
	uncommitted: "Uncommitted changes",
	folder: "Folder",
};

/**
 * Let the user choose one of the configured profiles for a review. Asks nothing when there are none.
 *
 * @param settings - The settings that apply to the review, including a trusted project's overrides.
 * @returns The profile's ID, null for no profile, or undefined when the user cancels.
 */
export async function chooseProfile(ctx: ExtensionContext, settings: Settings): Promise<string | null | undefined> {
	const profiles = Object.entries(settings.profiles ?? {});
	if (profiles.length === 0) {
		return null;
	}
	const id = await pick(ctx, {
		title: "Review profile",
		items: [
			{ value: UNSET, label: "No profile", description: "Use the settings for this kind of review" },
			...profiles.map(([id, profile]) => ({
				value: id,
				label: profileLabel(id, profile),
				description: profile.description ?? describeChoice(ctx, profile, undefined),
			})),
		],
	});
	return id === UNSET ? null : id;
}

/**
 * Let the user edit the saved review settings. Nothing is written until the user picks Save.
 *
 * @param projectRoot - The absolute root of a repository, to edit its overrides instead of the global settings. The
 * caller checks that the user trusts the project.
 * @throws SettingsError ui-required without a user interface, settings-invalid or settings-unreadable when the
 * settings file cannot be loaded. Failed saves are shown to the user, who keeps the edits.
 */
export async function configureSettings(
	pi: Pick<ExtensionAPI, "getThinkingLevel">,
	ctx: ExtensionContext,
	projectRoot?: string,
): Promise<void> {
	const file = settingsPath(projectRoot);
	const load = () => (projectRoot === undefined ? readSettings() : readProjectSettings(projectRoot));
	if (!ctx.hasUI) {
		throw new SettingsError("ui-required", "Review settings need an interactive session. Edit " + file + " instead.");
	}
	const base: Settings = projectRoot === undefined ? { version: 1 } : readSettings();
	let loaded = load();
	let draft = loaded;
	let position: string | undefined;
	for (;;) {
		const changed = !isDeepStrictEqual(loaded, draft);
		const session = ctx.model ? currentSelection(ctx, pi) : undefined;
		const action = await pick(ctx, {
			title:
				(projectRoot === undefined ? "Review settings" : "Project review settings") +
				(changed ? " (unsaved changes)" : ""),
			note:
				(projectRoot === undefined
					? "Unset values use the current session"
					: "Unset values use the global settings, then the current session") +
				(session ? ": " + session.model + ", thinking " + session.thinking : ""),
			items: mainMenu(ctx, draft, base, projectRoot !== undefined),
			initial: position,
		});
		position = action;
		if (action === undefined) {
			if (!changed || (await ctx.ui.confirm("Discard changes?", "The review settings have unsaved changes."))) {
				return;
			}
		} else if (action === "save") {
			const problems = unsupportedThinking(ctx, mergeSettings(base, draft));
			if (problems.length > 0) {
				ctx.ui.notify("Review settings not saved. " + problems.join(" "), "error");
				continue;
			}
			try {
				await updateSettings(loaded, draft, projectRoot);
				ctx.ui.notify("Review settings saved to " + file, "info");
				return;
			} catch (error) {
				if (!(error instanceof SettingsError)) {
					throw error;
				}
				ctx.ui.notify(error.message, "error");
				if (
					error.code === "settings-conflict" &&
					(await ctx.ui.confirm("Reload settings?", "Discard your edits and load the other session's settings."))
				) {
					loaded = load();
					draft = loaded;
				}
			}
		} else if (action === "reset") {
			draft = { version: 1 };
		} else if (action === "add-profile") {
			const id = (await ctx.ui.input("Profile ID for --profile", "letters, digits, dots, dashes, underscores"))?.trim();
			if (!id) {
				continue;
			}
			if (!isProfileName(id)) {
				ctx.ui.notify(
					"Invalid profile ID " +
						JSON.stringify(id) +
						". Use up to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.",
					"error",
				);
				continue;
			}
			const scope: Scope = { type: "profile", id };
			draft = await editScope(ctx, withChoice(draft, scope, choiceIn(draft, scope) ?? {}), scope, base);
			position = "profile:" + id;
		} else {
			draft = await editScope(ctx, draft, scopeFor(action), base);
		}
	}
}

/** The base holds the global settings below a project's overrides. It is empty when the draft is global itself. */
function mainMenu(ctx: ExtensionContext, draft: Settings, base: Settings, isProject: boolean): Array<SelectItem> {
	const item = (value: string, label: string): SelectItem => ({
		value,
		label,
		description: describeChoice(ctx, choiceIn(draft, scopeFor(value)), choiceIn(base, scopeFor(value))),
	});
	return [
		item("defaults", "All reviews"),
		...TARGET_KINDS.map((kind) => item("target:" + kind, TARGET_LABELS[kind])),
		...Object.entries(mergeSettings(base, draft).profiles ?? {}).map(([id, profile]) =>
			item("profile:" + id, "Profile " + profileLabel(id, profile)),
		),
		{
			value: "add-profile",
			label: "Add profile",
			description: "A model, thinking level and instructions to choose per review",
		},
		{
			value: "reset",
			label: "Reset everything",
			description: isProject ? "Removes all project overrides" : "Clears all values and deletes all profiles",
		},
		{ value: "save", label: "Save" },
	];
}

async function editScope(ctx: ExtensionContext, settings: Settings, scope: Scope, base: Settings): Promise<Settings> {
	const global = choiceIn(base, scope);
	const describe = (field: keyof Profile, choice: Profile) => {
		const value = choice[field] ?? global?.[field];
		if (value === undefined) {
			return "not set";
		}
		return value.replaceAll(/\s+/g, " ") + (choice[field] === undefined ? " (global)" : "");
	};
	let draft = settings;
	let position: string | undefined;
	for (;;) {
		const choice = choiceIn(draft, scope) ?? {};
		const action = await pick(ctx, {
			title: scopeLabel(scope),
			items: [
				{ value: "model", label: "Model", description: describe("model", choice) },
				{ value: "thinking", label: "Thinking", description: describe("thinking", choice) },
				...(scope.type === "profile"
					? PROFILE_TEXTS.map(({ field, label }) => ({ value: field, label, description: describe(field, choice) }))
					: []),
				scope.type === "profile" && !global
					? { value: "remove", label: "Delete profile" }
					: {
							value: "remove",
							label: "Reset",
							description: scope.type === "profile" ? "Remove the project's changes" : "Unset model and thinking",
						},
			],
			initial: position,
		});
		position = action;
		if (action === undefined) {
			return draft;
		}
		if (action === "remove") {
			return withChoice(draft, scope, undefined);
		}
		const text = PROFILE_TEXTS.find(({ field }) => field === action);
		if (text) {
			const answer = await ctx.ui.editor(
				scopeLabel(scope) + ": " + text.prompt + " Leave empty to unset.",
				choice[text.field],
			);
			if (answer === undefined) {
				continue;
			}
			const value = text.field === "instructions" ? answer.trim() : answer.trim().replaceAll(/\s+/g, " ");
			const { [text.field]: _previous, ...others } = choice;
			draft = withChoice(draft, scope, { ...others, ...(value && { [text.field]: value }) });
		} else if (action === "model") {
			const model = await pickModel(ctx, choice.model);
			const { model: _previous, ...others } = choice;
			if (model) {
				draft = withChoice(draft, scope, { ...others, ...model });
			}
		} else {
			const effective = mergeSettings(base, draft);
			const model =
				choiceIn(effective, scope)?.model ?? (scope.type === "target" ? effective.defaults?.model : undefined);
			const thinking = await pickThinking(ctx, choice.thinking, model);
			const { thinking: _previous, ...others } = choice;
			if (thinking) {
				draft = withChoice(draft, scope, { ...others, ...thinking });
			}
		}
	}
}

const PROFILE_TEXTS = [
	{ field: "name", label: "Name", prompt: "the name to show instead of the ID." },
	{ field: "description", label: "Description", prompt: "one line on when to choose this profile." },
	{ field: "instructions", label: "Instructions", prompt: "what the reviewer should focus on." },
] as const;

const UNSET = "";

/** Returns undefined when the user cancels and an empty choice when the user unsets the model. */
async function pickModel(
	ctx: ExtensionContext,
	current: string | undefined,
): Promise<Pick<Choice, "model"> | undefined> {
	const items = ctx.modelRegistry
		.getAvailable()
		.map((model) => ({ value: modelRef(model), label: modelRef(model), description: model.name }))
		.sort((a, b) => a.label.localeCompare(b.label));
	if (current && !items.some((item) => item.value === current)) {
		items.unshift({ value: current, label: current, description: "not available" });
	}
	const value = await pick(ctx, {
		title: "Model",
		items: [{ value: UNSET, label: "Not set", description: "Use the next lower setting" }, ...items],
		initial: current,
	});
	if (value === undefined) {
		return undefined;
	}
	return value === UNSET ? {} : { model: value };
}

/** Offers the levels of the model that the thinking level will apply to, or all levels when that is open. */
async function pickThinking(
	ctx: ExtensionContext,
	current: ThinkingLevel | undefined,
	ref: string | undefined,
): Promise<Pick<Choice, "thinking"> | undefined> {
	const model = ref === undefined ? undefined : lookUpModel(ctx, ref);
	const value = await pick(ctx, {
		title: "Thinking",
		note: model ? "Levels that " + ref + " supports" : undefined,
		items: [
			{ value: UNSET, label: "Not set", description: "Use the next lower setting" },
			...(model ? getSupportedThinkingLevels(model) : THINKING_LEVELS).map((level) => ({ value: level, label: level })),
		],
		initial: current,
	});
	if (value === undefined) {
		return undefined;
	}
	return value === UNSET ? {} : { thinking: parseThinking(value) };
}

/** Combinations that every review using them would reject. */
function unsupportedThinking(ctx: ExtensionContext, draft: Settings): Array<string> {
	const selections = [
		...TARGET_KINDS.map((kind) => resolveSettings(draft, kind)),
		...Object.entries(draft.profiles ?? {}).map(([id, profile]) =>
			resolveSettings({ version: 1, profiles: { [id]: profile } }, "pr", { profile: id }),
		),
	];
	const problems = new Set<string>();
	for (const selection of selections) {
		const model = selection.model === undefined ? undefined : lookUpModel(ctx, selection.model);
		if (!model) {
			continue;
		}
		try {
			thinkingFor(model, selection);
		} catch (error) {
			problems.add(messageOf(error));
		}
	}
	return [...problems];
}

function describeChoice(ctx: ExtensionContext, choice: Profile | undefined, global: Profile | undefined): string {
	const parts: Array<string> = [];
	const ref = choice?.model ?? global?.model;
	if (ref) {
		const model = lookUpModel(ctx, ref);
		const isAvailable = model && ctx.modelRegistry.hasConfiguredAuth(model);
		parts.push(ref + (choice?.model ? "" : " (global)") + (isAvailable ? "" : " (not available)"));
	}
	const thinking = choice?.thinking ?? global?.thinking;
	if (thinking) {
		parts.push("thinking " + thinking + (choice?.thinking ? "" : " (global)"));
	}
	if (choice?.instructions ?? global?.instructions) {
		parts.push("instructions" + (choice?.instructions ? "" : " (global)"));
	}
	return parts.join(", ") || "not set";
}

/** Names need not be unique, so the ID stays visible beside a different name. */
function profileLabel(id: string, { name }: Profile): string {
	return name === undefined || name === id ? id : name + " (" + id + ")";
}

function scopeFor(value: string): Scope {
	if (value.startsWith("profile:")) {
		return { type: "profile", id: value.slice("profile:".length) };
	}
	const kind = TARGET_KINDS.find((candidate) => value === "target:" + candidate);
	return kind ? { type: "target", kind } : { type: "defaults" };
}

function scopeLabel(scope: Scope): string {
	if (scope.type === "defaults") {
		return "All reviews";
	}
	return scope.type === "target" ? TARGET_LABELS[scope.kind] : "Profile " + scope.id;
}

function choiceIn(settings: Settings, scope: Scope): Profile | undefined {
	if (scope.type === "defaults") {
		return settings.defaults;
	}
	if (scope.type === "target") {
		return settings.targets?.[scope.kind];
	}
	const profiles = settings.profiles ?? {};
	return Object.hasOwn(profiles, scope.id) ? profiles[scope.id] : undefined;
}

/** An undefined choice removes it. Emptied parts disappear, so that undoing an edit equals not making it. */
function withChoice(settings: Settings, scope: Scope, choice: Profile | undefined): Settings {
	const { defaults, targets, profiles, ...rest } = settings;
	const isSet = choice !== undefined && Object.keys(choice).length > 0;
	const replace = (group: Readonly<Record<string, Profile>> | undefined, key: string, keep: boolean) => {
		const { [key]: _removed, ...others } = group ?? {};
		const next = keep && choice ? { ...group, [key]: choice } : others;
		return Object.keys(next).length > 0 ? next : undefined;
	};
	const nextDefaults = scope.type === "defaults" ? (isSet ? choice : undefined) : defaults;
	const nextTargets = scope.type === "target" ? replace(targets, scope.kind, isSet) : targets;
	const nextProfiles = scope.type === "profile" ? replace(profiles, scope.id, choice !== undefined) : profiles;
	return {
		...rest,
		...(nextDefaults && { defaults: nextDefaults }),
		...(nextTargets && { targets: nextTargets }),
		...(nextProfiles && { profiles: nextProfiles }),
	};
}

type PickOptions = {
	readonly title: string;
	readonly note?: string | undefined;
	readonly items: Array<SelectItem>;
	/** The value to start on. */
	readonly initial?: string | undefined;
};

/** Returns the chosen value, or undefined when the user cancels. */
async function pick(ctx: ExtensionContext, options: PickOptions): Promise<string | undefined> {
	if (ctx.mode === "tui") {
		return pickInTerminal(ctx, options);
	}
	// Custom components exist only in the terminal; other hosts show their own dialog.
	const labels = options.items.map((item) => (item.description ? item.label + ": " + item.description : item.label));
	const title = options.note ? options.title + "\n" + options.note : options.title;
	const chosen = await ctx.ui.select(title, labels);
	return chosen === undefined ? undefined : options.items[labels.indexOf(chosen)]?.value;
}

const LIST_KEYS = [
	"tui.select.up",
	"tui.select.down",
	"tui.select.pageUp",
	"tui.select.pageDown",
	"tui.select.confirm",
	"tui.select.cancel",
] as const;

function pickInTerminal(
	ctx: ExtensionContext,
	{ title, note, items, initial }: PickOptions,
): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>(
		(tui, theme, keybindings, done) => {
			const search = new Input();
			let list: SelectList;
			const showItems = (shown: Array<SelectItem>, selected: number) => {
				list = new SelectList(
					shown,
					12,
					{
						...listTheme(theme),
						noMatch: () => theme.fg("warning", "  No matches"),
					},
					{ minPrimaryColumnWidth: 24, maxPrimaryColumnWidth: 60 },
				);
				list.setSelectedIndex(selected);
				list.onSelect = (item) => done(item.value);
				list.onCancel = () => done(undefined);
			};
			showItems(
				items,
				Math.max(
					0,
					items.findIndex((item) => item.value === initial),
				),
			);

			const component: Component & Focusable = {
				capturesViewportInput: true,
				get focused() {
					return search.focused;
				},
				set focused(value) {
					search.focused = value;
				},
				render(width) {
					const border = theme.fg("accent", "─".repeat(width));
					return [
						border,
						truncateToWidth(theme.fg("accent", theme.bold(title)), width),
						...(note ? [truncateToWidth(theme.fg("muted", note), width)] : []),
						...search.render(width),
						"",
						...list.render(width),
						"",
						truncateToWidth(theme.fg("dim", "Type to filter • enter to select • esc to go back"), width),
						border,
					];
				},
				invalidate() {
					search.invalidate();
					list.invalidate();
				},
				handleInput(data) {
					if (LIST_KEYS.some((key) => keybindings.matches(data, key))) {
						list.handleInput(data);
					} else {
						const previous = search.getValue();
						search.handleInput(data);
						const query = search.getValue();
						if (query !== previous) {
							showItems(
								query ? fuzzyFilter(items, query, (item) => item.label + " " + (item.description ?? "")) : items,
								0,
							);
						}
					}
					tui.requestRender();
				},
			};
			return component;
		},
		{ blocked: { kind: "question", message: title } },
	);
}
