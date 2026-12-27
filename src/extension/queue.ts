import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Make the initial order visible during an explicit skill run, before the evidence can change it. */
export function registerQueue(pi: ExtensionAPI) {
	const name = "review_queue";
	pi.registerTool({
		name,
		label: "Provisional review queue",
		description:
			"Display the initial ranked queue to the user before reading full backlog reports. No jobs or tracker changes.",
		defaultActive: false,
		exposure: "model-only",
		parameters: Type.Object({
			items: Type.Array(
				Type.Object({
					number: Type.Integer({ minimum: 1 }),
					reason: Type.String({ minLength: 1, maxLength: 240 }),
				}),
				{ minItems: 1, maxItems: 100 },
			),
		}),
		async execute(_id, { items }, _signal, _update, ctx) {
			const queue = items
				.map(({ number, reason }, index) => index + 1 + ". #" + number + " " + reason.replaceAll(/\p{C}/gu, " "))
				.join("\n");
			ctx.ui.notify("Provisional review queue\n" + queue, "info");
			return { content: [{ type: "text", text: queue }], details: {} };
		},
	});
	pi.on("before_agent_start", (event) => {
		if (event.messageType !== "user" || !event.prompt.startsWith('<skill name="review" ')) {
			return;
		}
		const tools = event.systemPromptOptions.selectedTools;
		if (!tools.includes(name)) {
			event.systemPromptOptions.selectedTools = [...tools, name];
		}
	});
}
