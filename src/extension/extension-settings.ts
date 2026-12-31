/** The screen on which the user chooses the extensions that reviews run without. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SelectItem } from "@earendil-works/pi-tui";
import type { InstalledExtension } from "../jobs/extensions.mjs";
import { excludedBy, withExtensionRule } from "../settings.mjs";
import type { ExtensionRules } from "../settings.mjs";
import { pick } from "./picker.ts";

/** Rules that apply below the ones being edited. */
export type Layer = { readonly label: string; readonly rules: ExtensionRules | undefined };

const rulesOf = (layers: ReadonlyArray<Layer>) => layers.map(({ rules }) => rules);

/** One line for the menu: what the review runs without, and whether that is set here. */
export function describeExclusions(own: ExtensionRules | undefined, below: ReadonlyArray<Layer>): string {
	const excluded = excludedBy(...rulesOf(below), own);
	const origin = own || excluded.length === 0 ? "" : " (inherited)";
	return excluded.length > 0 ? "without " + excluded.join(", ") + origin : "all loaded";
}

/** The highest layer that excludes the name, when that is the outcome of all of them. */
function excludingLayer(name: string, below: ReadonlyArray<Layer>) {
	return excludedBy(...rulesOf(below)).includes(name)
		? [...below].reverse().find(({ rules }) => rules?.includes("-" + name))
		: undefined;
}

function describeState(name: string, own: ExtensionRules | undefined, below: ReadonlyArray<Layer>): string {
	const layer = excludingLayer(name, below);
	if (own?.includes("-" + name)) {
		return "excluded";
	}
	if (!layer) {
		return "loaded";
	}
	return own?.includes("+" + name) ? "loaded here, excluded by " + layer.label : "excluded by " + layer.label;
}

/** What the user must know about a name besides its state. */
function describeInstallation(copies: ReadonlyArray<InstalledExtension>): string {
	if (copies.length === 0) {
		return ", not installed";
	}
	const roots = new Set(copies.map(({ root }) => root));
	const shared = roots.size > 1 ? ", " + roots.size + " extensions with this name: " + [...roots].join(", ") : "";
	return (copies.some(({ enabled }) => enabled) ? "" : ", disabled in Pi") + shared;
}

/**
 * Let the user switch extensions on and off for reviews, until the user goes back.
 *
 * @param own - The rules to edit.
 * @param below - The layers that these rules override, lowest first.
 * @returns The edited rules, possibly empty.
 */
export async function editExtensions(
	ctx: ExtensionContext,
	title: string,
	installed: ReadonlyArray<InstalledExtension>,
	own: ExtensionRules | undefined,
	below: ReadonlyArray<Layer>,
): Promise<ExtensionRules> {
	const configured = [...rulesOf(below), own].flatMap((rules) => rules?.map((rule) => rule.slice(1)) ?? []);
	const loaded = installed.flatMap(({ name, enabled }) => (enabled ? [name] : []));
	const names = new Set([...loaded, ...configured]);
	const copiesOf = (name: string) => installed.filter((extension) => extension.name === name);
	const isOwn = (name: string) => name === "pi-review" || copiesOf(name).some((extension) => extension.isOwn);
	let rules = own ?? [];
	let position: string | undefined;
	for (;;) {
		const items = [...names].map((name): SelectItem => {
			const state = isOwn(name) ? "always loaded, it runs the review" : describeState(name, rules, below);
			return { value: name, label: name, description: state + describeInstallation(copiesOf(name)) };
		});
		const note = "Choose an extension to exclude it from reviews or to bring it back";
		position = await pick(ctx, { title, note, items, initial: position });
		if (position === undefined) {
			return rules;
		}
		const name = position;
		if (isOwn(name)) {
			ctx.ui.notify(name + " cannot be excluded, because it runs the review.", "warning");
			continue;
		}
		const isExcluded = !excludedBy(...rulesOf(below), rules).includes(name);
		const isInherited = isExcluded === (excludingLayer(name, below) !== undefined);
		rules = withExtensionRule(rules, name, isInherited ? undefined : isExcluded ? "-" : "+");
		if (isExcluded && name === "pi-context") {
			ctx.ui.notify(
				"Without pi-context, reviews can again use the skills and tools that pi-context.json holds back.",
				"warning",
			);
		}
	}
}
