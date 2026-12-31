/** Another Pi in this terminal. A running Pi cannot unload extensions, so a review without some of them needs one. */
import { parseArgs } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, statSync, writeSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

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

function isProgram(file: string) {
	try {
		accessSync(file, constants.X_OK);
		return statSync(file).isFile();
	} catch {
		return false;
	}
}

/** Only on the absolute entries of PATH: a relative one can lead into the code under review. */
function findPi() {
	const folders = (process.env.PATH ?? "").split(delimiter).filter((entry) => isAbsolute(entry));
	return folders.map((folder) => join(folder, "pi")).find((file) => isProgram(file));
}

const SWITCHES = [
	["noTools", "--no-tools"],
	["noBuiltinTools", "--no-builtin-tools"],
	["noMcp", "--no-mcp"],
	["noSkills", "--no-skills"],
	["noPromptTemplates", "--no-prompt-templates"],
	["noThemes", "--no-themes"],
	["noContextFiles", "--no-context-files"],
] as const;
const LISTS = [
	["tools", "--tools"],
	["excludeTools", "--exclude-tools"],
	["models", "--models"],
] as const;

/**
 * The options of this Pi that limit what it loads, trusts or may use. Not --no-extensions, which decides what
 * loadableExtensions lists, and not --offline, which Pi passes on in its environment. Never --approve: it would also
 * trust the code under review.
 */
function limits() {
	const given = parseArgs(process.argv.slice(2));
	return [
		...(given.projectTrustOverride === false ? ["--no-approve"] : []),
		...SWITCHES.flatMap(([name, flag]) => (given[name] ? [flag] : [])),
		...LISTS.flatMap(([name, flag]) => {
			const values = given[name];
			return values ? [flag, values.join(",")] : [];
		}),
	];
}

/**
 * Give this terminal to another Pi with the limits of this one, wait until it has ended, and take the terminal back in
 * whatever state it is.
 *
 * @param start.argv - Has to name a session, because that decides in which folder Pi works.
 * @param start.privateFolder - Where the process starts. Not the folder to work in: Bun runs the bunfig.toml and reads
 * the .env of the folder that it starts in, before Pi can ask whether to trust that code.
 */
export async function runPi(
	ctx: ExtensionContext,
	{ argv, privateFolder }: { readonly argv: ReadonlyArray<string>; readonly privateFolder: string },
): Promise<Ended> {
	const pi = findPi();
	if (pi === undefined) {
		return { code: null, signal: null, error: new Error("No absolute folder on PATH has the program pi.") };
	}
	return ctx.ui.custom<Ended>((tui, _theme, _keys, done) => {
		tui.stop();
		const settings = terminalSettings();
		// While the other Pi starts or ends, Ctrl+C is a signal to both of them.
		const ignore = () => {};
		process.on("SIGINT", ignore);
		const child = spawn(pi, [...limits(), ...argv], { cwd: privateFolder, stdio: "inherit", shell: false });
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
