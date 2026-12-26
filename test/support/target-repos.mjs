import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

/** A private directory for this test file. Git and gh see only configuration below it, and Git may use local files only. */
export const sandbox = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pi-review-")));
after(() => rmSync(sandbox, { recursive: true, force: true }));

for (const key of Object.keys(process.env)) if (/^(GIT|GH|GITHUB)_/.test(key)) delete process.env[key];
Object.assign(process.env, {
	HOME: sandbox,
	XDG_CONFIG_HOME: path.join(sandbox, "xdg"),
	GIT_CONFIG_GLOBAL: path.join(sandbox, "gitconfig"),
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_ALLOW_PROTOCOL: "file",
	GH_CONFIG_DIR: path.join(sandbox, "gh"),
});
writeFileSync(
	path.join(sandbox, "gitconfig"),
	"[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n[protocol \"file\"]\n\tallow = always\n",
);

let counter = 0;
/** Return a new directory path whose name has a space and a non-ASCII letter. */
export const newPath = (label) => path.join(sandbox, `${label} é ${counter++}`);

/** Run plain Git, independent of the code under test. */
export const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();

/** Write files below a directory. */
export function write(root, files) {
	for (const [name, content] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		writeFileSync(path.join(root, name), content);
	}
}

/** Commit files and return the commit ID. */
export function commit(root, files, message = "change") {
	write(root, files);
	sh(root, "add", "-A");
	sh(root, "commit", "-q", "--allow-empty", "-m", message);
	return sh(root, "rev-parse", "HEAD");
}

/** Create a repository with one commit on main. */
export function newRepo(label = "repo") {
	const root = newPath(label);
	mkdirSync(root);
	sh(root, "init", "-q");
	commit(root, { "file.txt": "one\n" }, "first");
	return root;
}

/** Write an executable that appends its label to a log file. */
export function tripwire(label) {
	const log = newPath("log");
	const file = path.join(sandbox, `tripwire-${counter++}`);
	writeFileSync(file, `#!/bin/sh\necho ${label} >> "${log}"\n`);
	chmodSync(file, 0o755);
	return { file, log };
}

/**
 * Serve GitHub's REST API to the real gh program through a Unix socket.
 *
 * `routes` maps "host/path?query" to a body, to {status} or to {pages}. Any other request gets 404.
 */
export async function fakeGitHub() {
	/** @type {Map<string, unknown>} */
	const routes = new Map();
	/** @type {string[]} */
	const requests = [];
	const socket = path.join(sandbox, "gh.sock");
	const server = http.createServer((request, response) => {
		const url = new URL(request.url ?? "/", `https://${request.headers.host}`);
		const page = Number(url.searchParams.get("page") ?? 1);
		url.searchParams.delete("page");
		const key = url.host.replace(/^api\./, "") + url.pathname + url.search;
		requests.push(`${request.method} ${key}`);
		response.setHeader("content-type", "application/json; charset=utf-8");
		const route = /** @type {any} */ (routes.get(key) ?? { status: 404 });
		if (route.status) {
			response.statusCode = route.status;
			response.end(JSON.stringify({ message: "failure" }));
			return;
		}
		if (route.pages) {
			if (page < route.pages.length) {
				url.searchParams.set("page", String(page + 1));
				response.setHeader("link", `<${url}>; rel="next"`);
			}
			response.end(JSON.stringify(route.pages[page - 1]));
			return;
		}
		response.end(JSON.stringify(route));
	});
	await new Promise((resolve) => server.listen(socket, () => resolve(undefined)));
	after(() => server.close());
	write(path.join(sandbox, "gh"), { "config.yml": `version: "1"\nhttp_unix_socket: ${socket}\n` });
	process.env.GH_TOKEN = "not-a-real-token";
	return { routes, requests };
}
