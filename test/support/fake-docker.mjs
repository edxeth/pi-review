import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { newPath } from "./target-repos.mjs";

export const imageId = "sha256:" + "ab".repeat(32);

// Follows the documented CLI for the few commands in use. "start" unpacks the copied files and runs the command.
const program = String.raw`
const fs = require("node:fs"), path = require("node:path"), { spawnSync, spawn } = require("node:child_process");
const home = path.dirname(__filename), args = process.argv.slice(2);
const control = JSON.parse(fs.readFileSync(path.join(home, "control.json"), "utf8"));
fs.appendFileSync(path.join(home, "calls.jsonl"), JSON.stringify({ args, env: process.env }) + "\n");
const fileOf = (name) => path.join(home, "containers", name);
const load = (name) => { try { return JSON.parse(fs.readFileSync(fileOf(name), "utf8")); } catch { process.exit(1); } };
const save = (name, value) => fs.writeFileSync(fileOf(name), JSON.stringify(value));
const flag = (name) => args[args.indexOf(name) + 1];
if (args[0] === "image") {
	console.log(control.images.map((image) => image.id + "\t" + image.name).join("\n"));
} else if (args[0] === "create") {
	const image = args.findIndex((arg) => /^sha256:/.test(arg));
	const bytes = Number(flag("--memory"));
	save(flag("--name"), {
		argv: args.slice(image + 4),
		HostConfig: { NetworkMode: flag("--network"), Privileged: false, ReadonlyRootfs: args.includes("--read-only"),
			CapDrop: [flag("--cap-drop")], Memory: bytes, NanoCpus: Number(flag("--cpus")) * 1e9,
			PidsLimit: Number(flag("--pids-limit")), Binds: null, ...control.host },
		Config: { User: flag("--user") },
		Mounts: [{ Type: "volume", Destination: "/source" }, ...(control.mounts ?? [])],
		State: { Running: false, ExitCode: 0, OOMKilled: false, StartedAt: "0001-01-01T00:00:00Z" },
	});
} else if (args[1] === "inspect") {
	console.log(JSON.stringify([load(args[2])]));
} else if (args[0] === "cp") {
	fs.writeFileSync(path.join(home, "source.tar"), fs.readFileSync(0));
} else if (args[0] === "start") {
	// docker start only accepts the attach option here, not docker run's signal proxy flag.
	if (args.length !== 3 || !["--attach","-a"].includes(args[1])) process.exit(125);
	const name = args.at(-1), container = load(name);
	if (control.start === "refused") process.exit(127);
	container.State = { ...container.State, Running: true, StartedAt: "2026-01-02T03:04:05Z" };
	save(name, container);
	if (control.start === "hang") { console.log("waiting"); setInterval(() => {}, 1000); }
	else if (control.start === "flood") { const more = () => { while (process.stdout.write("x".repeat(65536))); process.stdout.once("drain", more); }; more(); }
	else {
		const work = path.join(home, "work");
		fs.rmSync(work, { recursive: true, force: true });
		fs.mkdirSync(work);
		if (spawnSync("tar", ["-xf", path.join(home, "source.tar"), "-C", work]).status !== 0) process.exit(9);
		const [file, ...rest] = container.argv;
		const { status } = spawnSync(file, rest, { cwd: work, stdio: "inherit" });
		save(name, { ...container, State: { ...container.State, Running: false, ExitCode: status } });
		process.exit(status);
	}
} else if (args[0] === "rm") {
	if (control.rm === "fails") process.exit(1);
	fs.rmSync(fileOf(args.at(-1)), { force: true });
} else if (args[1] === "ls") {
	const name = args.at(-1).slice("name=".length);
	for (const file of fs.readdirSync(path.join(home, "containers"))) if (file.includes(name)) console.log(file);
} else process.exit(64);
`;

/** Create a Docker CLI that never contacts a daemon, and the socket that it is told to use. */
export async function fakeDocker(t, control = {}) {
	const home = newPath("docker").replaceAll(" ", "-");
	mkdirSync(path.join(home, "containers"), { recursive: true });
	const executable = path.join(home, "docker");
	writeFileSync(executable, "#!" + process.execPath + "\n" + program);
	chmodSync(executable, 0o755);
	const socket = path.join(home, "s");
	const server = net.createServer();
	await new Promise((resolve) => {
		server.listen(socket, () => resolve(undefined));
	});
	t.after(() => server.close());
	const set = (value) =>
		writeFileSync(
			path.join(home, "control.json"),
			JSON.stringify({ images: [{ id: imageId, name: "fixture:1" }], ...value }),
		);
	set(control);
	const log = path.join(home, "calls.jsonl");
	return {
		location: { executable, socket },
		set,
		// A test can read while a call is being written: only a line with its line break is complete.
		calls: () =>
			existsSync(log)
				? readFileSync(log, "utf8")
						.split("\n")
						.slice(0, -1)
						.map((line) => JSON.parse(line))
				: [],
		containers: () => readdirSync(path.join(home, "containers")),
	};
}
