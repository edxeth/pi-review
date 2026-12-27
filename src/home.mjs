import { homedir } from "node:os";

/** The home directory that HOME names now. Bun's `homedir` keeps the value from startup; Node's follows changes. */
export function home() {
	return process.env.HOME || homedir();
}
