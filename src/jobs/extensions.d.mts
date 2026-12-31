/** One file or built-in that Pi loads for the user. An extension with several files appears once for each of them. */
export type InstalledExtension = {
	/**
	 * What the review settings call it: the entry in the agent directory's `extensions` folder without .ts or .js, the name
	 * in the package.json of a Pi package, or "builtin:<name>". Two different extensions can have the same name.
	 */
	readonly name: string;
	/** Tells extensions with the same name apart: the folder, file or package that has the name. */
	readonly root: string;
	/** What Pi takes for `--extension`. */
	readonly path: string;
	/** False when the user's Pi settings disable it. */
	readonly enabled: boolean;
	/** Whether this is a copy of pi-review, under whatever name. */
	readonly isOwn: boolean;
};

/** Lists the user's own extensions in the order in which Pi loads them, without those of any project. */
export type ListExtensions = () => Promise<ReadonlyArray<InstalledExtension>>;

/**
 * The options that make Pi load the user's extensions without the excluded ones. Empty without exclusions: Pi then
 * starts as usual. Otherwise Pi loads no extension of a project either, because naming one would skip Pi's project trust.
 *
 * An excluded name that is not installed has no effect. A name that several extensions share excludes all of them.
 *
 * @param listExtensions - Default, for a process that is not Pi: ask the `pi` on PATH once. That takes a start of Pi.
 * @throws JobError `invalid-options` when the names exclude pi-review itself. By default also `extensions-unknown`, or
 * TargetError PI_NOT_FOUND.
 */
export function extensionArguments(
	excluded: ReadonlyArray<string> | undefined,
	listExtensions?: ListExtensions,
): Promise<Array<string>>;
