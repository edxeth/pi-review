// A Pi extension with a provider that never leaves this machine. The test writes each answer.
// OFFLINE_MODELS names its models. The one called "plain" has no thinking levels.
// For request N, it saves request-N.json in OFFLINE_MODEL_DIR and answers with reply-N.json once that exists:
//   {text}     the final answer
//   {bash}     run this command first
//   {ask}      ask the user this question first
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

const dir = process.env.OFFLINE_MODEL_DIR;

/** Save a request, and wait for its reply. Undefined when Pi stopped the request. */
async function exchange(request, signal) {
	const number = readdirSync(dir).filter((name) => name.startsWith("request-")).length + 1;
	const draft = join(dir, "draft.json");
	writeFileSync(draft, JSON.stringify(request));
	renameSync(draft, join(dir, `request-${number}.json`));
	const file = join(dir, `reply-${number}.json`);
	while (!existsSync(file)) {
		if (signal.aborted) {
			return undefined;
		}
		await delay(10);
	}
	return JSON.parse(readFileSync(file, "utf8"));
}

function messageFor({ text = "", bash, ask } = {}) {
	if (bash === undefined && ask === undefined) {
		return fauxAssistantMessage(text);
	}
	const call = bash === undefined ? fauxToolCall("ask", { question: ask }) : fauxToolCall("bash", { command: bash });
	return fauxAssistantMessage(call, { stopReason: "toolUse" });
}

export default function (pi) {
	const faux = fauxProvider({
		provider: "offline",
		models: process.env.OFFLINE_MODELS.split(",").map((id) => ({ id, reasoning: id !== "plain" })),
	});
	const respond = async (context, { signal }, _state, model) => {
		faux.appendResponses([respond]);
		const messages = context.messages.filter(({ role }) => role !== "system");
		return messageFor(await exchange({ model: model.id, messages }, signal));
	};
	pi.registerTool({
		name: "ask",
		label: "Ask",
		description: "Ask the user",
		parameters: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
		execute: async (_id, { question }, _signal, _onUpdate, ctx) => ({
			content: [{ type: "text", text: String(await ctx.ui.confirm(question, "")) }],
			details: {},
		}),
	});
	faux.setResponses([respond]);
	pi.registerProvider(faux.provider);
}
