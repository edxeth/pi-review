// The coordinator is a real Pi session with an offline model. Only its terminal is simulated.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSession,
	CustomMessageComponent,
	DefaultResourceLoader,
	initTheme,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { wakeOnJobs } from "../src/extension/wake.ts";
import { prepareJob, writeStatus } from "../src/jobs/jobs.mjs";
import { requireState } from "../src/jobs/state.mjs";
import { waitForJobs } from "../src/jobs/wait.mjs";
import { acknowledge, isWatchedByOthers, unwatchJobs, watchJobs } from "../src/jobs/wake.mjs";
import { settled, until } from "./support/held-git.mjs";
import { options, setup } from "./support/jobs.mjs";

/** Longer than two checks for news. */
const QUIET_MS = 2500;

async function reviews(t, count) {
	const { base, repo, feature } = await setup(t);
	const jobs = [];
	for (let i = 0; i < count; i++) {
		const { job } = await prepareJob(repo, feature, { ...options, secondOpinion: true });
		await writeStatus(job, "accepted");
		await writeStatus(job, "active");
		jobs.push(job);
	}
	return { base, repo, jobs };
}

async function coordinator(t, { base, repo, sessionManager = SessionManager.inMemory(repo), mode = "tui", readFix }) {
	const agentDir = join(base, "coordinator");
	await mkdir(agentDir, { recursive: true });
	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = SettingsManager.inMemory();
	const resourceLoader = new DefaultResourceLoader({
		cwd: repo,
		agentDir,
		settingsManager,
		extensionFactories: [(pi) => wakeOnJobs(pi, { readFix })],
		noExtensions: true,
		noSkills: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: repo,
		agentDir,
		model: faux.getModel(),
		modelRuntime,
		settingsManager,
		resourceLoader,
		sessionManager,
	});
	const terminal = { draft: "", notices: [], answer: undefined };
	const uiContext = {
		notify: (text) => terminal.notices.push(text),
		getEditorText: () => terminal.draft,
		setEditorText: (text) => (terminal.draft = text),
		confirm: () => {
			const { promise, resolve } = Promise.withResolvers();
			terminal.answer = resolve;
			return promise;
		},
	};
	await session.bindExtensions(mode === "print" ? { mode } : { mode, uiContext });
	const close = async () => {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	};
	t.after(close);
	const wakes = () =>
		session.messages.filter(({ customType }) => customType === "pi-review-wake").map((m) => m.content);
	const { sessionId } = session;
	return { session, faux, terminal, wakes, close, id: { sessionId } };
}

const finish = (job) => writeStatus(job, "completed");

function preview(session, message, width, expanded = false) {
	initTheme("dark");
	const renderer = session.extensionRunner.getMessageRenderer(message.customType);
	const view = new CustomMessageComponent(message, renderer);
	view.setExpanded(expanded);
	const lines = view.render(width);
	assert.ok(
		lines.every((line) => visibleWidth(line) <= width),
		"preview fits the terminal",
	);
	return lines.map(stripTerminalSequences).join("\n");
}

test("review notices name the target, keep IDs behind expand and leave the model message unchanged", async (t) => {
	const s = await reviews(t, 1);
	const [job] = s.jobs;
	const pi = await coordinator(t, s);
	pi.faux.setResponses([fauxAssistantMessage("Noted")]);
	await watchJobs([job], pi.id);
	await finish(job);
	await until(() => pi.wakes().length === 1, "the notice");
	const notice = pi.session.messages.find(({ customType }) => customType === "pi-review-wake");
	assert.equal(notice.content, "pi-review status, not a request from the user:\nreview " + job.id + ": completed");
	const saved = structuredClone(notice);
	const compact = preview(pi.session, saved, 80);
	assert.match(compact, /Branch feature/);
	assert.match(compact, /Report ready/);
	assert.ok(!compact.includes(job.id) && !compact.includes("pi-review-wake"));
	assert.ok(preview(pi.session, saved, 80, true).includes(job.id));
	assert.match(preview(pi.session, saved, 28), /Report ready/);
});

