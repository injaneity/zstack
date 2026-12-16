import { execFileSync } from "node:child_process";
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

function pushRepo(dir: string, remote: string | undefined): string | undefined {
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }).trim();
	try {
		let name = remote;
		if (name === undefined) {
			try {
				name = git("rev-parse", "--symbolic-full-name", "@{push}").split("/")[2];
			} catch {
				name = "origin";
			}
		}
		const url = git("remote", "get-url", "--push", name);
		const m = url.match(/github\.com[:/]+([^/\s]+)\/([^/\s]+?)(\.git)?\/?$/i);
		return m ? `${m[1]}/${m[2]}`.toLowerCase() : "";
	} catch {
		return undefined;
	}
}

const QUEUE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../queue.py");
const dump = () => execFileSync("python3", ["-I", QUEUE, "dump"], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"] });
function config(): { merge: { hold_label: string; review_label: string; preapproved_labels: string[] }; host: { repos: string[]; roots: string[] } } | null {
	try {
		return JSON.parse(dump());
	} catch {
		return null;
	}
}
const owned = mergeOwned(dump);
const machine = config()?.host;
const mine = machine ? new Set(machine.repos.map((r) => r.toLowerCase())) : null;

export function local(dir: string | undefined): boolean {
	if (!mine || dir === undefined) return true;
	const named = process.env.ZSTACK_REPO?.toLowerCase();
	if (named) return mine.has(named);
	const at = originRepo(dir);
	return typeof at === "string" && mine.has(at);
}
const queueFile = (file: string, cwd: string | undefined) =>
	!machine || machine.roots.some((root) => path.resolve(cwd ?? ".", home(file)).startsWith(path.resolve(home(root)) + path.sep));
const labels = ((m) => (m ? [m.hold_label, m.review_label, ...m.preapproved_labels] : null))(config()?.merge);
function readonly(): boolean | undefined {
	const threads = [process.env[THREAD_VAR], process.env[PARENT_THREAD_VAR]].filter(Boolean);
	if (!threads.length) return false;
	const here = config()?.host.repos;
	if (!here) return undefined;
	try {
		return here.some((repo) => {
			const q = JSON.parse(execFileSync("python3", [QUEUE, "list"], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ZSTACK_REPO: repo } }));
			return [q.running, q.waiting].some((part: Record<string, { thread: string; readonly: boolean }>) => Object.values(part).some((v) => threads.includes(v.thread) && v.readonly));
		});
	} catch {
		return undefined;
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

export function release(cwd?: string): void {
	if (!local(cwd)) return;
	try {
		execFileSync("python3", [QUEUE, "release"], { timeout: 60000, stdio: "ignore" });
	} catch {}
}

const host: Host = { gate, labels, readonly, repoAt: originRepo, pushRepo, readText, get ghRepo() { return process.env.GH_REPO || undefined; }, thread: process.env[THREAD_VAR] || undefined };

const ROLES: Record<string, string> = { research: "explorer", design: "designer", review: "verifier" };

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
	if (!local(cwd)) return undefined;
	if (tool === "Agent" || tool === "Task") {
		const type = String(input.subagent_type ?? "");
		const role = type.replace(/^zstack:/, "");
		return type.startsWith("zstack:") || Object.values(ROLES).includes(type)
			? `blocked: the ${role} runs on its own model, not as a subagent of this one. Start it with the delegate tool, on the model \`queue.py seat ${role}\` prints.`
			: undefined;
	}
	const agent = ROLES[String(input.role ?? "")];
	if (!agent) return undefined;
	let seats: Target[];
	try {
		const targets: Record<string, Target> = JSON.parse(execFileSync("python3", ["-I", QUEUE, "targets"], { encoding: "utf8", timeout: 10000 }));
		seats = Object.entries(targets).filter(([key]) => key.split(":")[0] === agent).map(([, target]) => target);
	} catch {
		return `blocked: the config could not be read, so the ${agent}'s model is unknown.`;
	}
	const target = input.target ?? {};
	if (!seats.some((seat) => seat.model === target.model))
		return `blocked: the ${agent} runs on ${seats.map((x) => x.model).join(" or ")}, not ${typeof target.model === "string" ? target.model : "the model this thread runs on"}. Pass it as target.model.`;
	if (!seats.some((seat) => matchesSeat(seat, target)))
		return `blocked: use the complete ${agent} target from queue.py targets, including its provider and configured effort.`;
	return input.mode === "wait" ? undefined
		: `blocked: start the ${agent} with mode "wait" and a timeout long enough for its work, and wait for its answer inside this turn. When your turn ends, the queue takes your item as finished.`;
}

export function check(tool: "bash" | "write", target: string, cwd: string | undefined): string | undefined {
	return tool === "bash" ? checkBash(target, owned, host, cwd, owned, local) : checkWrite(target, local(cwd) || queueFile(target, cwd));
}
