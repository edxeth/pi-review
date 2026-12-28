import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { JobError, readStatus } from "./state.mjs";

/** Content of a private regular file, or undefined when there is no such file. Never follows a symlink. */
async function readPrivate(path) {
	let handle;
	try {
		// Without O_NONBLOCK, opening a pipe would wait for a writer.
		handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if (error.code === "ENOENT" || error.code === "ELOOP") {
			return undefined;
		}
		throw error;
	}
	try {
		const stats = await handle.stat();
		if (!stats.isFile() || stats.uid !== process.getuid() || (stats.mode & 0o022) !== 0) {
			return undefined;
		}
		return await handle.readFile("utf8");
	} finally {
		await handle.close();
	}
}

/**
 * The stored result of one attempt.
 *
 * @returns Undefined unless its file is shown to belong to this job, attempt and revision, and has an answer.
 */
export async function readArtifact(job, attempt) {
	const text = await readPrivate(join(dirname(job.file), `result-${attempt}.json`));
	if (text === undefined) {
		return undefined;
	}
	let result;
	try {
		result = JSON.parse(text);
	} catch (error) {
		if (!(error instanceof SyntaxError)) {
			throw error;
		}
		return undefined;
	}
	const matches =
		result?.schema === 1 &&
		result.id === job.id &&
		result.attempt === attempt &&
		result.head === job.target.head &&
		result.base === job.target.base;
	return matches && typeof result.answer === "string" && result.answer.trim() ? result : undefined;
}

/** See result.d.mts. */
export async function readResult(job) {
	const { phase, attempt } = await readStatus(job);
	if (phase !== "completed") {
		throw new JobError("invalid-transition", `Review ${job.id} is ${phase}. It has no verified result`, {
			jobId: job.id,
			phase,
		});
	}
	const result = await readArtifact(job, attempt);
	if (result === undefined) {
		throw new JobError("result-invalid", `The stored result of review ${job.id} is missing or does not match it`, {
			jobId: job.id,
		});
	}
	return result;
}
