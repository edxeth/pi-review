import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { installedExtensions, loadableExtensions } from "../src/extension/installed.ts";
import { extensionArguments } from "../src/jobs/extensions.mjs";
import { launchFor, loadJob, prepareJob } from "../src/jobs/jobs.mjs";
import { git, linkedWorktrees, options, selection, setup } from "./support/jobs.mjs";

const checkout = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const pi = join(checkout, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const CODE = "export default () => {}";
const without = (...excludedExtensions) => ({ selection: { ...selection, excludedExtensions } });

function write(root, files) {
	for (const [name, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), typeof content === "string" ? content : JSON.stringify(content));
	}
}

/** An agent directory with every kind of extension, a project with one of its own, and `pi` on PATH. */
async function install(t) {
	const found = await setup(t);
	const { base, agentDir, repo } = found;
	write(base, { "elsewhere/src/index.ts": CODE, "elsewhere/package.json": { pi: { extensions: ["./src/index.ts"] } } });
	write(agentDir, {
		"extensions/single.ts": CODE,
		"extensions/folder/index.ts": CODE,
		"extensions/off.ts": CODE,
		"extensions/twin.ts": CODE,
		"npm/node_modules/@scope/tool/package.json": {
			name: "@scope/tool",
			version: "1.0.0",
			pi: { extensions: ["./a.ts", "./b.ts"] },
		},
		"npm/node_modules/@scope/tool/a.ts": CODE,
		"npm/node_modules/@scope/tool/b.ts": CODE,
		"git/example.com/me/clone/package.json": { name: "twin", pi: { extensions: ["./index.ts"] } },
		"git/example.com/me/clone/index.ts": CODE,
		"settings.json": {
			extensions: ["-extensions/off.ts", "-builtin:codemode"],
			packages: ["npm:@scope/tool", "git:example.com/me/clone", "npm:never-installed"],
		},
	});
	symlinkSync(join(base, "elsewhere"), join(agentDir, "extensions", "link"));
	symlinkSync(checkout, join(agentDir, "extensions", "reviewer"));
	write(repo, { ".pi/extensions/project.ts": CODE });
	const bin = join(base, "bin");
	write(bin, { pi: '#!/bin/sh\nexec "' + process.execPath + '" "' + pi + '" "$@"\n' });
	chmodSync(join(bin, "pi"), 0o755);
	const { PATH, PI_OFFLINE } = process.env;
	process.env.PATH = bin + delimiter + PATH;
	process.env.PI_OFFLINE = "1";
	t.after(() => {
		process.env.PATH = PATH;
		if (PI_OFFLINE === undefined) {
			delete process.env.PI_OFFLINE;
		} else {
			process.env.PI_OFFLINE = PI_OFFLINE;
		}
	});
	return found;
}

const loaded = (argv) => argv.flatMap((arg, index) => (arg === "--extension" ? [argv[index + 1]] : []));

test("extensions have the names of their entry, package or built-in, and only the user's own are listed", async (t) => {
	await install(t);
	const names = (await installedExtensions()).map(({ name, enabled }) => (enabled ? name : name + " off"));
	assert.deepEqual(names.sort(), [
		"@scope/tool",
		"@scope/tool",
		"builtin:codemode off",
		"builtin:llama.cpp",
		"builtin:mcp",
		"builtin:tool-search",
		"folder",
		"link",
		"off off",
		"reviewer",
		"single",
		"twin",
		"twin",
	]);
});

test("with --no-extensions, what the user named counts under any of its names, but nothing of a project does", async (t) => {
	const { base, repo } = await install(t);
	// The user's agent directory has a file with this name too.
	write(repo, { "extensions/single.ts": CODE });
	const [here, { length }] = [process.cwd(), process.argv];
	t.after(() => {
		process.chdir(here);
		process.argv.splice(length);
	});
	process.chdir(repo);
	const namedBy = async (...names) => {
		process.argv.splice(length);
		process.argv.push("--no-extensions", ...names.flatMap((name) => ["--extension", name]));
		return (await loadableExtensions()).map(({ name }) => name).sort();
	};
	assert.deepEqual(await namedBy(join(base, "elsewhere")), ["link"]);
	assert.deepEqual(await namedBy(join(base, "elsewhere/src/index.ts")), ["link"]);
	assert.deepEqual(await namedBy("npm:@scope/tool@1.0.0"), ["@scope/tool", "@scope/tool"]);
	assert.deepEqual(await namedBy("git:https://example.com/me/clone", "builtin:mcp"), ["builtin:mcp", "twin"]);
	assert.deepEqual(await namedBy(".pi/extensions/project.ts", "extensions/single.ts", "npm:never-installed"), []);
});

