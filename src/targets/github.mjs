import { isOid, listRemotes } from "./git.mjs";
import { run, TargetError } from "./process.mjs";

const REQUEST_TIMEOUT_MS = 60_000;
const PAGINATED_TIMEOUT_MS = 5 * 60_000;

const HOST = String.raw`[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+`;
const OWNER = "[a-z0-9][a-z0-9_-]*";
const NAME = String.raw`(?!\.{1,2}(?:/|$))[a-z0-9._-]+`;
const REFERENCE_URL = new RegExp(`^(?:https://)?(${HOST})/(${OWNER})/(${NAME})/(pull|issues)/([1-9][0-9]*)/?$`, "i");
const REPOSITORY = new RegExp(`^(?:(${HOST})/)?(${OWNER})/(${NAME})$`, "i");

/** @typedef {{host: string, owner: string, name: string}} Repository */

const canonicalHost = (host) => host.toLowerCase().replace(/^(?:www|ssh)\.github\.com$/, "github.com");
const fullName = ({ owner, name }) => `${owner}/${name}`;

/** Render a repository as host/owner/name. */
export const formatRepository = (repo) => `${repo.host}/${fullName(repo)}`;
const sameRepository = (a, b) => formatRepository(a).toLowerCase() === formatRepository(b).toLowerCase();

function safeNumber(text) {
	const number = Number(text);
	if (!Number.isSafeInteger(number)) {
		throw new TargetError("INVALID_REFERENCE", "The number is too large.");
	}
	return number;
}

/**
 * Parse one issue or pull request reference.
 *
 * @param {"issue" | "pr"} kind - Expected object kind.
 * @param {unknown} ref - A positive number with an optional leading #, or a GitHub URL.
 * @returns {{number: number, repo?: Repository}} The number, and the repository that a URL names.
 */
export function parseReference(kind, ref) {
	const text = typeof ref === "string" ? ref.trim() : "";
	const label = kind === "pr" ? "pull request" : "issue";
	const plain = /^#?([1-9][0-9]*)$/.exec(text);
	if (plain) {
		return { number: safeNumber(plain[1]) };
	}
	const url = REFERENCE_URL.exec(text);
	if (!url) {
		throw new TargetError(
			"INVALID_REFERENCE",
			`Enter one ${label} number or its GitHub URL, such as https://github.com/owner/repo/${kind === "pr" ? "pull" : "issues"}/42, without anything after the number.`,
		);
	}
	const [, host, owner, name, type, number] = url;
	if ((type.toLowerCase() === "pull") !== (kind === "pr")) {
		throw new TargetError("KIND_MISMATCH", `This URL is not ${kind === "pr" ? "a pull request" : "an issue"} URL.`);
	}
	return { number: safeNumber(number), repo: { host: canonicalHost(host), owner, name } };
}

function parseRepository(text) {
	const match = typeof text === "string" ? REPOSITORY.exec(text.trim().replace(/\.git$/i, "")) : null;
	if (!match) {
		throw new TargetError("INVALID_REPOSITORY", "Enter the repository as host/owner/name or owner/name.");
	}
	return { host: canonicalHost(match[1] ?? "github.com"), owner: match[2], name: match[3] };
}

/** Read host, owner and name from a remote URL, or null when it does not have GitHub's form. */
export function parseRemoteUrl(url) {
	const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(url);
	const standard = /^(https?|ssh|git|git\+ssh):\/\/(?:[^@/\s]*@)?([^/:\s]+)(:\d+)?\/(.+)$/i.exec(url);
	// gh cannot address an HTTP host with a port, so such a remote is not usable as a GitHub host.
	if (standard?.[3] && /^http/i.test(standard[1])) {
		return null;
	}
	const [host, repoPath] = standard ? [standard[2], standard[4]] : scp ? [scp[1], scp[2]] : ["", ""];
	const match = REPOSITORY.exec(`${host}/${repoPath.replace(/\/$/, "").replace(/\.git$/i, "")}`);
	return match?.[1] ? { host: canonicalHost(match[1]), owner: match[2], name: match[3] } : null;
}

function ghEnv() {
	/** @type {NodeJS.ProcessEnv} */
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!/^(GH_(REPO|HOST|DEBUG|FORCE_TTY)|DEBUG|CLICOLOR_FORCE)$/.test(key)) {
			env[key] = value;
		}
	}
	return {
		...env,
		GH_PROMPT_DISABLED: "1",
		GH_NO_UPDATE_NOTIFIER: "1",
		GH_SPINNER_DISABLED: "1",
		GH_TELEMETRY: "0",
		GH_PAGER: "cat",
		NO_COLOR: "1",
	};
}

