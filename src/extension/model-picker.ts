/** Pi's own pickers for a model and a thinking level, for every place where pi-review asks for one. */
import type { Api, Model } from "@earendil-works/pi-ai";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	ModelSelectorComponent,
	resolveModelScopeWithDiagnostics,
	SettingsManager,
	ThinkingSelectorComponent,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionContext, ModelRuntime, ScopedModel } from "@earendil-works/pi-coding-agent";
import { isUntrustedWorktree } from "../jobs/jobs.mjs";
import type { ThinkingLevel } from "../settings.mjs";
import { pick } from "./picker.ts";

function refOf(model: Model<Api>): string {
	return model.provider + "/" + model.id;
}

/** Pi's registry for extensions does not declare the runtime behind it. */
function hasRuntime(registry: object): registry is { readonly runtime: ModelRuntime } {
	return (
		"runtime" in registry &&
		typeof registry.runtime === "object" &&
		registry.runtime !== null &&
		"getAvailableSnapshot" in registry.runtime
	);
}

/** What Pi's own model picker reads the models from. */
function runtimeOf(ctx: ExtensionContext): ModelRuntime {
	const registry: object = ctx.modelRegistry;
	if (!hasRuntime(registry)) {
		throw new TypeError("Cannot show Pi's model picker: this version of Pi does not give access to its models.");
	}
	return registry.runtime;
}

/**
 * The scoped models of this session. In the worktree of a review they can come from the settings of the reviewed change,
 * which must not suggest who receives its code. The user's own settings decide there.
 */
async function scopedModels(ctx: ExtensionContext): Promise<ReadonlyArray<ScopedModel>> {
	if (!ctx.isProjectTrusted() || !(await isUntrustedWorktree(ctx.cwd))) {
		return ctx.scopedModels;
	}
	const settings = SettingsManager.create(ctx.cwd);
	if (!settings.getProjectSettings().enabledModels) {
		return ctx.scopedModels;
	}
	const own = settings.getGlobalSettings().enabledModels ?? [];
	return own.length > 0 ? (await resolveModelScopeWithDiagnostics(own, runtimeOf(ctx))).scopedModels : [];
}

/** Let the user choose a model, first among the scoped ones. Returns undefined when the user cancels. */
export async function pickModel(
	ctx: ExtensionContext,
	current: Model<Api> | undefined,
): Promise<Model<Api> | undefined> {
	const scoped = await scopedModels(ctx);
	if (ctx.mode === "tui") {
		return ctx.ui.custom<Model<Api> | undefined>(
			(tui, _theme, _keys, done) =>
				new ModelSelectorComponent(tui, current, runtimeOf(ctx), scoped, done, () => done(undefined)),
			{ blocked: { kind: "question", message: "Model" } },
		);
	}
	const models = new Map(
		[...scoped.map(({ model }) => model), ...ctx.modelRegistry.getAvailable()].map((model) => [refOf(model), model]),
	);
	const ref = await pick(ctx, {
		title: "Model",
		items: Array.from(models, ([value, { name }]) => ({ value, label: value, description: name })),
	});
	return ref === undefined ? undefined : models.get(ref);
}

/** Let the user choose one of these levels. Returns undefined when the user cancels. */
export async function pickThinking(
	ctx: ExtensionContext,
	current: ThinkingLevel,
	levels: ReadonlyArray<ThinkingLevel>,
): Promise<ThinkingLevel | undefined> {
	if (ctx.mode === "tui") {
		return ctx.ui.custom<ThinkingLevel | undefined>(
			(_tui, _theme, _keys, done) => new ThinkingSelectorComponent(current, [...levels], done, () => done(undefined)),
			{ blocked: { kind: "question", message: "Thinking" } },
		);
	}
	const chosen = await pick(ctx, { title: "Thinking", items: levels.map((level) => ({ value: level, label: level })) });
	return levels.find((level) => level === chosen);
}

/**
 * Let the user choose a model and then its thinking level, starting on the ones in use. Going back from the thinking
 * level returns to the models. Returns undefined when the user cancels.
 */
export async function pickModelAndThinking(
	ctx: ExtensionContext,
	thinking: ThinkingLevel,
): Promise<{ model: string; thinking: ThinkingLevel } | undefined> {
	let current: Model<Api> | undefined = ctx.model;
	for (;;) {
		const model = await pickModel(ctx, current);
		if (!model) {
			return undefined;
		}
		const levels = getSupportedThinkingLevels(model);
		const [only] = levels;
		const level = levels.length === 1 ? only : await pickThinking(ctx, clampThinkingLevel(model, thinking), levels);
		if (level) {
			return { model: refOf(model), thinking: level };
		}
		current = model;
	}
}
