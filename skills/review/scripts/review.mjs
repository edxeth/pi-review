#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
// Run this file directly. Bun must not read configuration from the target before the CLI starts.
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { readResult } from "../../../src/jobs/result.mjs";
import { requestFix, fixResult } from "../../../src/jobs/fix.mjs";
import { randomUUID } from "node:crypto";
import { waitForJobs } from "../../../src/jobs/wait.mjs";
import { acknowledge, isWatchedByOthers, unwatchJobs, watchJobs } from "../../../src/jobs/wake.mjs";
import { identify, listTargets, resolveTarget } from "../../../src/targets/targets.mjs";
import { readScopedModels, readSettings, resolveSettings } from "../../../src/settings.mjs";
import { listCheckpoints, resolveFollowUp } from "../../../src/jobs/follow-up.mjs";
import {
	isUntrustedWorktree,
	cleanJob,
	endConversation,
	prepareJob,
	loadJob,
	reopenFor,
	retryJob,
	launchFor,
	readStatus,
} from "../../../src/jobs/jobs.mjs";

import { interactive, start, showConversation } from "./hosts/terminal.mjs";
import { parentSpace, open as openHerdrTab } from "./hosts/herdr.mjs";

const usage = `pi-review [options] pr|issue NUMBER_OR_URL ... | commit SHA ... | branch SOURCE ... --base BASE
pi-review [options] uncommitted | folder PATH ...
pi-review [options] list pr|issue|branch|commit
pi-review [options] history pr NUMBER_OR_URL
pi-review [options] wait JOB_FILE ... [--timeout SECONDS] [--after CURSOR] [--fix ID]
pi-review [options] wait JOB_FILE ... --notify | --release
  wait               Return when any review needs attention or the timeout expires
  --fix ID           Wait only for this fix on one job
  --notify           Subscribe the calling Pi session instead of blocking
  --release          Stop notifications for this session without closing Pi
pi-review [options] status JOB_FILE | result JOB_FILE | resume JOB_FILE | settings
pi-review [options] reopen JOB_FILE | end JOB_FILE | clean JOB_FILE
pi-review [options] fix JOB_FILE --scope TEXT [--model PROVIDER/MODEL] [--thinking LEVEL] [--accept-changes] [--accept-messages]
pi-review [options] fix JOB_FILE --result [--id ID]
  fix                Request a local fix in the open reviewer or read its separate outcome
  reopen             Open the saved conversation of a review again, without a new review
  end                Close the Pi that shows a completed review. Refuses while someone uses it
  clean              Remove the worktree of a completed review. Refuses if work could be lost
Options:
  --cwd DIR --repo HOST/OWNER/REPO --worktree-root DIR
  --model PROVIDER/MODEL --thinking LEVEL --profile NAME --instructions TEXT
                     fix: --model and --thinking are the user's choice. Default: those of the review
                     --extra is the former name of --instructions
  --follow-up        PR: check the findings of the last completed review and the changes since then
  --since SHA        One PR: review only the changes after this commit
  --full             PR: start a fresh review of the whole pull request
  --all [--drafts]   All PRs (excluding drafts unless requested) or open issues
  --dry-run          Read metadata without preparing a checkout
  --prepare          Return launch descriptions without starting Pi
  --accept-changes   fix: use the current state after inspecting intervening changes
  --accept-messages  fix: scope accounts for later conversation messages
  --launch           resume/reopen: choose a background tab, interactive terminal or handoff
  --json             Full JSON including launch arguments (use --prepare or --dry-run for new targets)
  --compact          Short JSON for agents (default when piped without --json)
  --limit N --offset N  Page through list results. Follow nextOffset.
  --project-settings Use .pi/pi-review.json in the trusted source checkout
  --second-opinion   Intentionally create a separate review
  --retry            Retry an unfinished review, in a new worktree if files changed`;

function invalid(message) {
	throw Object.assign(new Error(message), { code: "USAGE" });
}