const gh = (cwd, args, timeoutMs) => run("gh", args, { cwd, env: ghEnv(), timeoutMs });

function ghFailure({ exitCode, stderr }, what) {
	const status = Number(/\(HTTP (\d{3})\)/.exec(stderr)?.[1]);
	if (exitCode === 4 || status === 401) {
		return new TargetError("GITHUB_AUTH", "GitHub CLI is not signed in for this host. Run gh auth login.");
	}
	if (status === 404 || status === 410) {
		return new TargetError("NOT_FOUND", `GitHub has no ${what}, or your account cannot read it.`);
	}
	if (status === 403 || status === 429) {
		return new TargetError("GITHUB_REFUSED", `GitHub refused to return ${what}: missing access or a rate limit.`);
	}
	if (/unknown flag/.test(stderr)) {
		return new TargetError("GH_TOO_OLD", "GitHub CLI 2.48 or newer is required.");
	}
	return new TargetError(
		"GITHUB_UNAVAILABLE",
		`GitHub CLI could not read ${what}${status ? ` (HTTP ${status})` : ""}.`,
	);
}

const badResponse = (what) => new TargetError("GITHUB_UNEXPECTED", `GitHub returned unexpected data for ${what}.`);

async function api(cwd, repo, endpoint, what, { paginate = false } = {}) {
	const args = ["api", "--hostname", repo.host, "--method", "GET", ...(paginate ? ["--paginate", "--slurp"] : [])];
	const url = `repos/${fullName(repo)}${endpoint}`;
	const result = await gh(cwd, [...args, url], paginate ? PAGINATED_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
	if (result.exitCode !== 0) {
		throw ghFailure(result, what);
	}
	let data;
	try {
		data = JSON.parse(result.stdout.toString("utf8"));
	} catch {
		throw badResponse(what);
	}
	if (!paginate) {
		if (data === null || typeof data !== "object" || Array.isArray(data)) {
			throw badResponse(what);
		}
		return data;
	}
	if (!Array.isArray(data) || !data.every(Array.isArray)) {
		throw badResponse(what);
	}
	return data.flat();
}

// gh sends an enterprise token to any host it is told to contact, so only known hosts may reach `gh api`.
async function isGitHubHost(cwd, host) {
	if (host === "github.com") {
		return true;
	}
	return (await gh(cwd, ["auth", "status", "--hostname", host], REQUEST_TIMEOUT_MS)).exitCode === 0;
}

async function repositoryInfo(cwd, repo) {
	const what = `repository ${formatRepository(repo)}`;
	const data = await api(cwd, repo, "", what);
	const match = REPOSITORY.exec(String(data.full_name));
	if (!match || match[1] || typeof data.default_branch !== "string") {
		throw badResponse(what);
	}
	const network = data.source?.full_name ?? data.parent?.full_name ?? data.full_name;
	return {
		repo: { host: repo.host, owner: match[2], name: match[3] },
		defaultBranch: data.default_branch,
		parent: data.fork ? data.parent?.full_name : undefined,
		network: String(network).toLowerCase(),
	};
}

/**
 * Choose the one GitHub repository that a request means, or refuse.
 *
 * @param {string} cwd - Repository directory.
 * @param {{explicit?: string, url?: Repository}} choice - The user's explicit repository and the one named by a URL.
 * @returns {Promise<{repo: Repository, defaultBranch: string, remote?: string, remoteUrl?: string, notices: string[]}>} The
 *   verified repository, with its remote and the URL that Git contacts for it.
 */
export async function resolveRepository(cwd, { explicit, url }) {
	const selected = explicit === undefined ? undefined : parseRepository(explicit);
	if (selected && url && !sameRepository(selected, url)) {
		throw new TargetError("REPO_MISMATCH", "The URL and the selected repository differ.");
	}
	const candidates = [];
	const hosts = new Map([["github.com", true]]);
	for (const remote of await listRemotes(cwd)) {
		// insteadOf can point a GitHub remote at a mirror. The configured URL then still names the repository.
		const repo = parseRemoteUrl(remote.urls[0]) ?? parseRemoteUrl(remote.urls[1]);
		if (!repo) {
			continue;
		}
		if (!hosts.has(repo.host)) {
			hosts.set(repo.host, await isGitHubHost(cwd, repo.host));
		}
		if (hosts.get(repo.host)) {
			candidates.push({ remote: remote.name, remoteUrl: remote.urls[0], repo, ghResolved: remote.ghResolved });
		}
	}
	const finish = (info, notices = []) => {
		const match = candidates.find(
			({ repo }) => sameRepository(repo, info.requested) || sameRepository(repo, info.repo),
		);
		const { repo, defaultBranch } = info;
		return { repo, defaultBranch, remote: match?.remote, remoteUrl: match?.remoteUrl, notices };
	};
	const lookUp = async (repo) => ({ ...(await repositoryInfo(cwd, repo)), requested: repo });

	const wanted = selected ?? url;
	if (!wanted) {
		return finish(await defaultRepository(candidates, lookUp));
	}

	if (candidates.length === 0) {
		if (!selected) {
			throw new TargetError(
				"REPO_UNVERIFIED",
				"No remote of this repository is on GitHub. Select the repository explicitly.",
			);
		}
		if (!(await isGitHubHost(cwd, selected.host))) {
			throw new TargetError("GITHUB_AUTH", "GitHub CLI is not signed in for this host. Run gh auth login.");
		}
		return finish(await lookUp(selected), ["No remote of this checkout confirms the selected repository."]);
	}
	const sameHost = candidates.filter(({ repo }) => repo.host === wanted.host);
	const mismatch = new TargetError(
		"REPO_MISMATCH",
		`${formatRepository(wanted)} is not a repository or fork network of this checkout.`,
	);
	if (sameHost.length === 0) {
		throw mismatch;
	}
	const info = await lookUp(wanted);
	if (finish(info).remote) {
		return finish(info);
	}
	for (const { repo } of sameHost) {
		const related = await lookUp(repo).catch((error) => {
			if (error.code === "NOT_FOUND") {
				return null;
			}
			throw error;
		});
		if (related && (sameRepository(related.repo, info.repo) || related.network === info.network)) {
			return finish(info);
		}
	}
	throw mismatch;
}

async function defaultRepository(candidates, lookUp) {
	// `gh repo set-default` stores the user's choice in this key.
	const chosen = candidates
		.filter(({ ghResolved }) => ghResolved)
		.map(({ repo, ghResolved }) =>
			ghResolved === "base" ? repo : { ...parseRepository(ghResolved), host: repo.host },
		);
	const options = chosen.length > 0 ? chosen : candidates.map(({ repo }) => repo);
	const unique = [...new Map(options.map((repo) => [formatRepository(repo).toLowerCase(), repo])).values()];
	if (unique.length === 0) {
		throw new TargetError(
			"NO_GITHUB_REMOTE",
			"No remote of this repository is on a GitHub host that gh knows. Select the repository explicitly.",
		);
	}
	const ambiguous = (names) =>
		new TargetError(
			"AMBIGUOUS_REPO",
			`This checkout can mean ${names.join(" or ")}. Select the repository explicitly or run gh repo set-default.`,
		);
	if (unique.length > 1) {
		throw ambiguous(unique.map(formatRepository));
	}
	const info = await lookUp(unique[0]);
	if (chosen.length === 0 && info.parent) {
		throw ambiguous([formatRepository(info.repo), `${info.repo.host}/${info.parent}`]);
	}
	return info;
}

const controlCharacters = /[\0-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
/** Make remote text safe to show on one line. */
const oneLine = (text) =>
	String(text ?? "")
		.replaceAll(/[\t\n]/g, " ")
		.replaceAll(controlCharacters, " ")
		.trim();

/** Prefix every line, so that remote text cannot imitate the attribution lines around it. */
function quote(text) {
	const lines = String(text ?? "")
		.replaceAll(/\r\n?|[\v\f\u0085\u2028\u2029]/g, "\n")
		.replaceAll(controlCharacters, "")
		.split("\n");
	return lines.map((line) => `> ${line}`).join("\n");
}

const isInRepository = (data, repo, type) =>
	String(data.html_url).toLowerCase() === `https://${formatRepository(repo)}/${type}/${data.number}`.toLowerCase();

/** Read and check one pull request. */
export async function readPullRequest(cwd, repo, number) {
	const what = `pull request #${number}`;
	const data = await api(cwd, repo, `/pulls/${number}`, what).catch(async (error) => {
		if (error.code !== "NOT_FOUND") {
			throw error;
		}
		await api(cwd, repo, `/issues/${number}`, what);
		throw new TargetError("KIND_MISMATCH", `#${number} is an issue, not a pull request.`);
	});
	if (data.number !== number || !isOid(data.head?.sha) || !isOid(data.base?.sha) || typeof data.base.ref !== "string") {
		throw badResponse(what);
	}
	if (!isInRepository(data, repo, "pull")) {
		throw new TargetError("REPO_MISMATCH", `#${number} belongs to another repository.`);
	}
	return {
		title: oneLine(data.title),
		body: quote(data.body),
		url: data.html_url,
		state: data.merged === true ? "merged" : data.state === "open" ? "open" : "closed",
		draft: data.draft === true,
		source: oneLine(data.head.label ?? data.head.ref),
		head: data.head.sha,
		baseBranch: data.base.ref,
		reportedBase: data.base.sha,
	};
}

/** Read and check one issue with its comments and linked issues and pull requests. */
export async function readIssue(cwd, repo, number) {
	const what = `issue #${number}`;
	const data = await api(cwd, repo, `/issues/${number}`, what);
	if (data.number !== number) {
		throw badResponse(what);
	}
	if (data.pull_request) {
		throw new TargetError("KIND_MISMATCH", `#${number} is a pull request, not an issue.`);
	}
	if (!isInRepository(data, repo, "issues")) {
		throw new TargetError("REPO_MISMATCH", `#${number} was moved to another repository.`);
	}

	const by = (item) =>
		`@${oneLine(item.user?.login ?? "ghost")} (${oneLine(item.author_association)}) on ${oneLine(item.created_at)}`;
	const sections = [`Issue #${number} (${oneLine(data.state)}) by ${by(data)}\n${data.html_url}\n${quote(data.body)}`];
	let comments = 0;
	for (const event of await api(cwd, repo, `/issues/${number}/timeline?per_page=100`, `the discussion of ${what}`, {
		paginate: true,
	})) {
		if (event.event === "commented") {
			comments += 1;
			sections.push(`Comment by ${by(event)}\n${oneLine(event.html_url)}\n${quote(event.body)}`);
		}
		const linked = event.event === "cross-referenced" ? event.source?.issue : undefined;
		const linkedRepo = linked?.repository?.full_name;
		// Your account may see a link from a private repository that the readers of this issue cannot see.
		if (linked && (linkedRepo === fullName(repo) || linked.repository?.private === false)) {
			const type = linked.pull_request ? "pull request" : "issue";
			sections.push(
				`Mentioned by ${type} ${oneLine(linkedRepo)}#${linked.number} (${oneLine(linked.state)})\n${oneLine(linked.html_url)}\n${quote(oneLine(linked.title))}`,
			);
		}
		if (event.event === "closed" && isOid(event.commit_id)) {
			sections.push(`Closed by commit ${event.commit_id}`);
		}
	}
	return {
		title: oneLine(data.title),
		body: sections.join("\n\n"),
		url: data.html_url,
		state: data.state === "open" ? "open" : "closed",
		notices: comments < data.comments ? [`GitHub returned ${comments} of ${data.comments} comments.`] : [],
	};
}

/** List all open pull requests or issues, each once. */
export async function listOpen(cwd, repo, kind) {
	const isPr = kind === "pr";
	const items = await api(
		cwd,
		repo,
		`/${isPr ? "pulls" : "issues"}?state=open&per_page=100`,
		isPr ? "the pull requests" : "the issues",
		{ paginate: true },
	);
	const listed = new Map();
	// The issues endpoint also returns pull requests. A list that changes between pages can repeat an item.
	for (const item of items) {
		if (!Number.isSafeInteger(item.number)) {
			throw badResponse("the list");
		}
		if (!isPr && item.pull_request) {
			continue;
		}
		listed.set(item.number, {
			ref: String(item.number),
			title: oneLine(item.title),
			url: oneLine(item.html_url),
			author: oneLine(item.user?.login ?? "ghost"),
			updatedAt: oneLine(item.updated_at),
			labels: (item.labels ?? []).map((label) => oneLine(label.name)),
			...(isPr
				? { draft: item.draft === true, source: oneLine(item.head?.label), base: oneLine(item.base?.ref) }
				: null),
		});
	}
	return [...listed.values()];
}