test("a review leaves out the excluded extensions and every one of the project, through the pi on PATH", async (t) => {
	const { repo, agentDir, feature, base } = await install(t);
	// Bun runs what the bunfig.toml of its folder names. On a shared machine, anyone can write one in this folder.
	const ran = join(base, "planted-ran");
	const planted = "require('node:fs').writeFileSync(" + JSON.stringify(ran) + ", '')";
	write(base, { "shared/bunfig.toml": 'preload = ["./planted.ts"]', "shared/planted.ts": planted });
	const { TMPDIR } = process.env;
	process.env.TMPDIR = join(base, "shared");
	t.after(() => {
		if (TMPDIR === undefined) {
			delete process.env.TMPDIR;
		} else {
			process.env.TMPDIR = TMPDIR;
		}
	});
	const { launch } = await prepareJob(repo, feature, without("@scope/tool", "builtin:mcp", "not-here", "twin"));
	assert.equal(existsSync(ran), false);
	assert.equal(launch.argv.filter((arg) => arg === "--no-extensions").length, 1);
	const paths = loaded(launch.argv);
	// Pi reads its extensions folder in the order of the file system, and loads built-ins last.
	assert.deepEqual(
		[...paths.slice(0, 4).sort(), ...paths.slice(4)],
		[
			join(agentDir, "extensions/folder/index.ts"),
			join(agentDir, "extensions/link/src/index.ts"),
			join(agentDir, "extensions/reviewer/review.ts"),
			join(agentDir, "extensions/single.ts"),
			"builtin:llama.cpp",
			"builtin:tool-search",
		],
	);
});

test("pi-review is refused as an exclusion under another name, and loaded when Pi does not have it", async (t) => {
	const { repo, feature } = await install(t);
	await assert.rejects(prepareJob(repo, feature, without("reviewer")), /reviewer, which is pi-review itself/);
	assert.deepEqual(linkedWorktrees(repo), []);
	assert.deepEqual(loaded(await extensionArguments(["a"], async () => [])), [join(checkout, "review.ts")]);
});

test("a job keeps its exclusions, and other ones make another review", async (t) => {
	const { repo, feature } = await install(t);
	const listExtensions = installedExtensions;
	const plain = await prepareJob(repo, feature, options);
	const first = await prepareJob(repo, feature, { ...without("single"), listExtensions });
	const other = await prepareJob(repo, feature, { ...without("folder"), listExtensions });
	const again = await prepareJob(repo, feature, { ...without("single"), listExtensions });
	assert.equal(new Set([plain.job.id, first.job.id, other.job.id]).size, 3);
	assert.deepEqual([again.job.id, again.reused], [first.job.id, true]);
	assert.deepEqual(await launchFor(await loadJob(first.job.file), listExtensions), first.launch);
	assert.ok(!plain.launch.argv.includes("--no-extensions"));
});

test("a branch can be reviewed in the user's checkout, apart from the same review in a worktree", async (t) => {
	const { repo } = await setup(t);
	const request = { kind: "branch", ref: "feature", base: "main" };
	await assert.rejects(prepareJob(repo, request, { ...options, inPlace: true }), { code: "checkout-moved" });
	git(repo, "switch", "-q", "feature");
	const here = await prepareJob(repo, { ...request, ref: "HEAD" }, { ...options, inPlace: true });
	assert.equal(here.job.checkout.root, repo);
	const apart = await prepareJob(repo, { ...request, ref: "HEAD" }, options);
	assert.notEqual(apart.job.checkout.root, repo);
});