function checkLaunch(kind, values) {
	const opensJob = ["resume", "reopen"].includes(kind);
	if (values.launch) {
		if (values.prepare || !opensJob) {
			invalid("--launch requires resume or reopen and cannot be combined with --prepare.");
		}
		return;
	}
	if (values.json && !values.prepare && !values["dry-run"] && (opensJob || !otherCommands.has(kind))) {
		invalid("Use --prepare with --json to keep Pi interactive.");
	}
}

/**
 * Keep command-specific options from being silently ignored on another operation. The command also takes `shared`
 * options, which mean something for other operations too.
 */
function usesCommandOptions(kind, values, command, flags, shared = []) {
	if (kind !== command) {
		const unexpected = flags.find((key) => Object.hasOwn(values, key));
		if (unexpected) {
			invalid("--" + unexpected + " applies to " + command + " only.");
		}
		return false;
	}
	const allowed = new Set([...flags, ...shared, "json", "compact"]);
	const unsupported = Object.keys(values).find((key) => !allowed.has(key));
	if (unsupported) {
		invalid("Unsupported option for " + command + ": --" + unsupported);
	}
	return true;
}

function checkFix(kind, values) {
	const request = ["scope", "accept-changes", "accept-messages"];
	const choice = ["model", "thinking"];
	if (!usesCommandOptions(kind, values, "fix", [...request, "result", "id"], choice)) {
		return;
	}
	const { scope = [], result, id } = values;
	if (result) {
		if ([...request, ...choice].some((key) => Object.hasOwn(values, key)) || id?.trim() === "") {
			invalid("Use fix JOB_FILE --result [--id ID] without request options.");
		}
	} else if (scope.length !== 1 || !scope[0].trim() || id !== undefined) {
		invalid("Use fix JOB_FILE --scope TEXT or fix JOB_FILE --result [--id ID].");
	}
}

function options() {
	const strings = [
		"cwd",
		"repo",
		"worktree-root",
		"model",
		"thinking",
		"profile",
		"instructions",
		"extra",
		"since",
		"base",
		"limit",
		"offset",
		"timeout",
		"after",
		"fix",
	];
	const switches = [
		"follow-up",
		"full",
		"all",
		"drafts",
		"notify",
		"release",
		"dry-run",
		"prepare",
		"launch",
		"json",
		"retry",
		"second-opinion",
		"project-settings",
		"compact",
		"help",
	];
	const {
		values,
		positionals: [kind, ...refs],
	} = parseArgs({
		allowPositionals: true,
		options: Object.fromEntries([
			["scope", { type: "string", multiple: true }],
			["id", { type: "string" }],
			["result", { type: "boolean" }],
			["accept-changes", { type: "boolean" }],
			["accept-messages", { type: "boolean" }],
			...strings.map((k) => [k, { type: "string" }]),
			...switches.map((k) => [k, { type: "boolean" }]),
		]),
	});
	if (values.help) {
		return { help: true };
	}
	checkFix(kind, values);
	if (values.compact || (!values.json && !process.stdout.isTTY)) {
		values.compact = true;
		values.json = true;
	}
	for (const key of ["offset", "limit"]) {
		const value = values[key];
		if (value === undefined) {
			continue;
		}
		if (
			kind !== "list" ||
			!/^\d+$/.test(value) ||
			!Number.isSafeInteger(Number(value)) ||
			(key === "limit" && Number(value) < 1)
		) {
			invalid("Invalid --" + key + " for " + kind + ".");
		}
	}
	if (values["project-settings"] && kind !== "settings" && otherCommands.has(kind)) {
		invalid("Project settings apply to new reviews or settings only.");
	}
	if (!kind) {
		invalid(usage);
	}
	const cwd = resolve(values.cwd ?? process.cwd());
	const settings = { model: values.model, thinking: values.thinking, profile: values.profile };
	if (![...otherCommands, "issue", "pr", "branch", "commit", "folder", "uncommitted"].includes(kind)) {
		invalid("Unknown command: " + kind);
	}
	if ((kind === "list" || Object.hasOwn(jobCommands, kind)) && refs.length !== 1) {
		invalid("Expected exactly one argument for " + kind);
	}
	if (kind === "history" && (refs.length !== 2 || refs[0] !== "pr")) {
		invalid("Use history pr NUMBER_OR_URL to list earlier reviews of one pull request.");
	}
	if (["settings", "uncommitted"].includes(kind) && refs.length) {
		invalid("Unexpected argument for " + kind);
	}
	if (values.all && (refs.length || !["pr", "issue"].includes(kind))) {
		invalid("--all requires pr or issue without individual references.");
	}
	if (kind === "branch" && !values.base) {
		invalid("Specify the comparison branch with --base.");
	}
	if (kind !== "branch" && values.base) {
		invalid("--base requires a branch source.");
	}
	if (kind === "list" && !["pr", "issue", "branch", "commit"].includes(refs[0])) {
		invalid("Expected a kind: pr, issue, branch or commit.");
	}
	checkWait(kind, refs, values);
	checkScope(kind, refs, values);
	if (values.retry && values["second-opinion"]) {
		invalid("Choose either --retry or --second-opinion.");
	}
	if (["reopen", "end", "clean"].includes(kind) && (values.retry || values["second-opinion"])) {
		invalid("--retry and --second-opinion do not apply to " + kind + ".");
	}
	if (values["dry-run"] && ["resume", "reopen", "end", "clean"].includes(kind)) {
		invalid("Use status to inspect a job.");
	}
	checkLaunch(kind, values);
	return { kind, refs, cwd, settings, values };
}

