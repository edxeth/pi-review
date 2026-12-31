/**
 * Prints the user's extensions and ends Pi. extensions.mjs starts Pi with this file as its only extension,
 * because a package that Pi installs cannot import Pi outside of it.
 */
import { writeSync } from "node:fs";
import { installedExtensions } from "./installed.ts";

export default async function listExtensions() {
	// Pi can redirect process.stdout while it starts. extensions.mjs looks for the start of this line.
	writeSync(1, "\n" + "pi-review-extensions:" + JSON.stringify(await installedExtensions()) + "\n");
	process.exit(0);
}
