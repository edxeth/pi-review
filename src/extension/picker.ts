/** The list that pi-review shows for a choice in the terminal. */
import { DynamicBorder, keyText } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	Box,
	Container,
	fuzzyFilter,
	Input,
	SelectList,
	Spacer,
	Text,
	stripTerminalSequences,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { Component, Focusable, SelectItem } from "@earendil-works/pi-tui";
import { listTheme } from "./list-theme.ts";

/** A review target or setting and the choices available in this terminal. */
type PickerOptions = {
	readonly title: string;
	/** What needs attention, shown beside the title. */
	readonly status?: string | undefined;
	readonly note?: string | undefined;
	readonly items: ReadonlyArray<SelectItem>;
	/** The value to start on. */
	readonly initial?: string | undefined;
	/** Shown when the filter matches nothing. Without it, the list has no filter. */
	readonly noMatch?: string | undefined;
};

const LIST_KEYS = [
	"tui.select.up",
	"tui.select.down",
	"tui.select.pageUp",
	"tui.select.pageDown",
	"tui.select.confirm",
	"tui.select.cancel",
] as const;

/** The user's own keys, without the actions that have none. */
function keyHints(): string {
	const move = [keyText("tui.select.up"), keyText("tui.select.down")].filter(Boolean).join("/");
	const confirm = keyText("tui.select.confirm");
	const cancel = keyText("tui.select.cancel");
	return [move && move + " move", confirm && confirm + " select", cancel && cancel + " back"]
		.filter(Boolean)
		.join(" • ");
}

/** Pi drops or clips the entire description column on narrow terminals. Keep the current choice readable. */
function listWithDetails(list: SelectList): Component {
	return {
		invalidate: () => list.invalidate(),
		render(width) {
			const rows = list.render(width);
			const detail = list.getSelectedItem()?.description;
			if (detail) {
				const plain = stripTerminalSequences(detail);
				if (!rows.some((row) => stripTerminalSequences(row).trimEnd().endsWith(plain))) {
					// A profile's instructions can fill pages. Keep the menu and controls in view.
					rows.push("", ...wrapTextWithAnsi(truncateToWidth(detail, width * 2, "…"), width));
				}
			}
			return rows;
		},
	};
}

/** Let the user choose one item. Returns its value, or undefined when the user cancels. */
export function pickInTerminal(
	ctx: ExtensionContext,
	{ title, status, note, items, initial, noMatch }: PickerOptions,
): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>(
		(tui, theme, keybindings, done) => {
			const search =
				noMatch === undefined
					? undefined
					: new Input({ placeholder: "Type to filter", placeholderStyle: (text) => theme.fg("dim", text) });
			const listSlot = new Container();
			let list: SelectList;
			const showItems = (shown: ReadonlyArray<SelectItem>, selected: number) => {
				list = new SelectList(
					// Colored here, because the list gives the whole selected row, description included, one color.
					shown.map((item) => ({
						...item,
						...(item.description && { description: theme.fg("muted", item.description) }),
					})),
					12,
					{ ...listTheme(theme), noMatch: () => theme.fg("warning", noMatch ?? "Nothing to choose") },
					{
						minPrimaryColumnWidth: 24,
						maxPrimaryColumnWidth: 60,
						truncatePrimary: ({ text, maxWidth, isSelected }) =>
							truncateToWidth(text, maxWidth, isSelected ? theme.fg("accent", "…") : "…"),
					},
				);
				list.setSelectedIndex(selected);
				list.onSelect = (item) => done(item.value);
				list.onCancel = () => done(undefined);
				listSlot.clear();
				listSlot.addChild(listWithDetails(list));
			};
			showItems(
				items,
				Math.max(
					0,
					items.findIndex((item) => item.value === initial),
				),
			);

			const heading = theme.fg("accent", theme.bold(title)) + (status ? theme.fg("warning", " ● " + status) : "");
			const content = new Box(1, 0);
			content.addChild(new Text(heading, 0, 0));
			if (note) {
				content.addChild(new Text(theme.fg("dim", note), 0, 0));
			}
			if (search) {
				content.addChild(search);
			}
			content.addChild(new Spacer(1));
			content.addChild(listSlot);
			content.addChild(new Spacer(1));
			content.addChild(new Text(theme.fg("dim", keyHints()), 0, 0));

			const container = new Container();
			container.addChild(new DynamicBorder((text) => theme.fg("border", text)));
			container.addChild(content);
			container.addChild(new DynamicBorder((text) => theme.fg("border", text)));

			const component: Component & Focusable = {
				capturesViewportInput: true,
				get focused() {
					return search?.focused ?? false;
				},
				set focused(value) {
					if (search) {
						search.focused = value;
					}
				},
				render: (width) => container.render(width),
				invalidate: () => container.invalidate(),
				handleInput(data) {
					if (!search || LIST_KEYS.some((key) => keybindings.matches(data, key))) {
						list.handleInput(data);
					} else {
						const previous = search.getValue();
						search.handleInput(data);
						const query = search.getValue();
						if (query !== previous) {
							showItems(
								query ? fuzzyFilter([...items], query, (item) => item.label + " " + (item.description ?? "")) : items,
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

/** Returns the chosen value, or undefined when the user cancels. */
export async function pick(ctx: ExtensionContext, options: PickerOptions): Promise<string | undefined> {
	if (ctx.mode === "tui") {
		return pickInTerminal(ctx, { noMatch: "No matches", ...options });
	}
	// Custom components exist only in the terminal; other hosts show their own dialog.
	const labels = options.items.map((item) => (item.description ? item.label + ": " + item.description : item.label));
	const heading = options.status ? options.title + " (" + options.status + ")" : options.title;
	const title = options.note ? heading + "\n" + options.note : heading;
	const chosen = await ctx.ui.select(title, labels);
	return chosen === undefined ? undefined : options.items[labels.indexOf(chosen)]?.value;
}
