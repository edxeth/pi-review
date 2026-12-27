import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
	extends: [cloudflare],
	env: cloudflare.env,
	ignorePatterns: cloudflare.ignorePatterns,
	rules: {
		// This repository has no React. The rule mistakes any function named "use" for a hook.
		"react-hooks/rules-of-hooks": "off",
		// Text from GitHub, Git and containers is cleaned with patterns that must name control characters.
		"eslint/no-control-regex": "off",
		// Short helpers stay beside their only use.
		"unicorn/consistent-function-scoping": "off",
		// The Node test runner tracks the promise that a top-level test() returns.
		"typescript/no-floating-promises": [
			"error",
			{ allowForKnownSafeCalls: [{ from: "package", name: "test", package: "node:test" }] },
		],
	},
	overrides: [
		{
			// Plain JavaScript cannot annotate a callback parameter as unknown.
			files: ["**/*.mjs"],
			rules: { "typescript/use-unknown-in-catch-callback-variable": "off" },
		},
	],
});
