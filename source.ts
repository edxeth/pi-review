import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { git } from "./lib/targets.mjs";
import type { Job } from "./lib/jobs.mjs";

/**
 * Read pinned Git objects only. Never follow a submitted symlink or run a worktree program.
 *
 * @param onRead - Called when a call returned pinned content. An empty diff or a search without matches is none.
 */
export function registerSource(pi: ExtensionAPI, job: Job, onRead?: () => void) {
	const { head, base, mergeBase, kind } = job.target;
	const from = job.followUp?.from;
	const read = (args: Array<string>) => git(job.checkout.root, args);
	pi.registerTool({
		name: "review_source",
		exposure: "model-only",
		label: "Review source",
		description:
			"Inspect the pinned repository. Start with diff for changes, files for the tree or search for literal text. Read paths relative to root. Offset counts characters." +
			(from
				? " This review covers part of a pull request: diff shows only what changed since the previous revision. Set side to base for the full pull request diff, as context. Side previous reads files, search and history at the previous revision."
				: ""),
		parameters: Type.Object({
			action: StringEnum(["diff", "files", "file", "search", "history"]),
			path: Type.Optional(Type.String()),
			query: Type.Optional(Type.String()),
			side: Type.Optional(StringEnum(["head", "base", "previous"])),
			offset: Type.Optional(Type.Integer({ minimum: 0 })),
		}),
		async execute(_id, { action, path, query, side, offset = 0 }) {
			const ref = side === "base" ? base : side === "previous" ? from : head;
			if (!ref) {
				throw new Error("No " + side + " revision for this target.");
			}
			if (
				path !== undefined &&
				(path.startsWith("/") ||
					path.split("/").some((part) => !part || part === "." || part === "..") ||
					path.includes("\0"))
			) {
				throw new Error("Expected a repository-relative file path.");
			}
			const paths = path ? ["--", ":(literal)" + path] : ["--"];
			const content = async () => {
				switch (action) {
					case "diff":
						if (kind === "commit") {
							return read([
								"show",
								"--first-parent",
								"--root",
								"--no-ext-diff",
								"--no-textconv",
								"--format=medium",
								head,
								...paths,
							]);
						}
						if (!mergeBase) {
							throw new Error("No comparison for this target. Use files, history or search.");
						}
						return read([
							"diff",
							"--no-ext-diff",
							"--no-textconv",
							from && side !== "base" ? from : mergeBase,
							head,
							...paths,
						]);
					case "files":
						return read(["ls-tree", "-r", "--name-only", ref, ...paths]);
					case "file":
						if (!path) {
							throw new Error("File path required.");
						}
						return read(["cat-file", "blob", ref + ":" + path]);
					case "history":
						return read(["log", "-30", "--format=%h %s", ref, ...paths]);
					case "search":
						if (!query) {
							throw new Error("Literal search query required.");
						}
						return read(["grep", "-n", "-I", "--no-textconv", "-F", "-e", query, ref, ...paths]);
					default:
						throw new Error("Unknown review source operation.");
				}
			};
			const raw = await content();
			const end = offset + 16_000;
			const page = raw.slice(offset, end);
			// For a commit without changes, the diff still has a header. git() returns "(no matches)" for an empty search.
			const found = action === "diff" ? /^(diff|Submodule) /m.test(raw) : action !== "search" || raw !== "(no matches)";
			if (page && found) {
				onRead?.();
			}
			const text = page + (raw.length > end ? "\n[more at offset " + end + "]" : "");
			return { content: [{ type: "text", text: text || "(empty)" }], details: { action } };
		},
	});
	pi.setActiveTools(["review_source"]);
}