function waitTimeout(seconds) {
	if (seconds === undefined) {
		return undefined;
	}
	if (!/^\d+$/.test(seconds) || Number(seconds) > 86_400) {
		invalid("--timeout expects whole seconds from 0 to 86400.");
	}
	return Number(seconds) * 1000;
}

function checkWait(kind, refs, values) {
	const flags = ["after", "timeout", "fix", "notify", "release"];
	if (!usesCommandOptions(kind, values, "wait", flags)) {
		return;
	}
	if (!refs.length) {
		invalid("Specify at least one job file for wait.");
	}
	const { fix, notify, release } = values;
	if ((notify || release) && flags.filter((key) => Object.hasOwn(values, key)).length !== 1) {
		invalid("Use --notify or --release without other wait options.");
	}
	if (fix !== undefined && (refs.length !== 1 || !fix.trim())) {
		invalid("--fix requires one job file and a fix ID.");
	}
}

/** Refuse options that would otherwise be ignored: the review would then cover something else than requested. */
function checkScope(kind, refs, values) {
	if (values.instructions !== undefined && values.extra !== undefined) {
		invalid("Choose either --instructions or --extra. They are two names for the same option.");
	}
	if (values.instructions !== undefined && otherCommands.has(kind)) {
		invalid("--instructions applies to new reviews only.");
	}
	const modes = ["follow-up", "since", "full"].filter((name) => values[name] !== undefined);
	if (modes.length > 1) {
		invalid("Choose only one of --follow-up, --since and --full.");
	}
	if (modes.length && kind !== "pr") {
		invalid("--" + modes[0] + " applies to new pull request reviews only.");
	}
	if (values.since === undefined) {
		return;
	}
	if (!/^[0-9a-f]{7,64}$/i.test(values.since)) {
		invalid("--since needs a commit SHA of the pull request, at least 7 characters.");
	}
	if (values.all || refs.length > 1) {
		invalid("--since applies to one pull request at a time.");
	}
}

/** What a review covers, for output. The report of the previous review and all guidance stay private. */
function scopeOf({ followUp, full }) {
	if (followUp) {
		return { mode: followUp.mode, from: followUp.from, previousId: followUp.previousId };
	}
	return full ? { mode: "full" } : {};
}

