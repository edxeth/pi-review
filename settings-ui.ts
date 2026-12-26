import { isDeepStrictEqual } from "node:util";
import type { Api, Model } from "@earendil-works/pi-ai";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, type Focusable, fuzzyFilter, Input, type SelectItem, SelectList, truncateToWidth } from "@earendil-works/pi-tui";
import {
	type Choice,
	isProfileName,
	mergeSettings,
	readProjectSettings,
	readSettings,
	resolveSettings,
	type Selection,
	type Settings,
	SettingsError,
	settingsPath,
	TARGET_KINDS,
	type TargetKind,
	THINKING_LEVELS,
	type ThinkingLevel,
	updateSettings,
} from "./lib/settings.mjs";

/** The part of Pi's extension API that changes the session's model and thinking level. */
type ModelControls = Pick<ExtensionAPI, "setModel" | "getThinkingLevel" | "setThinkingLevel">;

/**
 * Read the session's active model and thinking level.
 *
 * @throws SettingsError no-model when the session has no model.
 */
export function currentSelection(
	ctx: ExtensionContext,
	pi: Pick<ExtensionAPI, "getThinkingLevel">,
): { model: string; thinking: string } {
	if (!ctx.model) throw new SettingsError("no-model", "No model is selected. Choose one with /model.");
	return { model: modelRef(ctx.model), thinking: pi.getThinkingLevel() };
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
	const model = selection.model === undefined ? ctx.model : findModel(ctx, selection.model);
	if (!model) throw new SettingsError("no-model", "No model is selected for this review. Choose one with /model.");
	requireCredentials(ctx, model);
	const thinking = thinkingFor(model, selection);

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
	} catch (cause) {
		throw new SettingsError(
			"restore-failed",
			"Could not restore " + original.model + " with thinking " + original.thinking + ": " + messageOf(cause) + " Use /model and /thinking to choose them.",
			{ cause },
		);
	}
}

function modelRef(model: Model<Api>): string {
	return model.provider + "/" + model.id;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function lookUpModel(ctx: ExtensionContext, ref: string): Model<Api> | undefined {
	// The session's own model need not be in the catalog any more.
	if (ctx.model && modelRef(ctx.model) === ref) return ctx.model;
	const slash = ref.indexOf("/");
	return ctx.modelRegistry.find(ref.slice(0, slash), ref.slice(slash + 1));
}

function findModel(ctx: ExtensionContext, ref: string): Model<Api> {
	const model = lookUpModel(ctx, ref);
	if (!model) throw new SettingsError("model-not-found", "Pi does not know the model " + ref + ". Run /model to see the available ones.");
	return model;
}

function requireCredentials(ctx: ExtensionContext, model: Model<Api>): void {
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) throw missingCredentials(model);
}

function missingCredentials(model: Model<Api>): SettingsError {
	return new SettingsError("model-unavailable", "No credentials are configured for " + modelRef(model) + ". Run /login for " + model.provider + ".");
}

function parseThinking(value: string): ThinkingLevel {
	const level = THINKING_LEVELS.find((candidate) => candidate === value);
	if (!level) throw new SettingsError("invalid-selection", "Unknown thinking level " + JSON.stringify(value) + ".");
	return level;
}

function thinkingFor(model: Model<Api>, selection: Selection): ThinkingLevel | undefined {
	if (selection.thinking === undefined) return undefined;
	const requested = parseThinking(selection.thinking);
	const supported = getSupportedThinkingLevels(model);
	if (selection.strictThinking && !supported.includes(requested)) {
		throw new SettingsError(
			"thinking-unsupported",
			modelRef(model) + " does not support thinking " + requested + " (from " + selection.thinkingSource + "). Supported: " + supported.join(", ") + ".",
		);
	}
	return clampThinkingLevel(model, requested);
}

