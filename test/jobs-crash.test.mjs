import assert from "node:assert/strict";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { linkedWorktrees, options, runWorker, setup, stateOf } from "./support/jobs.mjs";

// In a file of its own: it takes longer than any other test, and only files run in parallel.
test("preparation recovers from a crash at every step", async (t) => {
	const { base, repo: template, feature } = await setup(t);
	const start = async (name) => {
		const repo = join(base, name);
		await cp(template, repo, { recursive: true });
		return { repo, agentDir: join(base, `agent ${name}`), prepare: [repo, feature, options] };
	};
	const { prepare, agentDir } = await start("count");
	const { steps } = await runWorker({ prepare }, { agentDir });
	assert.ok(steps > 10);

	const crashAt = async (stop) => {
		const where = `crash at step ${stop} of ${steps}`;
		const { repo, agentDir, prepare } = await start(`crash ${stop}`);
		const before = stateOf(repo);
		assert.deepEqual(await runWorker({ prepare }, { agentDir, stop }), { killed: "SIGKILL" });
		const left = linkedWorktrees(repo);
		const { untrusted } = await runWorker({ untrusted: left }, { agentDir });
		assert.deepEqual(
			untrusted,
			left.map(() => true),
			where,
		);

		const next = await runWorker({ prepare }, { agentDir });

		assert.equal(next.phase, "prepared", where);
		assert.deepEqual(stateOf(repo), before, where);
		const now = linkedWorktrees(repo);
		assert.ok(left.every((path) => now.includes(path)) && now.length <= 2, where);
		const again = await runWorker({ prepare }, { agentDir });
		assert.deepEqual([again.id, again.reused], [next.id, true], where);
		// The last step but one is just before the job is marked as prepared: its worktree is complete and must be used.
		if (stop === steps - 1) {
			assert.deepEqual([next.reused, now], [true, left], where);
		}
	};
	for (let first = 1; first <= steps; first += 8) {
		const stops = Array.from({ length: Math.min(8, steps - first + 1) }, (_, i) => first + i);
		await Promise.all(stops.map(crashAt));
	}
});
