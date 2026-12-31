/** The user's own extensions, as Pi resolves them. Works only inside Pi, or where Pi can be imported. */
import {
	DefaultPackageManager,
	getAgentDir,
	getPackageDir,
	parseArgs,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ResolvedResource } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { InstalledExtension } from "../jobs/extensions.mjs";

/** For a compiled Pi, which has no module to read. A built-in that a later version adds is then missing here. */
const BUILT_INS_OF_PI_1_12 = ["llama.cpp", "codemode", "tool-search", "mcp"];

type Manifest = { readonly name: string | undefined; readonly namesExtensions: boolean };

function isNamed(value: unknown): value is { readonly name: string } {
	return typeof value === "object" && value !== null && "name" in value && typeof value.name === "string";
}

function hasExtensions(value: object): boolean {
	return "pi" in value && typeof value.pi === "object" && value.pi !== null && "extensions" in value.pi;
}

/** Pi does not export the names of its built-in extensions, but its package has the module that defines them. */
async function builtInNames(): Promise<Array<string>> {
	const file = join(getPackageDir(), "dist", "extensions", "index.js");
	if (!existsSync(file)) {
		return BUILT_INS_OF_PI_1_12;
	}
	const module: unknown = await import(pathToFileURL(file).href);
	const isKnown = typeof module === "object" && module !== null && "builtInExtensions" in module;
	const entries: unknown = isKnown ? module.builtInExtensions : undefined;
	if (!Array.isArray(entries) || !entries.every(isNamed)) {
		throw new Error("This version of Pi does not name its built-in extensions in " + file + ".");
	}
	return entries.map(({ name }) => name);
}

function manifestIn(directory: string): Manifest | undefined {
	const file = join(directory, "package.json");
	if (!existsSync(file)) {
		return undefined;
	}
	let manifest: unknown;
	try {
		manifest = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
	} catch (error) {
		// Like Pi, go on without a manifest that is not valid JSON.
		if (error instanceof SyntaxError) {
			return undefined;
		}
		throw error;
	}
	return {
		name: isNamed(manifest) ? manifest.name : undefined,
		namesExtensions: typeof manifest === "object" && manifest !== null && hasExtensions(manifest),
	};
}

/** The closest folder above a file whose package.json fits. */
function packageAbove(file: string, fits: (manifest: Manifest) => boolean): string | undefined {
	for (let directory = dirname(file); directory !== dirname(directory); directory = dirname(directory)) {
		const manifest = manifestIn(directory);
		if (manifest && fits(manifest)) {
			return directory;
		}
	}
	return undefined;
}

/** What the user knows as one extension: the entry in the extensions folder, the package or the configured path. */
function rootOf({ path, metadata }: ResolvedResource, folder: string): string {
	if (metadata.source === "builtin") {
		return path;
	}
	if (metadata.origin === "package") {
		return metadata.packageRoot ?? path;
	}
	const [entry = ""] = relative(folder, path).split(sep);
	if (metadata.source === "auto" && entry !== "..") {
		return join(folder, entry);
	}
	// A path from the user's Pi settings can name a file, an extension's folder or a folder with several of them.
	const isIndex = /^index\.[jt]s$/.test(basename(path));
	return packageAbove(path, ({ namesExtensions }) => namesExtensions) ?? (isIndex ? dirname(path) : path);
}

function nameOf({ path, metadata }: ResolvedResource, root: string): string {
	if (metadata.source === "builtin") {
		return path;
	}
	const name = metadata.packageRoot === undefined ? undefined : manifestIn(metadata.packageRoot)?.name;
	// Only a file has a suffix to leave out: a folder can be called chart.js.
	return name ?? (root === path ? basename(root).replace(/\.[jt]s$/, "") : basename(root));
}

/** Pi's view of what the user has installed. It starts from the agent directory, so it knows no project. */
async function userPackages() {
	const agentDir = getAgentDir();
	return new DefaultPackageManager({
		cwd: agentDir,
		agentDir,
		settingsManager: SettingsManager.create(agentDir, agentDir, { projectTrusted: false }),
		builtinExtensions: await builtInNames(),
	});
}

/** See extensions.d.mts. Never those of a project, and never installs a package that is missing. */
export async function installedExtensions(): Promise<Array<InstalledExtension>> {
	const agentDir = getAgentDir();
	const manager = await userPackages();
	const { extensions } = await manager.resolve(async () => "skip");
	return extensions
		.filter(({ metadata }) => metadata.scope === "user")
		.map((resource) => {
			const { path, enabled, metadata } = resource;
			const root = rootOf(resource, join(agentDir, "extensions"));
			const isFile = metadata.source !== "builtin";
			const closest = isFile ? packageAbove(realpathSync(path), () => true) : undefined;
			return {
				name: nameOf(resource, root),
				root,
				path,
				enabled,
				isOwn: closest !== undefined && manifestIn(closest)?.name === "pi-review",
			};
		});
}

/** Those that another Pi may load for this one: with --no-extensions, only what the user named with --extension. */
export async function loadableExtensions(): Promise<Array<InstalledExtension>> {
	const installed = await installedExtensions();
	const { noExtensions, extensions = [] } = parseArgs(process.argv.slice(2));
	if (!noExtensions) {
		return installed;
	}
	const manager = await userPackages();
	const located = (name: string) =>
		PACKAGE_SOURCE.test(name) ? manager.getInstalledPath(name, "user") : resolve(name);
	// The same extension can have several names: a symlink and its target, or a package source with a version.
	const named = new Set(extensions.map((name) => realPath(located(name)) ?? name));
	const isNamed = (path: string) => named.has(realPath(path) ?? path);
	return installed.filter(({ path, root }) => isNamed(path) || isNamed(root));
}

/** What Pi does not take for a path. */
const PACKAGE_SOURCE = /^(npm|git|github|https?|ssh):/;

/** Undefined for what is not there, such as a package that is not installed or the "path" of a built-in. */
function realPath(path: string | undefined) {
	return path !== undefined && existsSync(path) ? realpathSync(path) : undefined;
}