/** Model first: Pi resets the thinking level to its own default when the model changes. */
async function switchTo(pi: ModelControls, ctx: ExtensionContext, model: Model<Api>, thinking: ThinkingLevel | undefined): Promise<void> {
	const ref = modelRef(model);
	if (!ctx.model || modelRef(ctx.model) !== ref) {
		let accepted: boolean;
		try {
			accepted = await pi.setModel(model);
		} catch (cause) {
			throw new SettingsError("selection-not-applied", "Pi could not switch to " + ref + ": " + messageOf(cause), { cause });
		}
		if (!accepted) throw missingCredentials(model);
	}
	if (thinking !== undefined && pi.getThinkingLevel() !== thinking) pi.setThinkingLevel(thinking);

	const active = currentSelection(ctx, pi);
	if (active.model !== ref || (thinking !== undefined && active.thinking !== thinking)) {
		throw new SettingsError(
			"selection-not-applied",
			"Requested " + ref + (thinking === undefined ? "" : " with thinking " + thinking) + ", but Pi uses " + active.model + " with thinking " + active.thinking + ".",
		);
	}
}

function reportSelection(ctx: ExtensionContext, selection: Selection, active: { model: string; thinking: string }): void {
	const adjusted = selection.thinking !== undefined && selection.thinking !== active.thinking;
	const isConfigured = (source: string) => source !== "inherited" && source !== "pi";
	if (!adjusted && !isConfigured(selection.modelSource) && !isConfigured(selection.thinkingSource)) return;
	const thinking = adjusted
		? active.thinking + " instead of " + selection.thinking + " (from " + selection.thinkingSource + "), which this model does not support"
		: active.thinking + " (from " + selection.thinkingSource + ")";
	ctx.ui.notify("Review model: " + active.model + " (from " + selection.modelSource + "), thinking: " + thinking, adjusted ? "warning" : "info");
}

type Scope =
	| { readonly type: "defaults" }
	| { readonly type: "target"; readonly kind: TargetKind }
	| { readonly type: "profile"; readonly name: string };

const TARGET_LABELS: Record<TargetKind, string> = {
	issue: "Issue",
	pr: "Pull request",
	branch: "Branch",
	commit: "Commit",
	uncommitted: "Uncommitted changes",
	folder: "Folder",
};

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
			title: (projectRoot === undefined ? "Review settings" : "Project review settings") + (changed ? " (unsaved changes)" : ""),
			note:
				(projectRoot === undefined ? "Unset values use the current session" : "Unset values use the global settings, then the current session") +
				(session ? ": " + session.model + ", thinking " + session.thinking : ""),
			items: mainMenu(ctx, draft, base, projectRoot !== undefined),
			initial: position,
		});
		position = action;
		if (action === undefined) {
			if (!changed || (await ctx.ui.confirm("Discard changes?", "The review settings have unsaved changes."))) return;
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
				if (!(error instanceof SettingsError)) throw error;
				ctx.ui.notify(error.message, "error");
				if (error.code === "settings-conflict" && (await ctx.ui.confirm("Reload settings?", "Discard your edits and load the other session's settings."))) {
					loaded = load();
					draft = loaded;
				}
			}
		} else if (action === "reset") {
			draft = { version: 1 };
		} else if (action === "add-profile") {
			const name = (await ctx.ui.input("Profile name", "letters, digits, dots, dashes, underscores"))?.trim();
			if (!name) continue;
			if (!isProfileName(name)) {
				ctx.ui.notify("Invalid profile name " + JSON.stringify(name) + ". Use up to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.", "error");
				continue;
			}
			const scope: Scope = { type: "profile", name };
			draft = await editScope(ctx, withChoice(draft, scope, choiceIn(draft, scope) ?? {}), scope, base);
			position = "profile:" + name;
		} else {
			draft = await editScope(ctx, draft, scopeFor(action), base);
		}
	}
}

