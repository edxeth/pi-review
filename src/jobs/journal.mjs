import { randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";

const ENTRY = /^\d{8}\.json$/;

/** Publish a JSON file as `publishText` does. */
export async function createExclusive(directory, name, value) {
	return publishText(directory, name, `${JSON.stringify(value, null, "\t")}\n`);
}

/**
 * Publish a file in one step, and only when nothing has that name yet.
 *
 * The content is complete and flushed before the name appears, so a reader or a
 * crash never sees a partial file.
 *
 * @param {string} directory - Existing private directory.
 * @param {string} name - File name to claim.
 * @param {string} text - Content to store.
 * @returns {Promise<boolean>} False when the name was already taken.
 */
export async function publishText(directory, name, text) {
	const temporary = join(directory, `.${randomUUID()}.tmp`);
	const handle = await open(temporary, "wx", 0o600);
	try {
		await handle.writeFile(text);
		await handle.sync();
	} finally {
		await handle.close();
	}
	try {
		await link(temporary, join(directory, name));
		return true;
	} catch (error) {
		if (error.code === "EEXIST") {
			return false;
		}
		throw error;
	} finally {
		await unlink(temporary);
	}
}

/**
 * Read the newest entry of an append-only journal that `matches` accepts.
 *
 * @param {string} directory - Journal directory; it may not exist yet.
 * @param {(record: any) => boolean} matches
 * @returns {Promise<{seq: number, record: any} | undefined>} Undefined when there is none, or no journal.
 */
export async function findLast(directory, matches) {
	let names;
	try {
		names = await readdir(directory);
	} catch (error) {
		if (error.code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
	const newestFirst = names
		.filter((name) => ENTRY.test(name))
		.sort()
		.reverse();
	for (const name of newestFirst) {
		let text;
		try {
			text = await readFile(join(directory, name), "utf8");
		} catch (error) {
			// Entries are never replaced: a listed entry vanishes only when its whole job is discarded.
			if (error.code === "ENOENT") {
				return undefined;
			}
			throw error;
		}
		const record = JSON.parse(text);
		if (matches(record)) {
			return { seq: Number.parseInt(name, 10), record };
		}
	}
	return undefined;
}

/**
 * Read the newest entry of an append-only journal.
 *
 * @param {string} directory - Journal directory; it may not exist yet.
 * @returns {Promise<{seq: number, record: any} | undefined>} Undefined for an empty or missing journal.
 */
export async function readLast(directory) {
	return findLast(directory, () => true);
}

/**
 * Append an entry after the one the caller has read (compare-and-swap).
 *
 * Exactly one of several concurrent writers that saw the same newest entry
 * succeeds. There is no lock that a crashed writer could leave behind.
 *
 * @param {string} directory - Journal directory, created when missing.
 * @param {number} after - Sequence number of the entry the caller has read, 0 for none.
 * @param {unknown} record - JSON value to append.
 * @returns {Promise<boolean>} False when another writer was first; read again and decide anew.
 */
export async function append(directory, after, record) {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	return createExclusive(directory, `${String(after + 1).padStart(8, "0")}.json`, record);
}
