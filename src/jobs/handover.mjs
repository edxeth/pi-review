import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createExclusive } from "./journal.mjs";

/** See handover.d.mts. */
export function handoverFile(job) {
	return join(dirname(job.file), `return-${randomUUID()}.json`);
}

/** See handover.d.mts. */
export async function handOver(file, handover) {
	await createExclusive(dirname(file), basename(file), handover);
}

/** See handover.d.mts. */
export async function takeHandover(file) {
	try {
		return JSON.parse(await readFile(file, "utf8"));
	} catch (error) {
		if (error.code === "ENOENT") {
			return undefined;
		}
		throw error;
	} finally {
		await rm(file, { force: true });
	}
}