/** The base holds the global settings below a project's overrides. It is empty when the draft is global itself. */
function mainMenu(ctx: ExtensionContext, draft: Settings, base: Settings, isProject: boolean): SelectItem[] {
	const item = (value: string, label: string): SelectItem => ({
		value,
		label,
		description: describeChoice(ctx, choiceIn(draft, scopeFor(value)), choiceIn(base, scopeFor(value))),
	});
	return [
		item("defaults", "All reviews"),
		...TARGET_KINDS.map((kind) => item("target:" + kind, TARGET_LABELS[kind])),
		...Object.keys(mergeSettings(base, draft).profiles ?? {}).map((name) => item("profile:" + name, "Profile " + name)),
		{ value: "add-profile", label: "Add profile", description: "A named model and thinking level to choose per review" },
		{ value: "reset", label: "Reset everything", description: isProject ? "Removes all project overrides" : "Clears all values and deletes all profiles" },
		{ value: "save", label: "Save" },
	];
}

async function editScope(ctx: ExtensionContext, settings: Settings, scope: Scope, base: Settings): Promise<Settings> {
	const global = choiceIn(base, scope);
	const unset = (value: string | undefined) => (value === undefined ? "not set" : value + " (global)");
	let draft = settings;
	let position: string | undefined;
	for (;;) {
		const choice = choiceIn(draft, scope) ?? {};
		const action = await pick(ctx, {
			title: scopeLabel(scope),
			items: [
				{ value: "model", label: "Model", description: choice.model ?? unset(global?.model) },
				{ value: "thinking", label: "Thinking", description: choice.thinking ?? unset(global?.thinking) },
				scope.type === "profile" && !global
					? { value: "remove", label: "Delete profile" }
					: { value: "remove", label: "Reset", description: "Unset model and thinking" },
			],
			initial: position,
		});
		position = action;
		if (action === undefined) return draft;
		if (action === "remove") return withChoice(draft, scope, undefined);
		if (action === "model") {
			const model = await pickModel(ctx, choice.model);
			if (model) draft = withChoice(draft, scope, { ...model, ...(choice.thinking && { thinking: choice.thinking }) });
		} else {
			const effective = mergeSettings(base, draft);
			const model = choiceIn(effective, scope)?.model ?? (scope.type === "target" ? effective.defaults?.model : undefined);
			const thinking = await pickThinking(ctx, choice.thinking, model);
			if (thinking) draft = withChoice(draft, scope, { ...(choice.model && { model: choice.model }), ...thinking });
		}
	}
}

const UNSET = "";

/** Returns undefined when the user cancels and an empty choice when the user unsets the model. */
async function pickModel(ctx: ExtensionContext, current: string | undefined): Promise<Pick<Choice, "model"> | undefined> {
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
	if (value === undefined) return undefined;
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
	if (value === undefined) return undefined;
	return value === UNSET ? {} : { thinking: parseThinking(value) };
}

/** Combinations that every review using them would reject. */
function unsupportedThinking(ctx: ExtensionContext, draft: Settings): string[] {
	const selections = [
		...TARGET_KINDS.map((kind) => resolveSettings(draft, kind)),
		...Object.entries(draft.profiles ?? {}).map(([name, profile]) =>
			resolveSettings({ version: 1, profiles: { [name]: profile } }, "pr", { profile: name }),
		),
	];
	const problems = new Set<string>();
	for (const selection of selections) {
		const model = selection.model === undefined ? undefined : lookUpModel(ctx, selection.model);
		if (!model) continue;
		try {
			thinkingFor(model, selection);
		} catch (error) {
			problems.add(messageOf(error));
		}
	}
	return [...problems];
}

function describeChoice(ctx: ExtensionContext, choice: Choice | undefined, global: Choice | undefined): string {
	const parts: string[] = [];
	const ref = choice?.model ?? global?.model;
	if (ref) {
		const model = lookUpModel(ctx, ref);
		const isAvailable = model && ctx.modelRegistry.hasConfiguredAuth(model);
		parts.push(ref + (choice?.model ? "" : " (global)") + (isAvailable ? "" : " (not available)"));
	}
	const thinking = choice?.thinking ?? global?.thinking;
	if (thinking) parts.push("thinking " + thinking + (choice?.thinking ? "" : " (global)"));
	return parts.join(", ") || "not set";
}

