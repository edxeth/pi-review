// Runs one operation of src/jobs/jobs.mjs in its own process, for tests of concurrency and crashes.
// Usage: node jobs-worker.mjs <operation as JSON> [stop], with one of these operations:
//   {"prepare": [cwd, request, options]}   prepares and verifies the job
//   {"status": [job, phase]}
//   {"untrusted": [path, ...]}
// With stop, the process kills itself at that step. A step is the moment before or after a
// state file is published or a child process is started. Without stop, the steps are counted.
import { ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

const stop = Number(process.argv[3] ?? 0);
let steps = 0;
function step() {
	steps += 1;
	if (steps === stop) {
		process.kill(process.pid, "SIGKILL");
	}
}

const { link } = fs;
fs.link = async (...args) => {
	step();
	await link(...args);
	step();
};
syncBuiltinESMExports();
const { spawn } = ChildProcess.prototype;
ChildProcess.prototype.spawn = function (...args) {
	step();
	const result = spawn.apply(this, args);
	step();
	return result;
};

const { isUntrustedWorktree, prepareJob, readStatus, verifyJob, writeStatus } = await import("../../src/jobs/jobs.mjs");
const { prepare, status, untrusted } = JSON.parse(process.argv[2]);
let result;
try {
	if (prepare) {
		const { job, reused } = await prepareJob(...prepare);
		result = { id: job.id, reused, steps };
		await verifyJob(job);
		result.phase = (await readStatus(job)).phase;
	} else if (untrusted) {
		result = { untrusted: await Promise.all(untrusted.map(isUntrustedWorktree)) };
	} else {
		await writeStatus(...status);
		result = { ok: true };
	}
} catch (error) {
	result = { code: error.code ?? String(error) };
}
console.log(JSON.stringify(result));
