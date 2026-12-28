/** Pi's own pickers for a model and a thinking level, for every place where pi-review asks for one. */
import type { Api, Model } from "@earendil-works/pi-ai";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	ModelSelectorComponent,
	parseArgs,
	resolveModelScopeWithDiagnostics,
	SettingsManager,
	ThinkingSelectorComponent,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionContext, ModelRuntime, ScopedModel } from "@earendil-works/pi-coding-agent";
import { isUntrustedWorktree } from "../jobs/jobs.mjs";
import type { ThinkingLevel } from "../settings.mjs";
import { pick } from "./picker.ts";

/** The provider/model form in which settings and reviews name a model. */
export function modelRef(model: Model<Api>): string {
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
 * which must not suggest who receives its code. There, only --models and the user's own settings count, whatever the
 * project's settings say now: Pi read them when the session started.
 */
async function scopedModels(ctx: ExtensionContext): Promise<ReadonlyArray<ScopedModel>> {
	if (!ctx.isProjectTrusted() || !(await isUntrustedWorktree(ctx.cwd))) {
		return ctx.scopedModels;
	}
	// Pi then ignores enabledModels in all settings.
	if (parseArgs(process.argv.slice(2)).models) {
		return ctx.scopedModels;
	}
	const settings = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: false });
	const patterns = settings.getGlobalSettings().enabledModels ?? [];
	const { scopedModels: scoped, diagnostics } = await resolveModelScopeWithDiagnostics(patterns, runtimeOf(ctx));
	const problems = [
		...settings.drainErrors().map(({ scope, path, error }) => (path ?? scope + " settings") + ": " + error.message),
		...diagnostics.map(({ message }) => message),
	];
	if (problems.length > 0) {
		ctx.ui.notify(
			"Cannot use all scoped models of your Pi settings:\n" +
				problems.join("\n") +
				(scoped.length === 0 ? "\nThe list shows all models instead." : ""),
			"warning",
		);
	}
	return scoped;
}

/** Let the user choose a model, first among the scoped ones. Returns undefined when the user cancels. */
export async function pickModel(
	ctx: ExtensionContext,
	current: Model<Api> | undefined,
): Promise<Model<Api> | undefined> {
	return pickScopedModel(ctx, current, await scopedModels(ctx));
}

async function pickScopedModel(
	ctx: ExtensionContext,
	current: Model<Api> | undefined,
	scoped: ReadonlyArray<ScopedModel>,
): Promise<Model<Api> | undefined> {
	if (ctx.mode === "tui") {
		return ctx.ui.custom<Model<Api> | undefined>(
			(tui, _theme, _keys, done) =>
				new ModelSelectorComponent(tui, current, runtimeOf(ctx), scoped, done, () => done(undefined)),
			{ blocked: { kind: "question", message: "Model" } },
		);
	}
	const models = new Map(
		[...scoped.map(({ model }) => model), ...ctx.modelRegistry.getAvailable()].map((model) => [modelRef(model), model]),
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
	const scoped = await scopedModels(ctx);
	let current: Model<Api> | undefined = ctx.model;
	for (;;) {
		const model = await pickScopedModel(ctx, current, scoped);
		if (!model) {
			return undefined;
		}
		const levels = getSupportedThinkingLevels(model);
		const [only] = levels;
		const level = levels.length === 1 ? only : await pickThinking(ctx, clampThinkingLevel(model, thinking), levels);
		if (level) {
			return { model: modelRef(model), thinking: level };
		}
		current = model;
	}
}
