/** A Docker CLI and the local Unix socket that it may use. */
export type DockerLocation = { readonly executable: string; readonly socket: string };

/** A local image. `id` is its full, immutable ID; `name` is printable ASCII for display. */
export type Image = { readonly id: string; readonly name: string };

/** Bounds of one run. */
export type Limits = {
	/** Wall time of the command. */
	readonly runMs: number;
	/** Output after which the command is stopped. The result shows at most 16 KiB of it. */
	readonly outputBytes: number;
	/** When a separate process removes the container although this process is gone. */
	readonly orphanMs: number;
};

/** Stable codes of expected failures. */
export type ReproduceErrorCode =
	/** The command cannot be shown to the user exactly, or is not a command. */
	| "INVALID_COMMAND"
	/** No trusted Docker CLI or local socket. */
	| "DOCKER_NOT_FOUND"
	| "DOCKER_FAILED"
	/** The commit is too large, incomplete in this clone, or has unsafe paths. */
	| "SOURCE_REFUSED"
	| "IMAGE_REFUSED"
	/** Docker does not enforce every isolation setting and limit. */
	| "SANDBOX_UNAVAILABLE"
	/** Cancelled before the command started. */
	| "CANCELLED";

/** An expected failure. The message is safe to show and carries no command output. */
export class ReproduceError extends Error {
	constructor(code: ReproduceErrorCode, message: string);
	readonly code: ReproduceErrorCode;
	/** Name of a container whose removal could not be confirmed. */
	leftover?: string;
}

/** What happened to a started command. */
export type RunResult = {
	/** Untrusted output, at most its first 4 and last 12 KiB. Every line of it starts with "> ". */
	readonly output: string;
	readonly outputBytes: number;
	readonly durationMs: number;
	/** Name of a container whose removal could not be confirmed. */
	readonly leftover?: string;
} & (
	| { readonly outcome: "finished"; readonly exitCode: number; readonly oomKilled: boolean }
	| { readonly outcome: "timed-out" | "output-limit" | "cancelled" }
);

/** Bounds used when `runCommand` gets none. */
export const DEFAULT_LIMITS: Limits;

/** The fixed isolation of every run, for display. */
export const SANDBOX_SUMMARY: string;

/**
 * Accept only a command that can be shown to the user exactly: a bounded argument list without control,
 * line break or invisible characters.
 *
 * @returns A frozen copy.
 * @throws ReproduceError `INVALID_COMMAND`
 */
export function parseCommand(argv: ReadonlyArray<string>): ReadonlyArray<string>;

/**
 * Find the Docker CLI and socket in fixed places. PATH, DOCKER_HOST and Docker contexts are ignored, so
 * neither a checkout nor the environment can select another program or a remote daemon. Both must belong to
 * root or the current user, and nobody else may be able to write to the CLI.
 *
 * @throws ReproduceError `DOCKER_NOT_FOUND`
 */
export function locateDocker(places?: {
	readonly executables: ReadonlyArray<string>;
	readonly sockets: ReadonlyArray<string>;
}): Promise<DockerLocation>;

/** List the images that are already on this machine. */
export function listImages(docker: DockerLocation): Promise<Array<Image>>;

/**
 * Run one command on the committed files of one revision, in a new container that is removed afterwards.
 *
 * It does not ask for consent: the caller must have shown the user exactly these values. The container has no
 * network, host paths, host environment, capabilities or Git data. The command runs as nobody in /work, a
 * temporary copy of the files. Submodules are empty directories and Git LFS files are pointers.
 *
 * @param options.root - Repository that holds the commit. Its working files are not read.
 * @param options.revision - Full commit ID.
 * @param options.image - Full local image ID. It is never pulled. It needs /bin/sh and cp.
 * @throws ReproduceError, or an error of targets.mjs when Git cannot read the commit.
 */
export function runCommand(
	docker: DockerLocation,
	options: {
		readonly root: string;
		readonly revision: string;
		readonly image: string;
		readonly argv: ReadonlyArray<string>;
		readonly signal: AbortSignal;
		readonly limits?: Limits;
	},
): Promise<RunResult>;
