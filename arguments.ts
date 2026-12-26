import { parseArgs } from "node:util";
import type { Request } from "./lib/targets.mjs";

/** Preserve path boundaries without evaluating shell expressions. */
export function words(value: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;

	for (let i = 0; i < value.length; i++) {
		const char = value[i];

		if (quote) {
			if (char === "\\" && i + 1 < value.length) {
				current += value[i + 1];
				i += 1;
				continue;
			}
			if (char === quote) {
				quote = null;
				continue;
			}
			current += char;
			continue;
		}

		if (char === '"' || char === "'") {
			quote = char;
			continue;
		}

		if (/\s/.test(char)) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
			continue;
		}

		current += char;
	}

	if (quote) throw new Error("Unterminated quote in /review arguments.");
	if (current.length > 0) tokens.push(current);

	return tokens;
}

/** Parse an interactive /review command. Branch takes a base, never a source. */
export function parseReview(line: string) {
	const { values, positionals } = parseArgs({
		args: words(line),
		allowPositionals: true,
		options: {
			model: { type: "string" },
			thinking: { type: "string" },
			profile: { type: "string" },
			extra: { type: "string" },
			repo: { type: "string" },
			checkout: { type: "boolean" },
			"no-checkout": { type: "boolean" },
		},
	});
	const [kind, ...refs] = positionals;
	if (values.checkout && values["no-checkout"]) throw new Error("Choose either --checkout or --no-checkout.");
	if ((values.checkout || values["no-checkout"]) && kind !== "pr") throw new Error("Checkout flags apply to PRs only.");
	if (values.repo && kind !== "pr" && kind !== "issue") throw new Error("--repo applies to PRs and issues only.");
	const request = (): Request | null => {
		const ref = refs[0];
		if (!kind) return null;
		if (kind === "folder" && refs.length) return { kind, paths: refs };
		if (kind === "uncommitted" && refs.length === 0) return { kind };
		if (refs.length === 1 && ref) {
			if (kind === "branch") return { kind, ref: "HEAD", base: ref };
			if (kind === "pr" || kind === "issue") return { kind, ref, repo: values.repo };
			if (kind === "commit") return { kind, ref };
		}
		throw new Error(
			"Usage: /review [uncommitted | branch BASE | commit SHA | pr NUMBER_OR_URL | issue NUMBER_OR_URL | folder PATH...]",
		);
	};
	const { model, thinking, profile, extra, checkout } = values;
	return { request: request(), overrides: { model, thinking, profile }, extra, checkout };
}