/** The scope that a preparation would get. A dry run fetches nothing, so the checkpoint may stay unchecked. */
async function plannedScope(cwd, target, values) {
	const { "follow-up": followUp, since, full } = values;
	if (!followUp && since === undefined) {
		return scopeOf({ full });
	}
	if (target.unresolved.length) {
		return {
			mode: followUp ? "follow-up" : "since",
			blockers: [
				{
					code: "MISSING_HISTORY",
					message:
						"The starting commit was not checked: the current head or base commit of the pull request is not in this repository, and a dry run does not fetch it. Fetch it, or use --prepare.",
				},
			],
		};
	}
	return scopeOf({ followUp: await resolveFollowUp(cwd, target, { followUp, since }) });
}

/** Selection and profile for output, without the profile's instructions. */
function publicSelection({ profile, ...selection }) {
	return { selection, profile: profile && { id: profile.id, name: profile.name } };
}

function withoutInstructions(settings) {
	if (!settings.profiles) {
		return settings;
	}
	const profiles = Object.entries(settings.profiles).map(([id, { instructions, ...profile }]) => [id, profile]);
	return { ...settings, profiles: Object.fromEntries(profiles) };
}

function display(result, json) {
	if (json) {
		console.log(JSON.stringify({ schema: 1, ...result }));
	} else if (result.items) {
		for (const item of result.items) {
			if (item.error) {
				console.error(item.target + ": " + item.error.message + (item.jobFile ? " (" + item.jobFile + ")" : ""));
			} else if (item.launch) {
				console.log(item.phase, item.jobFile, item.checkout, JSON.stringify(item.launch));
			} else {
				console.log(JSON.stringify(item));
			}
		}
		console.log(result.items.length + " item(s)");
		if (result.omittedDrafts) {
			console.log(result.omittedDrafts + " draft(s) omitted. Use --drafts to include them.");
		}
		if (result.truncated) {
			console.log("Continue with --offset " + result.nextOffset + ".");
		}
	} else {
		console.log(JSON.stringify(result, null, 2));
	}
}

async function configuration(cwd, project) {
	if (!project) {
		return readSettings();
	}
	if (await isUntrustedWorktree(cwd)) {
		invalid("Run --project-settings from your own checkout. A review worktree cannot choose the reviewing model.");
	}
	return readSettings((await identify(cwd)).root);
}

async function reviewResult(job) {
	try {
		return { result: await readResult(job) };
	} catch (error) {
		if (error.code === "invalid-transition") {
			invalid("Review is " + error.phase + ". No verified result.");
		}
		throw error;
	}
}

/** Only a coordinated launch selects a host. Plain CLI commands stay in this terminal. */
async function openJob(job, launch, values, reopen) {
	const result = { id: job.id, checkout: job.checkout.root, launch };
	if (values.prepare) {
		return result;
	}
	if (values.launch) {
		const space = await parentSpace();
		if (space) {
			return openHerdrTab(space, job.id, launch);
		}
		if (values.json || !interactive()) {
			return { ...result, terminalStarted: "no" };
		}
	}
	if (reopen) {
		await showConversation(launch);
	} else {
		await start(job, launch);
	}
	return result;
}

/** Start a prepared review, or with --retry an unfinished one. */
async function resume(job, values) {
	let { phase } = await readStatus(job);
	if (values.retry && phase !== "prepared") {
		await retryJob(job);
		({ phase } = await readStatus(job));
	}
	if (["launched", "accepted", "active", "waiting"].includes(phase)) {
		invalid("A review is already active. Return to its terminal.");
	}
	if (phase === "completed") {
		invalid(
			"This review is completed. Use result to read its report, reopen to continue its conversation, or --second-opinion for a separate review.",
		);
	}
	if (phase !== "prepared") {
		invalid("This review is " + phase + ". Use --retry for unfinished work or --second-opinion for a separate review.");
	}
	return openJob(job, await launchFor(job), values, false);
}

