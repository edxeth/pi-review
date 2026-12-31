import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createExclusive } from "./journal.mjs";
import { JobError } from "./state.mjs";

/** See handover.d.mts. */
export function handoverFile(job) {
	return join(dirname(job.file), `return-${randomUUID()}.json`);
}

/** See handover.d.mts. */
export async function handOver(file, handover) {
	if (!(await createExclusive(dirname(file), basename(file), handover))) {
		throw new JobError(
			"result-invalid",
			`Your chat would take the result from ${file}, but something else has written that file. Check it and delete it, then use /end-review again`,
		);
	}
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
