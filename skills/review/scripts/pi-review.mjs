#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
// Run this file directly. Bun must not read configuration from the target before the CLI starts.
import { parseArgs } from "node:util";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve, dirname, join } from "node:path";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { identify, listTargets, resolveTarget } from "../../../src/targets/targets.mjs";
import { readSettings, resolveSettings } from "../../../src/settings.mjs";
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
	writeStatus,
	verifyJob,
} from "../../../src/jobs/jobs.mjs";

const usage = `pi-review [options] pr|issue NUMBER_OR_URL ... | commit SHA ... | branch SOURCE ... --base BASE
pi-review [options] uncommitted | folder PATH ...
pi-review [options] list pr|issue|branch|commit
pi-review [options] history pr NUMBER_OR_URL
pi-review [options] status JOB_FILE | result JOB_FILE | resume JOB_FILE | settings
pi-review [options] reopen JOB_FILE | end JOB_FILE | clean JOB_FILE
  reopen             Open the saved conversation of a review again, without a new review
  end                Close the Pi that shows a completed review. Refuses while someone uses it
  clean              Remove the worktree of a completed review. Refuses if work could be lost
Options:
  --cwd DIR --repo HOST/OWNER/REPO --worktree-root DIR
  --model PROVIDER/MODEL --thinking LEVEL --profile NAME --instructions TEXT
                     --extra is the former name of --instructions
  --follow-up        PR: check the findings of the last completed review and the changes since then
  --since SHA        One PR: review only the changes after this commit
  --full             PR: start a fresh review of the whole pull request
  --all [--drafts]   All PRs (excluding drafts unless requested) or open issues
  --dry-run          Read metadata without preparing a checkout
  --prepare          Return launch descriptions without starting Pi
  For tabs or spaces, pass the full JSON launch to a terminal host such as Herdr.
  --json             Full JSON including launch arguments (requires --prepare or --dry-run for reviews)
  --compact          Short JSON for agents (default when piped without --json)
  --limit N --offset N  Page through list results. Follow nextOffset.
  --project-settings Use .pi/pi-review.json in the trusted source checkout
  --second-opinion   Intentionally create a separate review
  --retry            Retry an unfinished review, in a new worktree if files changed`;

function invalid(message) {
	throw Object.assign(new Error(message), { code: "USAGE" });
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
	];
	const switches = [
		"follow-up",
		"full",
		"all",
		"drafts",
		"dry-run",
		"prepare",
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
			...strings.map((k) => [k, { type: "string" }]),
			...switches.map((k) => [k, { type: "boolean" }]),
		]),
	});
	if (values.help) {
		return { help: true };
	}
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
	if (
		values.json &&
		!values.prepare &&
		!values["dry-run"] &&
		(kind === "resume" || kind === "reopen" || !otherCommands.has(kind))
	) {
		invalid("Use --prepare with --json to keep Pi interactive.");
	}
	return { kind, refs, cwd, settings, values };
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

function requireTerminal() {
	if (!process.stdin.isTTY || !process.stdout.isTTY) {
		invalid("An interactive terminal is required. Use --prepare to get a launch description.");
	}
}

/** Show a saved conversation in this terminal until the user leaves it. */
async function showConversation({ executable, argv, cwd }) {
	requireTerminal();
	const [code] = await once(spawn(executable, argv, { cwd, stdio: "inherit", shell: false }), "exit");
	if (code !== 0) {
		throw new Error("Pi exited with code " + code + ".");
	}
}

