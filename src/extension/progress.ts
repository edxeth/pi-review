/** Feedback for steps that take seconds: what Pi is doing, and Esc to stop it. */
import { DynamicBorder, keyText } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CancellableLoader, Container, Text } from "@earendil-works/pi-tui";
import { TargetError } from "../targets/targets.mjs";

type Progress = {
	/** Aborted when the user presses Esc. */
	readonly signal: AbortSignal;
	readonly update: (message: string) => void;
};

/** Takes the place of the editor, so that no message is sent while Pi is about to leave the conversation. */
function progressView(loader: CancellableLoader, border: (text: string) => string, hint: string) {
	const container = new Container();
	container.addChild(new DynamicBorder(border));
	container.addChild(loader);
	container.addChild(new Text(hint, 1, 0));
	container.addChild(new DynamicBorder(border));
	return {
		render: (width: number) => container.render(width),
		invalidate: () => container.invalidate(),
		handleInput: (data: string) => loader.handleInput(data),
		dispose: () => loader.dispose(),
	};
}

/**
 * Show a message with a spinner while `work` runs.
 *
 * @returns What `work` returned, or undefined after cancellation. Unrelated failures still propagate.
 */
export async function withProgress<T>(
	ctx: ExtensionContext,
	message: string,
	work: (progress: Progress) => Promise<T>,
): Promise<T | undefined> {
	const controller = new AbortController();
	const { signal } = controller;
	let loader: CancellableLoader | undefined;
	let close = () => {};
	// Not awaited: a mode without a terminal never shows the view, and the work must go on there too.
	const shown = ctx.ui.custom<void>((tui, theme, _keys, done) => {
		const spinner = new CancellableLoader(
			tui,
			(text) => theme.fg("accent", text),
			(text) => theme.fg("toolTitle", theme.bold(text)),
			message,
		);
		spinner.onAbort = () => {
			spinner.setMessage("Cancelling...");
			controller.abort();
		};
		close = () => done();
		const hint = theme.fg("accent", keyText("tui.select.cancel")) + theme.fg("dim", " to cancel");
		loader = spinner;
		return progressView(spinner, (text) => theme.fg("accent", text), hint);
	});
	try {
		const result = await work({
			signal,
			update: (next) => {
				if (!signal.aborted) {
					loader?.setMessage(next);
				}
			},
		});
		return signal.aborted ? undefined : result;
	} catch (error) {
		if (signal.aborted && (error === signal.reason || (error instanceof TargetError && error.code === "CANCELLED"))) {
			return undefined;
		}
		throw error;
	} finally {
		close();
		await shown;
	}
}
