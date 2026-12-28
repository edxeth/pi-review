// Runs the managed-review extension in a process of its own, as Pi does. The model's answer is simulated.
// Usage: fork(reviewer.mjs, [options as JSON, "--review-job", job file]), with these options:
//   cwd       the directory of the Pi session
//   reopened  open the saved conversation, with this job file in its marker
// It sends "ready" and then takes messages:
//   {finish: text}                    deliver the final answer of the review
//   {bash, busy, question, draft: value}    what the user is in the middle of
import { managedReview } from "../../src/extension/managed.ts";

const { cwd, reopened } = JSON.parse(process.argv[2]);
const flag = process.argv.indexOf("--review-job");
const events = {};
const entries = reopened
	? [
			{ type: "custom", customType: "pi-review-job", data: reopened },
			{ type: "message", message: { role: "user" } },
		]
	: [];
let busy = false;
let draft = "";
let reviews = 0;

const emit = async (name, event = {}) => {
	for (const handler of events[name] ?? []) {
		await handler(event, ctx);
	}
};
const ctx = {
	cwd,
	hasUI: true,
	model: { provider: "fixture", id: "test" },
	isProjectTrusted: () => false,
	isIdle: () => !busy,
	hasPendingMessages: () => false,
	shutdown: async () => {
		await emit("session_shutdown", { reason: "quit" });
		process.exit(0);
	},
	ui: { notify() {}, setWidget() {}, getEditorText: () => draft },
	sessionManager: {
		getSessionFile: () => "saved.jsonl",
		getSessionId: () => "saved",
		getEntries: () => entries,
	},
};
const lifecycle = managedReview(
	{
		registerFlag() {},
		getFlag: () => (flag < 0 ? undefined : process.argv[flag + 1]),
		getCommands: () => [{ name: "review", source: "extension" }],
		getThinkingLevel: () => "high",
		on: (name, handler) => (events[name] ??= []).push(handler),
		appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
	},
	async (context, job) => {
		await lifecycle.accept(context, job);
		reviews += 1;
	},
);

const actions = {
	finish: async (text) => {
		await emit("agent_start");
		await emit("tool_execution_end", { toolName: "bash", isError: false, durationMs: 1 });
		const content = [{ type: "text", text }];
		const reply = { role: "assistant", provider: "fixture", model: "test", stopReason: "stop", content };
		await emit("message_end", { message: reply });
		await emit("agent_settled", { aborted: false });
	},
	// Pi announces a "!" command when it starts, and saves a message when it has ended.
	bash: (runs) =>
		runs
			? emit("user_bash", { command: "sleep 60" })
			: entries.push({ type: "message", message: { role: "bashExecution" } }),
	busy: (value) => (busy = value),
	draft: (value) => (draft = value),
	question: (isOpen) => emit(isOpen ? "ui_prompt_start" : "ui_prompt_end"),
};
async function perform(message) {
	for (const [name, value] of Object.entries(message)) {
		await actions[name](value);
	}
	process.send("done");
}
process.on("message", (message) => void perform(message));
await emit("session_start", { reason: "startup" });
process.send({ ready: true, reviews });