async function start(job, launch) {
	requireTerminal();
	await verifyJob(job);
	await writeStatus(job, "launched");
	const child = spawn(launch.executable, launch.argv, { cwd: launch.cwd, stdio: "inherit", shell: false });
	// Observe spawn errors immediately, even while the status read is still pending.
	const exit = once(child, "exit").then(
		([code]) => ({ code }),
		(error) => ({ error }),
	);
	// Wait for the extension, not for a terminal title or Pi's exit code.
	// There is no time limit: Pi may first ask the user whether to trust the project.
	let accepted = false;
	try {
		for (;;) {
			const phase = (await readStatus(job)).phase;
			if (["accepted", "active", "waiting", "completed"].includes(phase)) {
				accepted = true;
				break;
			}
			if (["failed", "cancelled", "interrupted"].includes(phase)) {
				break;
			}
			if (await Promise.race([exit.then(() => true), delay(200, false)])) {
				break;
			}
		}
		if (!accepted) {
			if (child.pid && child.exitCode === null) {
				child.kill();
			}
			const outcome = await exit;
			if (outcome.error) {
				throw outcome.error;
			}
			const { detail } = await readStatus(job);
			throw new Error(detail.message ?? "No review acknowledgement. Inspect job " + job.id + " before retrying.");
		}
		const { code } = await exit;
		const state = await readStatus(job);
		if (code !== 0 || state.phase !== "completed") {
			throw new Error("Pi exited without completing the review: " + state.phase);
		}
	} catch (error) {
		if (!accepted && (await readStatus(job)).phase === "launched") {
			await writeStatus(job, "failed", { code: "LAUNCH_FAILED", message: String(error.message).slice(0, 512) });
		}
		throw error;
	}
}

function display(result, json) {
	if (json) {
		console.log(JSON.stringify({ schema: 1, ...result }));
	} else if (result.items) {
		for (const item of result.items) {
			if (item.error) {
				console.error(item.target + ": " + item.error.message + (item.jobFile ? " (" + item.jobFile + ")" : ""));
			} else if (item.launch) {
				console.log(item.phase, item.jobFile, JSON.stringify(item.launch));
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

async function readResult(job) {
	const status = await readStatus(job);
	if (status.phase !== "completed") {
		invalid("Review is " + status.phase + ". No verified result.");
	}
	const result = JSON.parse(await readFile(join(dirname(job.file), "result-" + status.attempt + ".json"), "utf8"));
	if (
		result.schema !== 1 ||
		result.id !== job.id ||
		result.head !== job.target.head ||
		result.attempt !== status.attempt ||
		result.base !== job.target.base
	) {
		throw new Error("Result does not match the requested review.");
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
	const launch = await launchFor(job);
	if (!values.prepare) {
		await start(job, launch);
	}
	return { id: job.id, launch };
}

/** Commands that take one job file, and what each one prints. */
const jobCommands = {
	status: async (job) => ({ id: job.id, head: job.target.head, status: await readStatus(job) }),
	result: async (job) => ({ result: await readResult(job) }),
	resume,
	reopen: async (job, values) => {
		const launch = await reopenFor(job);
		if (!values.prepare) {
			await showConversation(launch);
		}
		return { id: job.id, launch };
	},
	end: async (job) => ({ id: job.id, wasOpen: await endConversation(job) }),
	clean: async (job) => {
		await cleanJob(job);
		return { id: job.id, removed: job.checkout.root, keptBranch: job.checkout.branch };
	},
};
/** Commands that do not prepare a review, so review options do not apply to them. */
const otherCommands = new Set(["settings", "list", "history", ...Object.keys(jobCommands)]);

async function main() {
	const { help, kind, refs, cwd, settings, values } = options();
	if (help) {
		return console.log(usage);
	}
	if (kind === "settings") {
		const config = await configuration(cwd, values["project-settings"]);
		return display({ settings: values.compact ? withoutInstructions(config) : config }, values.json);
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
		return display(await jobCommands[kind](job, values), values.json);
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
	if (!values.prepare && !values["dry-run"] && (!process.stdin.isTTY || !process.stdout.isTTY)) {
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
				const { model, thinking } = item.selection;
				delete item.selection;
				if (model || thinking) {
					item.selection = { model, thinking };
				}
			}
		}
	}
	display({ items }, values.json);
}

main().catch((error) => {
	const diagnostic = { code: error.code ?? "REVIEW_FAILED", message: error.message };
	if (!process.stdout.isTTY || process.argv.includes("--compact") || process.argv.includes("--json")) {
		console.log(JSON.stringify({ schema: 1, error: diagnostic }));
	} else {
		console.error(error.message);
	}
	process.exitCode = error.code === "USAGE" || error.code?.startsWith("ERR_PARSE_ARGS_") ? 2 : 1;
});