function scopeFor(value: string): Scope {
	if (value.startsWith("profile:")) return { type: "profile", name: value.slice("profile:".length) };
	const kind = TARGET_KINDS.find((candidate) => value === "target:" + candidate);
	return kind ? { type: "target", kind } : { type: "defaults" };
}

function scopeLabel(scope: Scope): string {
	if (scope.type === "defaults") return "All reviews";
	return scope.type === "target" ? TARGET_LABELS[scope.kind] : "Profile " + scope.name;
}

function choiceIn(settings: Settings, scope: Scope): Choice | undefined {
	if (scope.type === "defaults") return settings.defaults;
	if (scope.type === "target") return settings.targets?.[scope.kind];
	const profiles = settings.profiles ?? {};
	return Object.hasOwn(profiles, scope.name) ? profiles[scope.name] : undefined;
}

/** An undefined choice removes it. Emptied parts disappear, so that undoing an edit equals not making it. */
function withChoice(settings: Settings, scope: Scope, choice: Choice | undefined): Settings {
	const { defaults, targets, profiles, ...rest } = settings;
	const isSet = choice !== undefined && Object.keys(choice).length > 0;
	const replace = (group: Readonly<Record<string, Choice>> | undefined, key: string, keep: boolean) => {
		const { [key]: _removed, ...others } = group ?? {};
		const next = keep && choice ? { ...group, [key]: choice } : others;
		return Object.keys(next).length > 0 ? next : undefined;
	};
	const nextDefaults = scope.type === "defaults" ? (isSet ? choice : undefined) : defaults;
	const nextTargets = scope.type === "target" ? replace(targets, scope.kind, isSet) : targets;
	const nextProfiles = scope.type === "profile" ? replace(profiles, scope.name, choice !== undefined) : profiles;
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
	readonly items: SelectItem[];
	/** The value to start on. */
	readonly initial?: string | undefined;
};

/** Returns the chosen value, or undefined when the user cancels. */
async function pick(ctx: ExtensionContext, options: PickOptions): Promise<string | undefined> {
	if (ctx.mode === "tui") return pickInTerminal(ctx, options);
	// Custom components exist only in the terminal; other hosts show their own dialog.
	const labels = options.items.map((item) => (item.description ? item.label + ": " + item.description : item.label));
	const title = options.note ? options.title + "\n" + options.note : options.title;
	const chosen = await ctx.ui.select(title, labels);
	return chosen === undefined ? undefined : options.items[labels.indexOf(chosen)]?.value;
}

const LIST_KEYS = ["tui.select.up", "tui.select.down", "tui.select.pageUp", "tui.select.pageDown", "tui.select.confirm", "tui.select.cancel"] as const;

function pickInTerminal(ctx: ExtensionContext, { title, note, items, initial }: PickOptions): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>(
		(tui, theme, keybindings, done) => {
			const search = new Input();
			let list: SelectList;
			const showItems = (shown: SelectItem[], selected: number) => {
				list = new SelectList(
					shown,
					12,
					{
						selectedPrefix: (text) => theme.fg("accent", text),
						selectedText: (text) => theme.fg("accent", text),
						description: (text) => theme.fg("muted", text),
						scrollInfo: (text) => theme.fg("dim", text),
						noMatch: () => theme.fg("warning", "  No matches"),
					},
					{ minPrimaryColumnWidth: 24, maxPrimaryColumnWidth: 60 },
				);
				list.setSelectedIndex(selected);
				list.onSelect = (item) => done(item.value);
				list.onCancel = () => done(undefined);
			};
			showItems(items, Math.max(0, items.findIndex((item) => item.value === initial)));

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
							showItems(query ? fuzzyFilter(items, query, (item) => item.label + " " + (item.description ?? "")) : items, 0);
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