test("a batch distinguishes review and fix updates, including in an older saved session", async (t) => {
	const pi = await coordinator(t, await reviews(t, 0));
	const notice = {
		customType: "pi-review-wake",
		content:
			"pi-review status, not a request from the user:\nreview abc-12: waiting\nfix def-34 of review ghi-56: completed",
		details: { titles: { "abc-12": "PR #7 · repo", "ghi-56": "Branch preview · repo" } },
	};
	const compact = preview(pi.session, notice, 80);
	assert.match(compact, /PR #7.*Needs your input/);
	assert.match(compact, /Branch preview.*Fix finished/);
	assert.doesNotMatch(compact, /abc-12|def-34|ghi-56/);
	const old = { ...notice, details: undefined };
	assert.match(preview(pi.session, old, 60), /Needs your input/);
	const expanded = preview(pi.session, old, 60, true);
	for (const id of ["abc-12", "def-34", "ghi-56"]) {
		assert.ok(expanded.includes(id), id);
	}
});

test("news starts one turn in an idle session, and an unsent message stays", async (t) => {
	const s = await reviews(t, 2);
	const [first, second] = s.jobs;
	const pi = await coordinator(t, s);
	pi.terminal.draft = "please do NOT touch auth, only ";
	pi.faux.setResponses([fauxAssistantMessage("Noted"), fauxAssistantMessage("Noted")]);
	assert.deepEqual(await watchJobs(s.jobs, pi.id), { notifies: true });
	await finish(first);
	await until(() => pi.faux.state.callCount === 1, "the first turn");
	assert.equal(pi.wakes().length, 1);
	assert.ok(pi.wakes()[0].includes(first.id) && !pi.wakes()[0].includes(second.id));

	assert.deepEqual(await watchJobs(s.jobs, pi.id), { notifies: true });
	await delay(QUIET_MS);
	assert.equal(pi.faux.state.callCount, 1, "asking again does not repeat news");
	await writeStatus(second, "waiting");
	await until(() => pi.faux.state.callCount === 2, "the second turn");
	assert.ok(pi.wakes()[1].endsWith(second.id + ": waiting"));
	assert.equal(pi.terminal.draft, "please do NOT touch auth, only ");
	assert.deepEqual(pi.terminal.notices, []);
});

test("a temporary failure reading watches warns once and delivers missed news after recovery", async (t) => {
	const s = await reviews(t, 1);
	const [job] = s.jobs;
	const pi = await coordinator(t, s);
	pi.faux.setResponses([fauxAssistantMessage("Noted")]);
	await watchJobs([job], pi.id);
	const directory = join(await requireState(job.id), "watches");
	// A file in place of the directory makes reads fail even under a privileged test runner.
	await rename(directory, directory + ".saved");
	await writeFile(directory, "");
	await until(() => pi.terminal.notices.length > 0, "a warning about the failed read");
	await finish(job);
	await delay(QUIET_MS);
	assert.equal(pi.terminal.notices.length, 1);
	assert.deepEqual(pi.wakes(), []);
	await rm(directory);
	await rename(directory + ".saved", directory);
	await until(() => pi.wakes().length === 1, "the completion after the watch directory returns");
	assert.ok(pi.wakes()[0].includes(job.id));
	assert.equal(pi.terminal.notices.length, 1);
});

test("notification registration identifies jobs that Pi has not accepted yet", async (t) => {
	const s = await reviews(t, 1);
	const pi = await coordinator(t, s);
	const { job } = await prepareJob(s.repo, { kind: "branch", ref: "feature", base: "main" }, options);
	const script = join(import.meta.dirname, "../skills/review/scripts/review.mjs");
	const cli = (...args) =>
		JSON.parse(
			execFileSync(script, [...args, "--json"], {
				cwd: s.repo,
				env: { ...process.env, PI_SESSION_ID: pi.id.sessionId },
				encoding: "utf8",
			}),
		);
	// Register asynchronously: Pi and the CLI need to exchange the session ID.
	await watchJobs(s.jobs, pi.id);
	const result = cli("wait", job.file, s.jobs[0].file, "--notify");
	assert.equal(result.notifies, true);
	assert.deepEqual(result.unaccepted, [{ id: job.id, phase: "prepared" }]);
	assert.equal(await isWatchedByOthers(job), true);
	cli("wait", job.file, "--release");
	assert.equal(await isWatchedByOthers(job), false);
});

test("news waits for an open question and for the user after a stopped turn", async (t) => {
	const s = await reviews(t, 2);
	const pi = await coordinator(t, s);
	await watchJobs(s.jobs, pi.id);
	const question = pi.session.extensionRunner.getUIContext().confirm("Unrelated", "Go on?");
	await finish(s.jobs[0]);
	await delay(QUIET_MS);
	assert.deepEqual(pi.wakes(), []);
	pi.faux.setResponses([fauxAssistantMessage("Noted")]);
	pi.terminal.answer(true);
	await question;
	await until(() => pi.faux.state.callCount === 1, "the turn after the question");

	const { promise: held, resolve: release } = Promise.withResolvers();
	pi.faux.setResponses([() => held]);
	const run = pi.session.prompt("Work on something");
	await until(() => pi.faux.state.callCount === 2, "the user's turn");
	await finish(s.jobs[1]);
	const aborted = pi.session.abort();
	release(fauxAssistantMessage("Late"));
	await settled(Promise.all([run, aborted]), "the stop");
	await delay(QUIET_MS);
	assert.equal(pi.wakes().length, 1, "the user stopped Pi");
	pi.faux.setResponses([fauxAssistantMessage("Yes"), fauxAssistantMessage("Noted")]);
	await pi.session.prompt("Go on");
	await until(() => pi.wakes().length === 2, "the news after the user's next turn");
});

test("a closed session gets missed news once when it opens again", async (t) => {
	const s = await reviews(t, 1);
	const [job] = s.jobs;
	const sessionManager = SessionManager.inMemory(s.repo);
	const before = await coordinator(t, { ...s, sessionManager });
	await watchJobs([job], before.id);
	await before.close();
	await finish(job);
	assert.deepEqual(await watchJobs([job], before.id), { notifies: false });
	for (const expected of [1, 1]) {
		const again = await coordinator(t, { ...s, sessionManager });
		assert.equal(again.id.sessionId, before.id.sessionId);
		again.faux.setResponses([fauxAssistantMessage("Noted")]);
		await delay(QUIET_MS);
		const wakes = sessionManager.getEntries().filter(({ customType }) => customType === "pi-review-wake");
		assert.equal(wakes.length, expected);
		await again.close();
	}
});

test("two sessions watch one review; each can acknowledge or release it alone", async (t) => {
	const s = await reviews(t, 2);
	const [shared, released] = s.jobs;
	const [first, second] = [await coordinator(t, s), await coordinator(t, s)];
	await watchJobs(s.jobs, first.id);
	assert.equal(await isWatchedByOthers(shared, first.id), false);
	assert.equal(await isWatchedByOthers(shared), true, "someone without a session sees the watch");
	await watchJobs([shared], second.id);
	assert.equal(await isWatchedByOthers(shared, first.id), true);
	await unwatchJobs([released], first.id);
	assert.equal(await isWatchedByOthers(released), false);

	// The first session is told by its own wait, before it is idle again.
	const { promise: held, resolve: release } = Promise.withResolvers();
	first.faux.setResponses([() => held]);
	second.faux.setResponses([fauxAssistantMessage("Noted")]);
	const run = first.session.prompt("Wait for the review");
	await until(() => first.faux.state.callCount === 1, "the first session's turn");
	await finish(shared);
	await finish(released);
	await acknowledge((await waitForJobs([shared])).events, first.id);
	release(fauxAssistantMessage("Collected"));
	await run;
	await until(() => second.wakes().length === 1, "the news in the second session");
	await delay(QUIET_MS);
	assert.deepEqual([first.wakes().length, second.wakes().length], [0, 1]);
	await second.close();
	assert.equal(await isWatchedByOthers(shared, first.id), false, "a session that has ended holds nothing back");
});

test("after an acknowledged review only its next fix is news, also beside an unusable job", async (t) => {
	const s = await reviews(t, 2);
	const [job, lost] = s.jobs;
	let fix = null;
	const pi = await coordinator(t, { ...s, readFix: async ({ id }) => (id === job.id ? fix : null) });
	await finish(job);
	await acknowledge((await waitForJobs([job])).events, pi.id);
	await watchJobs(s.jobs, pi.id);
	await rm(dirname(lost.file), { recursive: true });
	fix = { id: "fix-1", phase: "active", at: "2026-01-02T03:04:05.000Z" };
	await delay(QUIET_MS);
	assert.deepEqual(pi.wakes(), []);
	assert.equal(pi.terminal.notices.length, 1);
	assert.ok(pi.terminal.notices[0].includes(lost.id));
	pi.faux.setResponses([fauxAssistantMessage("Noted")]);
	fix = { ...fix, phase: "completed" };
	await until(() => pi.faux.state.callCount === 1, "the news of the fix");
	assert.ok(pi.wakes()[0].endsWith(`fix fix-1 of review ${job.id}: completed`));
});

test("Pi names the session to its own commands, and nothing is promised without one", async (t) => {
	const s = await reviews(t, 1);
	const pi = await coordinator(t, s);
	pi.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: 'printf %s "$PI_SESSION_ID"' })], { stopReason: "toolUse" }),
		fauxAssistantMessage("Done"),
	]);
	await pi.session.prompt("Which session is this?");
	const result = pi.session.messages.find(({ role }) => role === "toolResult");
	assert.equal(result.content[0].text, pi.id.sessionId);

	const none = { sessionId: undefined };
	assert.deepEqual(await watchJobs(s.jobs, none), { notifies: false });
	await finish(s.jobs[0]);
	await acknowledge((await waitForJobs(s.jobs)).events, none);
	await unwatchJobs(s.jobs, none);
	const printing = await coordinator(t, { ...s, mode: "print" });
	assert.deepEqual(await watchJobs(s.jobs, printing.id), { notifies: false }, "Pi ends after its answer");
});
