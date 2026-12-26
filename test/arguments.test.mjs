import test from "node:test";
import assert from "node:assert/strict";
import { parseReview } from "../arguments.ts";

test("branch takes a base in direct mode and preserves independent overrides", () => {
	const command = parseReview('branch origin/main --profile quick --thinking high --extra "test these changes"');
	assert.deepEqual(command.request, { kind: "branch", ref: "HEAD", base: "origin/main" });
	assert.equal(command.overrides.profile, "quick");
	assert.equal(command.overrides.thinking, "high");
	assert.equal(command.extra, "test these changes");
});
test("direct commands reject ambiguous actions and incomplete values", () => {
	for (const command of [
		"pr 2 3",
		"issue 5 6",
		"pr 1 --no-checkout --checkout",
		"uncommitted --checkout",
		'folder "unterminated',
		"commit",
		"unknown",
	]) {
		assert.throws(() => parseReview(command), command);
	}
});
