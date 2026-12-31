/** Another Pi in this terminal. A running Pi cannot unload extensions, so a review without some of them needs one. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { spawn, spawnSync } from "node:child_process";
import { writeSync } from "node:fs";
import type { Launch } from "../jobs/jobs.mjs";

/** How the other Pi ended. With `error`, it never started. */
export type Ended = {
	readonly code: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly error?: Error;
};

/** Turns off what a Pi that was killed leaves on: keyboard protocols, mouse, paste, color reports, alternate screen. */
const RESET_SCREEN =
	"\u001B[<u\u001B[>4;0m\u001B[?1006l\u001B[?1004l\u001B[?1003l\u001B[?1002l\u001B[?1000l\u001B[?2004l\u001B[?2031l\u001B[?2026l\u001B[?1049l\u001B[?7h\u001B[0m\u001B[?25h\r\n";

/** The settings of the terminal driver, or undefined where `stty` cannot tell. */
function terminalSettings() {
	const { status, stdout } = spawnSync("stty", ["-g"], { stdio: ["inherit", "pipe", "ignore"], encoding: "utf8" });
	return status === 0 ? stdout.trim() : undefined;
}

function repairTerminal(settings: string | undefined) {
	writeSync(1, RESET_SCREEN);
	if (settings) {
		// A killed Pi leaves the driver in raw mode. This Pi would take that for the state to restore when it exits.
		spawnSync("stty", [settings], { stdio: ["inherit", "ignore", "ignore"] });
	}
}

/** Give this terminal to another Pi, wait until it has ended, and take the terminal back in whatever state it is. */
export function runInTerminal(
	ctx: ExtensionContext,
	{ executable, argv, cwd }: Pick<Launch, "executable" | "argv" | "cwd">,
) {
	return ctx.ui.custom<Ended>((tui, _theme, _keys, done) => {
		tui.stop();
		const settings = terminalSettings();
		// While the other Pi starts or ends, Ctrl+C is a signal to both of them.
		const ignore = () => {};
		process.on("SIGINT", ignore);
		const child = spawn(executable, argv, { cwd, stdio: "inherit", shell: false });
		const stop = () => child.kill();
		process.once("exit", stop);
		let hasEnded = false;
		const finish = (ended: Ended) => {
			if (hasEnded) {
				return;
			}
			hasEnded = true;
			process.off("SIGINT", ignore);
			process.off("exit", stop);
			if (ended.code !== 0) {
				repairTerminal(settings);
			}
			tui.start();
			tui.requestRender(true);
			done(ended);
		};
		child.once("error", (error) => finish({ code: null, signal: null, error }));
		child.once("exit", (code, signal) => finish({ code, signal }));
		return { render: () => [], invalidate() {} };
	});
}