/** Commands that take one job file, and what each one prints. */
const jobCommands = {
	status: async (job) => ({ id: job.id, head: job.target.head, status: await readStatus(job) }),
	result: reviewResult,
	fix: async (job, values) => {
		const fix = values.result
			? await fixResult(job, values.id)
			: await requestFix(job, values.scope[0], {
					acceptChanges: values["accept-changes"],
					acceptMessages: values["accept-messages"],
					model: values.model,
					thinking: values.thinking,
				});
		return { id: job.id, fix };
	},
	resume,
	reopen: async (job, values) => openJob(job, await reopenFor(job), values, true),
	end: async (job) => {
		if (await isWatchedByOthers(job, caller)) {
			invalid("Another coordinator is watching this review. Ask it to run wait JOB_FILE --release before closing.");
		}
		const wasOpen = await endConversation(job);
		await unwatchJobs([job], caller);
		return { id: job.id, wasOpen };
	},
	clean: async (job) => {
		await cleanJob(job);
		return { id: job.id, removed: job.checkout.root, keptBranch: job.checkout.branch };
	},
};
/** Commands that do not prepare a review, so review options do not apply to them. */
const otherCommands = new Set(["settings", "list", "history", "wait", ...Object.keys(jobCommands)]);

const caller = { sessionId: process.env.PI_SESSION_ID };

async function wait(refs, values) {
	const timeoutMs = waitTimeout(values.timeout);
	const jobs = await Promise.all(refs.map((file) => loadJob(resolve(file))));
	if (values.notify) {
		const subscription = await watchJobs(jobs, caller);
		// Subscribing doesn't prove the launch worked. Pi can be waiting for trust before it records any activity.
		const { pending } = await waitForJobs(jobs, { timeoutMs: 0 });
		const unaccepted = pending
			.filter(({ phase }) => phase === "prepared" || phase === "launched")
			.map(({ id, phase }) => ({ id, phase }));
		return display({ ...subscription, unaccepted }, values.json);
	}
	if (values.release) {
		await unwatchJobs(jobs, caller);
		return display({ notifies: false }, values.json);
	}
	const result = await waitForJobs(jobs, {
		after: values.after,
		timeoutMs,
		readFix: fixResult,
		fixId: values.fix,
	});
	display(result, values.json);
	await acknowledge(result.events, caller);
}

