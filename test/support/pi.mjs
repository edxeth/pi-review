import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { until } from "./held-git.mjs";

const pi = fileURLToPath(
	new URL("../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", import.meta.url),
);
const extension = fileURLToPath(new URL("../../review.ts", import.meta.url));
const provider = fileURLToPath(new URL("./offline-model.mjs", import.meta.url));

/** The model of offline-model.mjs, as the test sees it. */
export async function offlineModel(directory) {
	await mkdir(directory);
	let answered = 0;
	const requests = async () => (await readdir(directory)).filter((name) => name.startsWith("request-")).length;
	return {
		directory,
		/** How many requests the model got, also those without an answer. */
		requests,
		/** Wait for the next request, answer it, and return it. */
		async answer(reply) {
			const request = await this.next();
			answered += 1;
			await writeFile(join(directory, "draft-reply.json"), JSON.stringify(reply));
			await rename(join(directory, "draft-reply.json"), join(directory, `reply-${answered}.json`));
			return request;
		},
		/** Wait for the next request without answering it. */
		async next() {
			const file = join(directory, `request-${answered + 1}.json`);
			await until(() => existsSync(file), "a request to the model");
			return JSON.parse(await readFile(file, "utf8"));
		},
		/** The open request was stopped, so it gets no answer. */
		skip: () => (answered += 1),
	};
}

/** Run the real Pi for a launch, without a terminal and without a network. Its own model is offline/default. */
export function runPi(t, launch, model, { models = ["default", "reviewer"] } = {}) {
	const args = ["--mode", "rpc", "--offline", "--model", "offline/default", "--thinking", "low"];
	const { PATH, HOME, PI_CODING_AGENT_DIR } = process.env;
	const child = spawn(process.execPath, [pi, ...args, "-e", extension, "-e", provider, ...launch.argv], {
		cwd: launch.cwd,
		env: {
			PATH,
			HOME,
			PI_CODING_AGENT_DIR,
			GIT_CONFIG_NOSYSTEM: "1",
			OFFLINE_MODEL_DIR: model.directory,
			OFFLINE_MODELS: models.join(","),
		},
		stdio: ["pipe", "pipe", "inherit"],
	});
	t.after(() => child.kill("SIGKILL"));
	const exited = once(child, "exit");
	const questions = [];
	const answers = new Map();
	createInterface({ input: child.stdout }).on("line", (line) => {
		const event = JSON.parse(line);
		if (event.method === "confirm") {
			questions.push(event.id);
		}
		answers.get(event.type === "response" && event.id)?.(event);
	});
	let count = 0;
	return {
		child,
		exited,
		/** Say yes to the open question. */
		confirm: () =>
			child.stdin.write(
				JSON.stringify({ type: "extension_ui_response", id: questions.shift(), confirmed: true }) + "\n",
			),
		/** Send an RPC command and return its data. */
		async send(type, fields) {
			const id = String((count += 1));
			const answer = new Promise((resolve) => {
				answers.set(id, resolve);
			});
			child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
			const { success, error, data } = await answer;
			assert.ok(success, error);
			return data;
		},
	};
}
