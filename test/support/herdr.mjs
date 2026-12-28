// Stand-in for hc and herdr-app: the first argument says which. HERDR_STATE names a file with the window and the behavior:
//   terminals  what hc knows: address, labels, and the screen, which must never be repeated
//   spaces     IDs of the spaces in the window
//   calls      every call: program, args, cwd and calling terminal
//   lag        how many times ls answers before it shows a new terminal
//   broken     "run", "place" or "rename": the step that goes wrong
import { readFileSync, writeFileSync } from "node:fs";

const file = process.env.HERDR_STATE;
const state = JSON.parse(readFileSync(file, "utf8"));
const [program, ...args] = process.argv.slice(2);
state.calls.push({ program, args, cwd: process.cwd(), caller: process.env.HC_TERMINAL_ID });

/** As the window does: a terminal is shown in the space and tab that its labels name, and only there. */
function window() {
	const shown = state.terminals.filter((terminal) => (terminal.hiddenFor ?? 0) <= 0);
	for (const terminal of state.terminals) {
		terminal.hiddenFor = (terminal.hiddenFor ?? 0) - 1;
	}
	const tabsOf = (space) => {
		const inside = shown.filter(({ labels }) => labels["herdr.space"] === space);
		return [...new Set(inside.map(({ labels }) => labels["herdr.tab"]))].map((id) => ({
			id,
			name: "SECRET title",
			terminals: inside
				.filter(({ labels }) => labels["herdr.tab"] === id)
				.map(({ address }) => ({ terminal: address, pane: "p-" + address, sub_agents: [] })),
		}));
	};
	return { spaces: state.spaces.map((id) => ({ id, tabs: tabsOf(id) })) };
}

function start() {
	if (state.broken === "run") {
		return undefined;
	}
	const options = args.slice(0, args.indexOf("--"));
	const labels = options.filter((_arg, index) => options[index - 1] === "--label").map((label) => label.split("="));
	const terminal = {
		address: "t" + (100 + state.terminals.length),
		labels: state.broken === "place" ? {} : Object.fromEntries(labels),
		screen: "SECRET screen",
		hiddenFor: state.lag,
	};
	state.terminals.push(terminal);
	return terminal;
}

const commands = {
	"hc get": () => state.terminals.find(({ address }) => address === args[1]),
	"hc run": start,
	"herdr-app ls": window,
	"herdr-app do": () => (state.broken === "rename" ? undefined : {}),
};
const answer = commands[program + " " + args[0]]();
writeFileSync(file, JSON.stringify(state));
if (answer === undefined) {
	console.error("SECRET diagnostic");
	process.exit(1);
}
console.log(JSON.stringify(answer));
