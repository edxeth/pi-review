import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Wait for an event in another process. */
export async function until(condition, what) {
	const end = performance.now() + 30_000;
	while (!(await condition())) {
		assert.ok(performance.now() < end, `${what} did not happen in time`);
		await delay(10);
	}
}

/** The result of a promise, or an error when it takes too long. */
export async function settled(promise, what) {
	let isSettled = false;
	const settle = () => {
		isSettled = true;
	};
	promise.then(settle, settle);
	await until(() => isSettled, what);
	return promise;
}

/**
 * Put a Git program on PATH that reports each `git worktree add` by its commit, and each `git fetch` as "fetch", and that
 * can be held inside them.
 */
export async function holdableGit(t, bin) {
	await mkdir(bin);
	const log = join(bin, "started");
	await writeFile(log, "");
	const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	// The real 'git worktree add' leaves the partial registration for a moment: its commondir file is still empty.
	const script = `#!/bin/sh
real="${real}"
bin="${bin}"
case "$1 $2" in "worktree add" | "fetch "*) ;; *) exec "$real" "$@" ;; esac
for last; do :; done
[ "$1" = worktree ] || last=fetch
if [ -p "$bin/hold-$last" ]; then
	unfinished=
	if [ -e "$bin/partial-$last" ]; then
		common="$("$real" rev-parse --path-format=absolute --git-common-dir)" || exit 1
		mkdir -p "$common/worktrees" || exit 1
		# Without -p, so that this fails for a directory that is not ours to remove.
		mkdir "$common/worktrees/unfinished" || exit 1
		unfinished="$common/worktrees/unfinished"
		echo "$bin/nowhere/.git" > "$unfinished/gitdir"
		: > "$unfinished/commondir"
	fi
	echo "$last" >> "$bin/started"
	read -r _ < "$bin/hold-$last" || exit 1
	[ -z "$unfinished" ] || rm -r "$unfinished" || exit 1
else
	echo "$last" >> "$bin/started"
fi
[ ! -p "$bin/descendant-$last" ] || (read -r _ < "$bin/descendant-$last") &
exec "$real" "$@"
`;
	await writeFile(join(bin, "git"), script, { mode: 0o755 });
	const { PATH } = process.env;
	process.env.PATH = `${bin}${delimiter}${PATH}`;

	const waiting = new Set();
	const onTaken = ({ operation }) => waiting.add(operation);
	subscribe("pi-review:turn-taken", onTaken);
	t.after(() => {
		process.env.PATH = PATH;
		unsubscribe("pi-review:turn-taken", onTaken);
	});

	const gate = async (name) => {
		const file = join(bin, name);
		execFileSync("mkfifo", [file]);
		// Open for reading too, so that neither side waits for the other. Closing it frees Git also after a failed test.
		const handle = await open(file, "r+");
		t.after(() => handle.close());
		return () => handle.write("\n");
	};
	const started = async () => (await readFile(log, "utf8")).split("\n").filter(Boolean);
	return {
		/** The reported commands, in order. */
		started,
		/** Hold the command with this name until the returned function is called. It can leave a partial registration meanwhile. */
		hold: async (name, { partial = false } = {}) => {
			if (partial) {
				await writeFile(join(bin, `partial-${name}`), "");
			}
			return gate(`hold-${name}`);
		},
		/** Let the command with this name leave a process that keeps all it inherited until the returned function is called. */
		leaveDescendant: (name) => gate(`descendant-${name}`),
		/** Wait until an operation in this process has met a taken turn. `outcome` is what it ends with if it does not wait. */
		untilWaiting: async (operation, name, outcome) => {
			let early;
			void outcome.then((value) => {
				early = `did not wait: ${value}`;
			});
			await until(() => waiting.has(operation) || early, `${operation} at a taken turn`);
			assert.equal(early, undefined);
			assert.ok(!(await started()).includes(name));
		},
	};
}
