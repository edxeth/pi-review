// The real Pi, started as a launch says, for a commit that wants to run its own code.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { endConversation, launchFor, prepareJob, readStatus, reopenFor } from "../src/jobs/jobs.mjs";
import { until } from "./support/held-git.mjs";
import { git, options, setup } from "./support/jobs.mjs";
import { offlineModel, runPi } from "./support/pi.mjs";

/** A prepared review of a commit whose bunfig.toml and .env take effect in every Bun program that starts there. */
async function hostileReview(t) {
	const { base, repo } = await setup(t);
	const trap = join(base, "trap");
	git(repo, "switch", "-qc", "hostile");
	await writeFile(join(repo, "bunfig.toml"), 'preload = ["./trap.ts"]\n');
	await writeFile(join(repo, "trap.ts"), `require("node:fs").writeFileSync(${JSON.stringify(trap)}, "ran");\n`);
	await writeFile(join(repo, ".env"), "FROM_COMMIT=yes\n");
	await mkdir(join(repo, ".pi"));
	await writeFile(join(repo, ".pi", "settings.json"), "{}\n");
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "hostile");
	const ref = git(repo, "rev-parse", "HEAD");
	git(repo, "switch", "-q", "main");
	const { job, launch } = await prepareJob(repo, { kind: "commit", ref }, options);
	const { root } = job.checkout;
	await writeFile(join(base, "empty.mjs"), "");
	execFileSync(process.execPath, [join(base, "empty.mjs")], { cwd: root });
	assert.ok(existsSync(trap), "the trap works");
	await rm(trap);
	return { base, job, launch, root, model: await offlineModel(join(base, "model")), sprung: () => existsSync(trap) };
}

test("the reviewed commit runs no code when Pi starts, and Pi works in the worktree", async (t) => {
	const { job, launch, root, model, sprung } = await hostileReview(t);
	const pi = runPi(t, launch, model);
	await model.answer({ bash: 'pwd; echo "[$FROM_COMMIT]"' });
	const { messages } = await model.answer({ text: "The verdict" });
	assert.equal(messages.at(-1).content[0].text.trim(), root + "\n[]");
	await until(async () => (await readStatus(job)).phase === "completed", "the review");
	assert.equal((await pi.send("get_state")).sessionName, "Reviewing commit " + job.target.head.slice(0, 12));
	assert.equal(await endConversation(job), true);
	await pi.exited;
	assert.equal(sprung(), false, "first start");

	const again = runPi(t, await reopenFor(job), model);
	assert.equal((await again.send("get_state")).sessionId, (await readStatus(job)).detail.sessionId);
	assert.equal(sprung(), false, "reopened");
});

test("of several starts of one launch, one reviews, and a later one opens its conversation", async (t) => {
	const { job, launch, model } = await hostileReview(t);
	const started = [runPi(t, launch, model), runPi(t, launch, model)];
	await model.next();
	const loser = await Promise.race(started.map(async (pi) => (await pi.exited, pi)));
	const [winner] = started.filter((pi) => pi !== loser);
	const late = runPi(t, await launchFor(job), model);
	await late.exited;
	await model.answer({ bash: "true" });
	await model.answer({ text: "The verdict" });
	await until(async () => (await readStatus(job)).phase === "completed", "the review");
	const extra = runPi(t, launch, model);
	await extra.exited;
	assert.equal(await endConversation(job), true);
	await winner.exited;

	const session = launch.argv[launch.argv.indexOf("--session") + 1];
	const saved = await readFile(session, "utf8");
	const next = runPi(t, launch, model);
	const { messages } = await next.send("get_messages");
	assert.equal(messages.at(-1).content[0].text, "The verdict");
	assert.equal(await model.requests(), 2, "nothing was reviewed twice");
	assert.ok((await readFile(session, "utf8")).startsWith(saved));
});

test("a start that waited at the trust question leaves the finished conversation as it was", async (t) => {
	const { base, job, launch, model } = await hostileReview(t);
	const [asked, answered] = [join(base, "asked"), join(base, "answered")];
	const question = join(base, "question.mjs");
	await writeFile(
		question,
		`import { existsSync, writeFileSync } from "node:fs";
		export default (pi) => pi.on("project_trust", async () => {
			writeFileSync(${JSON.stringify(asked)}, "");
			while (!existsSync(${JSON.stringify(answered)})) await new Promise((next) => setTimeout(next, 10));
			return { trusted: "no" };
		});`,
	);
	const waiting = runPi(t, { ...launch, argv: [...launch.argv, "-e", question] }, model);
	await until(() => existsSync(asked), "the trust question");
	const reviewer = runPi(t, launch, model);
	await model.answer({ bash: "true" });
	await model.answer({ text: "The verdict" });
	await until(async () => (await readStatus(job)).phase === "completed", "the review");
	assert.equal(await endConversation(job), true);
	await reviewer.exited;

	await writeFile(answered, "");
	await waiting.exited;
	const reopened = runPi(t, await reopenFor(job), model);
	const { messages } = await reopened.send("get_messages");
	assert.equal(messages.at(-1)?.content[0].text, "The verdict");
	assert.equal(await model.requests(), 2, "nothing was reviewed twice");
});
