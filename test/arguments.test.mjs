import test from "node:test";
import assert from "node:assert/strict";
import { parseReview } from "../src/extension/arguments.ts";

test("branch takes a base in direct mode and preserves independent overrides", () => {
	const command = parseReview('branch origin/main --profile quick --thinking high --extra "test these changes"');
	assert.deepEqual(command.request, { kind: "branch", ref: "HEAD", base: "origin/main" });
	assert.equal(command.overrides.profile, "quick");
	assert.equal(command.overrides.thinking, "high");
	assert.equal(command.extra, "test these changes");
});
test("--instructions and its earlier name --extra give the same guidance", () => {
	assert.equal(parseReview('issue 4 --instructions "check retries"').instructions, "check retries");
	assert.equal(parseReview('issue 4 --extra "check retries"').instructions, "check retries");
});
test("mode flags are off unless named and reach the request that they fit", () => {
	const modes = (line) => {
		const { followUp, since, full, reproduce } = parseReview(line);
		const flags = Object.entries({ followUp, since, full, reproduce });
		return Object.fromEntries(flags.filter(([, value]) => value !== undefined));
	};
	assert.deepEqual(modes("pr 7"), {});
	assert.deepEqual(modes("pr 7 --follow-up"), { followUp: true });
	assert.deepEqual(modes("pr 7 --since 0a1B2c3"), { since: "0a1B2c3" });
	assert.deepEqual(modes("--full pr 7"), { full: true });
	assert.deepEqual(modes("issue 4 --reproduce"), { reproduce: true });
});
test("mode flags reject every other target and every combination", () => {
	const scopes = ["--follow-up", "--since abc1234", "--full"];
	const targets = ["", "uncommitted", "branch main", "commit abc1234", "folder .", "issue 4", "pr 7"];
	for (const target of targets) {
		if (target !== "pr 7") {
			for (const flag of scopes) {
				assert.throws(() => parseReview(target + " " + flag), /PRs only/, target + flag);
			}
		}
		if (target !== "issue 4") {
			assert.throws(() => parseReview(target + " --reproduce"), /issues only/, target);
		}
	}
	for (const first of scopes) {
		for (const second of scopes) {
			if (first !== second) {
				assert.throws(() => parseReview("pr 7 " + first + " " + second), /Choose one/, first + second);
			}
		}
	}
});
test("direct commands reject ambiguous actions and incomplete values", () => {
	for (const command of [
		"pr 2 3",
		"issue 5 6",
		"pr 1 --no-checkout --checkout",
		"uncommitted --checkout",
		'folder "unterminated',
		"commit",
		"pr 1 --instructions one --extra two",
		"pr 1 --since",
		"pr 1 --since=",
		"pr 1 --since main",
		"pr 1 --since abc1234..def5678",
		"unknown",
	]) {
		assert.throws(() => parseReview(command), command);
	}
});
