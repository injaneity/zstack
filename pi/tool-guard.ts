import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { local } from "../hooks/host.ts";

export const GUIDELINES = [
	"Find a tool with `command -v`, `which -a` or `brew --prefix`, or its known install directory. Never `find /`, and never walk a whole home directory to find one.",
	"Run a long build or test in the background with its output in a log, then block on it once: `wait <pid>`, or a loop that exits when the log shows its end marker or the pid is gone. Never `sleep N; tail` a log to see if it is done.",
	"Measure with a fixed, time-bounded matrix (a set number of runs, each under `timeout`), not a long serial loop in the foreground.",
];

const QUEUE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../queue.py");

export function idleSeconds(get: () => string = () => execFileSync("python3", ["-I", QUEUE, "get", "run.idle_min"],
	{ encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"] })): number | undefined {
	try {
		const n = Number(get().trim());
		return Number.isInteger(n) && n > 1 ? (n - 1) * 60 : undefined;
	} catch {
		return undefined;
	}
}

export function boundBash(input: { timeout?: unknown }, seconds: number | undefined): void {
	if (seconds && (typeof input.timeout !== "number" || !(input.timeout > 0))) input.timeout = seconds;
}

export default function (pi: ExtensionAPI) {
	const seconds = idleSeconds();
	pi.on("before_agent_start", (event, ctx) => {
		if (!local(ctx.cwd)) return;
		const rules = event.systemPromptOptions.promptGuidelines;
		for (const g of GUIDELINES) if (!rules.includes(g)) rules.push(g);
	});
	pi.on("tool_call", (event, ctx) => {
		if (event.toolName === "bash" && local(ctx.cwd)) boundBash(event.input as { timeout?: unknown }, seconds);
	});
}
