import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { checkBash, checkWrite, type Host, mergeOwned, PARENT_THREAD_VAR, THREAD_VAR } from "./rules.ts";

const home = (p: string) => p.replace(/^~(?=\/|$)/, os.homedir());
const stat = (p: string) => fs.statSync(home(p), { throwIfNoEntry: false });

function originRepo(dir: string): string | null | undefined {
	if (!stat(dir)?.isDirectory()) return undefined;
	try {
		const url = execFileSync("git", ["-C", dir, "remote", "get-url", "origin"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }).trim();
		return url.match(/github\.com[:/]([^/]+\/[^/]+?)(\.git)?$/)?.[1].toLowerCase();
	} catch (e) {
		return /not a git repository/.test(String((e as { stderr?: unknown }).stderr)) ? null : undefined;
	}
}

const QUEUE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../queue.py");

function scope(dir: string | undefined): { active: false } | { active: true; repo?: string } {
	const cwd = dir === undefined ? undefined : stat(dir)?.isDirectory() ? home(dir) : os.tmpdir();
	const r = spawnSync("python3", ["-I", QUEUE, "here", "--hook", "guard"], { encoding: "utf8", timeout: 10000, cwd });
	if (r.status === 4) return { active: false };
	if (r.status === 0) return { active: true, repo: r.stdout.trim() || undefined };
	return { active: true };
}

function dumpFor(repo?: string): () => string {
	const env = repo ? { ...process.env, ZSTACK_REPO: repo } : process.env;
	return () => execFileSync("python3", ["-I", QUEUE, "dump"], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"], env });
}

function configFor(dump: () => string): { merge: { hold_label: string; review_label: string; preapproved_labels: string[] }; host: { repos: string[] } } | null {
	try {
		return JSON.parse(dump());
	} catch {
		return null;
	}
}

function readText(file: string, dir: string | undefined): string | undefined {
	try {
		return fs.readFileSync(path.resolve(dir ?? ".", home(file)), "utf8");
	} catch {
		return undefined;
	}
}

function gate(repo: string, pr: number, head: string): string | undefined {
	try {
		execFileSync("python3", [QUEUE, "gate", String(pr), head], { encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ZSTACK_REPO: repo } });
		return undefined;
	} catch (e) {
		return String((e as { stderr?: unknown }).stderr || "queue: the gate could not be read").trim();
	}
}

function makeHost(cfg: ReturnType<typeof configFor>): Host {
	const labels = ((m) => (m ? [m.hold_label, m.review_label, ...m.preapproved_labels] : null))(cfg?.merge);
	const readonly = (): boolean | undefined => {
		const threads = [process.env[THREAD_VAR], process.env[PARENT_THREAD_VAR]].filter(Boolean);
		if (!threads.length) return false;
		const here = cfg?.host.repos;
		if (!here) return undefined;
		try {
			return here.some((repo) => {
				const q = JSON.parse(execFileSync("python3", [QUEUE, "list"], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ZSTACK_REPO: repo } }));
				return [q.running, q.waiting].some((part: Record<string, { thread: string; readonly: boolean }>) => Object.values(part).some((v) => threads.includes(v.thread) && v.readonly));
			});
		} catch {
			return undefined;
		}
	};
	return { gate, labels, readonly, repoAt: originRepo, readText, get ghRepo() { return process.env.GH_REPO || undefined; }, thread: process.env[THREAD_VAR] || undefined };
}

const ROLES: Record<string, string> = { design: "designer", implementation: "coding", review: "verifier" };

type Target = { providerInstanceId: string; model: string; options?: Record<string, string> };
type DelegateTarget = { providerInstanceId?: unknown; model?: unknown; options?: unknown };

function matchesSeat(seat: Target, target: DelegateTarget): boolean {
	if (seat.model !== target.model) return false;
	if (target.providerInstanceId !== undefined && target.providerInstanceId !== seat.providerInstanceId) return false;
	if (!seat.options) return true;
	if (target.providerInstanceId !== seat.providerInstanceId) return false;
	const options = target.options;
	return Object.entries(seat.options).every(([id, value]) => {
		if (Array.isArray(options)) {
			const entries = options.filter((entry) => entry?.id === id);
			return entries.length === 1 && entries[0].value === value;
		}
		return (options as Record<string, unknown> | undefined)?.[id] === value;
	});
}

export function checkDelegate(tool: string, input: { subagent_type?: unknown; role?: unknown; mode?: unknown; target?: DelegateTarget }, cwd?: string): string | undefined {
	const at = scope(cwd);
	if (!at.active) return undefined;
	if (tool === "Agent" || tool === "Task") {
		const type = String(input.subagent_type ?? "");
		const role = type.replace(/^zstack:/, "");
		return type.startsWith("zstack:") || Object.values(ROLES).includes(type)
			? `blocked: the ${role} runs on its own model, not as a subagent of this one. Start it with the delegate tool, on the model \`queue.py seat ${role}\` prints.`
			: undefined;
	}
	const agent = ROLES[String(input.role ?? "")];
	if (!agent) return undefined;
	let seat: Target | undefined;
	try {
		const env = at.repo ? { ...process.env, ZSTACK_REPO: at.repo } : process.env;
		const targets: Record<string, Target> = JSON.parse(execFileSync("python3", ["-I", QUEUE, "targets"], { encoding: "utf8", timeout: 10000, env }));
		seat = targets[agent];
	} catch {
		return `blocked: the config could not be read, so the ${agent}'s model is unknown.`;
	}
	if (!seat) return `blocked: the config has no seat for ${agent}.`;
	const target = input.target ?? {};
	if (seat.model !== target.model)
		return `blocked: the ${agent} runs on ${seat.model}, not ${typeof target.model === "string" ? target.model : "the model this thread runs on"}. Pass it as target.model.`;
	if (!matchesSeat(seat, target))
		return `blocked: use the complete ${agent} target from queue.py targets, including its provider and configured effort.`;
	return input.mode === "wait" ? undefined
		: `blocked: start the ${agent} with mode "wait" and a timeout long enough for its work, and wait for its answer inside this turn. When your turn ends, the queue takes your item as finished.`;
}

export function check(tool: "bash" | "write", target: string, cwd: string | undefined): string | undefined {
	const at = scope(cwd);
	if (!at.active) return undefined;
	const dump = dumpFor(at.repo);
	const owned = mergeOwned(dump);
	return tool === "bash" ? checkBash(target, owned, makeHost(configFor(dump)), cwd, owned) : checkWrite(target);
}
