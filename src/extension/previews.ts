/** Human-facing previews. Pi sends the original message content to the model, not these rows. */
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { titleOf } from "../jobs/jobs.mjs";
import type { Job } from "../jobs/jobs.mjs";
import type { ExtensionContext, MessageRenderer, Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	Box,
	Markdown,
	Spacer,
	Text,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

const SEPARATOR = " · ";

/** A commit's title already contains the pinned revision. */
export function reviewAt(job: Job) {
	const title = titleOf(job);
	return job.target.kind === "commit" ? title : title + " · " + job.target.head.slice(0, 12);
}

/**
 * Draw in the current terminal theme and let long target names wrap above the editor.
 *
 * @param options.activity - What the agent does with the target that `title` names.
 * @param options.action - What /end-review does now.
 */
export function reviewWidget(
	ctx: ExtensionContext,
	title: string,
	{ activity, action }: { readonly activity?: string; readonly action?: string } = {},
) {
	const lead = activity ? activity + " " : "";
	// Pi's RPC bridge forwards string arrays only.
	if (ctx.mode !== "tui") {
		ctx.ui.setWidget("review", [lead + title + (action ? SEPARATOR + action + " with /end-review" : "")]);
		return;
	}
	ctx.ui.setWidget("review", (_tui, theme) => {
		const name = theme.fg("toolTitle", theme.bold(title));
		// The spacing and color of the dot match the panels of pi-subagents, which Pi draws next to this line.
		const hint = action
			? theme.fg("muted", SEPARATOR) + theme.fg("dim", action + " with ") + theme.fg("accent", "/end-review")
			: "";
		return new Text((lead && theme.fg("accent", lead)) + name + hint, 1, 0);
	});
}

const outcomes = new Map<string, { icon: string; color: ThemeColor; review: string; fix: string }>([
	["completed", { icon: "✓", color: "success", review: "Report ready", fix: "Fix finished" }],
	["waiting", { icon: "?", color: "warning", review: "Needs your input", fix: "Fix needs input" }],
	["failed", { icon: "✗", color: "error", review: "Review failed", fix: "Fix failed" }],
	["refused", { icon: "!", color: "warning", review: "Review refused", fix: "Fix refused" }],
	["cancelled", { icon: "○", color: "muted", review: "Cancelled", fix: "Fix cancelled" }],
	["interrupted", { icon: "!", color: "warning", review: "Interrupted", fix: "Fix interrupted" }],
]);

function card(theme: Theme, pad: number, background: ThemeBg) {
	return new Box(pad, 1, (line) => theme.bg(background, line));
}

/** Older sessions have the event text but no display labels. They must still open offline. */
function hasTitles(details: unknown): details is { titles: Record<string, string> } {
	return (
		typeof details === "object" &&
		details !== null &&
		"titles" in details &&
		typeof details.titles === "object" &&
		details.titles !== null &&
		!Array.isArray(details.titles) &&
		Object.values(details.titles).every((name) => typeof name === "string")
	);
}

function safeTitle(text: string) {
	return stripTerminalSequences(text)
		.replaceAll(/[\p{C}\p{Zl}\p{Zp}]/gu, "")
		.trim();
}

function readUpdates(content: string, details: unknown) {
	const events = [];
	const titles = hasTitles(details) ? details.titles : {};
	for (const line of content.split("\n").slice(1)) {
		const match = /^(?:fix ([\w-]+) of )?review ([\w-]+): ([a-z]+)$/.exec(line);
		if (!match) {
			return [];
		}
		const [, fix, id, phase] = match;
		const outcome = outcomes.get(phase);
		if (!outcome) {
			return [];
		}
		const name = Object.hasOwn(titles, id) ? safeTitle(titles[id]) : "";
		const title: string = name || "Review " + (events.length + 1);
		events.push({ title, fix, id, icon: outcome.icon, color: outcome.color, text: fix ? outcome.fix : outcome.review });
	}
	return events;
}

type Update = ReturnType<typeof readUpdates>[number];

function labelFor(title: string, theme: Theme, room: number) {
	const separator = title.lastIndexOf(" · ");
	const name = separator < 0 ? title : title.slice(0, separator);
	const repo = separator < 0 || visibleWidth(title) > room ? "" : title.slice(separator);
	const shown = stripTerminalSequences(truncateToWidth(name, room, "…"));
	return theme.fg("toolTitle", theme.bold(shown)) + theme.fg("dim", repo);
}

function updateRows(update: Update, theme: Theme, width: number, expanded: boolean) {
	const { title, fix, id, icon, color, text } = update;
	const mark = theme.fg(color, icon);
	const status = theme.fg(color, text);
	const room = width - visibleWidth(text) - 5;
	const rows = [];
	if (room >= 10 && (!expanded || visibleWidth(title) <= room)) {
		rows.push(mark + " " + labelFor(title, theme, room) + theme.fg("dim", " · ") + status);
	} else {
		rows.push(mark + " " + labelFor(title, theme, visibleWidth(title)), "  " + status);
	}
	if (expanded) {
		rows.push(theme.fg("dim", "  Review  " + id));
		if (fix) {
			rows.push(theme.fg("dim", "  Fix     " + fix));
		}
	}
	return rows.flatMap((row) => wrapTextWithAnsi(row, width));
}

/** Render a batch as one notification, keeping raw IDs available through Pi's expand key. */
export const renderWake: MessageRenderer = (message, options, theme) => {
	if (typeof message.content !== "string") {
		return undefined;
	}
	const events = readUpdates(message.content, message.details);
	if (!events.length) {
		return undefined;
	}
	const background = events.some((event) => event.color === "error")
		? "toolErrorBg"
		: events.every((event) => event.color === "success")
			? "toolSuccessBg"
			: "toolPendingBg";
	const box = card(theme, options.outputPad, background);
	box.addChild({
		invalidate() {},
		render(width) {
			const rows = events.flatMap((event) => updateRows(event, theme, width, options.expanded));
			if (!options.expanded && options.keyText("app.tools.expand")) {
				const hint = options.keyHint("app.tools.expand", "to expand");
				const first = rows[0];
				if (visibleWidth(first) + visibleWidth(hint) + 3 <= width) {
					rows[0] = first + "   " + hint;
				} else {
					const short = stripTerminalSequences(truncateToWidth("  " + hint, width, "…"));
					rows.push(theme.fg("dim", short));
				}
			}
			return rows;
		},
	});
	return box;
};

/** Keep the report readable as Markdown, including any freshness or incomplete-review warning. */
export const renderReport: MessageRenderer = (message, options, theme) => {
	if (typeof message.content !== "string") {
		return undefined;
	}
	const warning = /(?:^|\n\n)\*\*Warning:\*\*/.test(message.content);
	const box = card(theme, options.outputPad, "customMessageBg");
	const heading = /^## ([^\n]+)\n\n/.exec(message.content);
	const title = heading ? safeTitle(heading[1]) : warning ? "Review warning" : "Review report";
	const mark = warning ? theme.fg("warning", "!") : theme.fg("accent", "◆");
	box.addChild(new Text(mark + " " + theme.fg("toolTitle", theme.bold(title)), 0, 0));
	box.addChild(new Spacer(1));
	box.addChild(
		new Markdown(stripTerminalSequences(message.content.slice(heading?.[0].length ?? 0)), 0, 0, getMarkdownTheme()),
	);
	return box;
};
