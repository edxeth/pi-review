import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { setTimeout as delay } from "node:timers/promises";

/** Pi stops the response before it says that the session ends. An extension that ends slowly can hold that up. */
const END_MS = 1000;
/** The same after Pi has announced another conversation. Another extension can still refuse that. */
const SWITCH_MS = 10_000;

/** What the next conversation in this process has to tell, because the chat that it concerns has closed. */
let unsaid: string | undefined;

/** Lets work wait for a busy chat, but not outlive it. */
export function trackChat(pi: ExtensionAPI) {
	const end = new AbortController();
	let isSwitching = false;
	let notice: string | undefined;
	pi.on("session_start", (_event, ctx) => {
		if (unsaid) {
			ctx.ui.notify(unsaid, "warning");
			unsaid = undefined;
		}
	});
	const announce = () => {
		isSwitching = true;
	};
	pi.on("session_before_switch", announce);
	pi.on("session_before_fork", announce);
	pi.on("session_shutdown", () => {
		if (notice) {
			// Also in the closing chat, for when the user comes back to it. After /quit, there is no other place.
			pi.sendMessage({ customType: "review-notice", content: notice, display: true }, { triggerTurn: false });
			unsaid = notice;
		}
		end.abort();
	});
	return {
		/**
		 * Wait until Pi is idle.
		 *
		 * @param lost - What to tell the user when the chat closes first.
		 * @returns False when it has closed. Its context is unusable then.
		 */
		async whenIdle(ctx: ExtensionCommandContext, lost: string) {
			notice = lost;
			while (!end.signal.aborted && !ctx.isIdle()) {
				await ctx.waitForIdle();
				// Rejects as soon as the session ends.
				await delay(isSwitching ? SWITCH_MS : END_MS, undefined, { signal: end.signal }).catch(() => {});
			}
			notice = undefined;
			return !end.signal.aborted;
		},
	};
}
