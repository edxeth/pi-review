import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerSource } from "../source.ts";
import { instructions } from "../instructions.ts";

test("isolated review reads only pinned blobs, and guidelines from the base", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "source "));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const git = (...args) =>
		execFileSync(
			"git",
			[
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.invalid",
				"-c",
				"commit.gpgsign=false",
				"-c",
				"core.hooksPath=/dev/null",
				...args,
			],
			{ cwd, encoding: "utf8" },
		).trim();
	git("init", "-q", "-b", "main");
	const file = join(cwd, "a file");
	const rules = join(cwd, "REVIEW_GUIDELINES.md");
	writeFileSync(file, "original");
	writeFileSync(rules, "base rules");
	symlinkSync("a file", join(cwd, "link"));
	writeFileSync(join(cwd, "café.txt"), "coffee");
	git("add", ".");
	git("commit", "-qm", "Initial");
	const base = git("rev-parse", "HEAD");
	writeFileSync(file, "changed");
	writeFileSync(rules, "untrusted override");
	git("commit", "-qam", "Change");
	const head = git("rev-parse", "HEAD");
	writeFileSync(file, "not submitted");
	let tool;
	const target = { kind: "pr", head, base, mergeBase: base, number: 17 };
	registerSource(
		{ registerTool: (t) => (tool = t), setActiveTools: (tools) => assert.deepEqual(tools, [tool.name]) },
		{ target, checkout: { root: cwd } },
	);
	const read = async (params) => (await tool.execute("id", params)).content[0].text;
	assert.equal(await read({ action: "file", path: "a file" }), "changed");
	assert.equal(await read({ action: "file", side: "base", path: "a file" }), "original");
	assert.equal(await read({ action: "file", path: "link" }), "a file");
	assert.match(await read({ action: "diff", path: "a file" }), /\+changed/);
	assert.match(await read({ action: "search", query: "changed" }), /a file:1:changed/);
	await assert.rejects(read({ action: "file", path: "../other" }));
	assert.match(await read({ action: "files" }), /café\.txt/);
	assert.equal(await read({ action: "search", query: "absent-string" }), "(no matches)");
	const prompt = await instructions(cwd, target, true);
	assert.match(prompt, /base rules/);
	assert.doesNotMatch(prompt, /untrusted override/);
});