async function main() {
	const { help, kind, refs, cwd, settings, values } = options();
	if (help) {
		return console.log(usage);
	}
	if (kind === "wait") {
		return wait(refs, values);
	}
	if (kind === "settings") {
		const config = await configuration(cwd, values["project-settings"]);
		const settings = values.compact ? withoutInstructions(config) : config;
		return display({ settings, scopedModels: readScopedModels() }, values.json);
	}
	if (kind === "history") {
		const items = await listCheckpoints(cwd, { kind: "pr", ref: refs[1], repo: values.repo });
		return display({ items }, values.json);
	}
	if (kind === "list") {
		const offset = Number(values.offset ?? 0);
		const limit = values.limit === undefined ? (refs[0] === "commit" ? 200 : undefined) : Number(values.limit);
		const end = limit === undefined ? undefined : offset + limit;
		if (end !== undefined && !Number.isSafeInteger(end + 1)) {
			invalid("The requested page is too large.");
		}
		const all = await listTargets(cwd, refs[0], { repo: values.repo, limit: end === undefined ? undefined : end + 1 });
		const visible = refs[0] === "pr" && !values.drafts ? all.filter((item) => !item.draft) : all;
		const page = visible.slice(offset, end);
		const more = end !== undefined && end < visible.length;
		const items = values.compact
			? page.map(({ ref, title, labels, draft, base, source, updatedAt }) => ({
					ref,
					title,
					labels: labels?.length ? labels : undefined,
					updatedAt,
					draft: draft || undefined,
					base,
					source,
				}))
			: page;
		return display(
			{
				items,
				repository: values.repo ?? all[0]?.repo ?? cwd,
				omittedDrafts: all.length - visible.length,
				truncated: more,
				nextOffset: more ? end : undefined,
			},
			values.json,
		);
	}
	if (Object.hasOwn(jobCommands, kind)) {
		const job = await loadJob(resolve(refs[0]));
		const response = await jobCommands[kind](job, values);
		display(response, values.json);
		if (caller.sessionId && kind === "result") {
			await acknowledge((await waitForJobs([job], { timeoutMs: 0 })).events, caller);
		}
		if (caller.sessionId && kind === "fix" && values.result && response.fix) {
			const seen = await waitForJobs([job], {
				timeoutMs: 0,
				readFix: async () => response.fix,
				fixId: response.fix.id,
			});
			await acknowledge(seen.events, caller);
		}
		return;
	}
	const targets = values.all
		? (await listTargets(cwd, kind, { repo: values.repo, drafts: !!values.drafts })).map((row) => row.ref)
		: refs;
	const requests =
		kind === "uncommitted"
			? [{ kind }]
			: kind === "folder" && refs.length
				? [{ kind, paths: refs }]
				: targets.map((ref) => ({ kind, ref: String(ref), base: values.base, repo: values.repo }));
	if (!requests.length && !values.all) {
		invalid("Missing review target for " + kind);
	}
	if (!values.prepare && !values["dry-run"] && !interactive()) {
		invalid("Use --prepare outside an interactive terminal.");
	}
	const config = await configuration(cwd, values["project-settings"]);
	const items = [];
	for (const request of requests) {
		let prepared;
		try {
			const selection = resolveSettings(config, kind, settings);
			if (values["dry-run"]) {
				const target = await resolveTarget(cwd, request, { jobId: randomUUID(), dryRun: true });
				items.push({
					target: request,
					phase: "planned",
					head: target.head,
					base: target.base,
					mergeBase: target.mergeBase,
					notices: target.notices,
					unresolved: target.unresolved,
					...(await plannedScope(cwd, target, values)),
					...publicSelection(selection),
				});
				continue;
			}
			const { job, launch, reused } = await prepareJob(cwd, request, {
				selection,
				instructions: values.instructions,
				extra: values.extra,
				followUp: values["follow-up"],
				since: values.since,
				full: values.full,
				worktreeRoot: values["worktree-root"],
				retry: values.retry,
				secondOpinion: values["second-opinion"],
			});
			prepared = { id: job.id, jobFile: job.file, checkout: job.checkout.root };
			const state = await readStatus(job);
			if (["failed", "cancelled", "interrupted"].includes(state.phase)) {
				throw Object.assign(new Error(state.detail.message ?? "Job is " + state.phase + ". Use --retry."), {
					code: state.detail.code ?? "JOB_UNFINISHED",
				});
			}
			if (!values.prepare && state.phase === "prepared") {
				await start(job, launch);
			}
			items.push({
				target: request,
				decision: reused ? "existing" : "new",
				id: job.id,
				phase: (await readStatus(job)).phase,
				jobFile: job.file,
				checkout: job.checkout.root,
				head: job.target.head,
				base: job.target.base,
				mergeBase: job.target.mergeBase,
				notices: job.target.notices,
				...scopeOf(job),
				...publicSelection(selection),
				launch,
			});
		} catch (error) {
			items.push({
				...prepared,
				target: request.ref ?? kind,
				phase: "failed",
				error: { code: error.code ?? "REVIEW_FAILED", message: error.message },
			});
			process.exitCode = 1;
		}
	}
	if (values.compact) {
		for (const item of items) {
			delete item.launch;
			if (item.notices?.length === 0) {
				delete item.notices;
			}
			if (item.unresolved?.length === 0) {
				delete item.unresolved;
			}
			if (item.selection) {
				const { model, thinking, excludedExtensions } = item.selection;
				delete item.selection;
				if (model || thinking || excludedExtensions) {
					item.selection = { model, thinking, excludedExtensions };
				}
			}
		}
	}
	display({ items }, values.json);
}

main().catch((error) => {
	const diagnostic = { code: error.code ?? "REVIEW_FAILED", message: error.message, fixId: error.fixId };
	if (!process.stdout.isTTY || process.argv.includes("--compact") || process.argv.includes("--json")) {
		console.log(JSON.stringify({ schema: 1, error: diagnostic }));
	} else {
		console.error(error.message);
	}
	process.exitCode = error.code === "USAGE" || error.code?.startsWith("ERR_PARSE_ARGS_") ? 2 : 1;
});
