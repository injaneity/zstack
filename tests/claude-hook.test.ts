import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

for (const k of ["ZSTACK_CONFIG", "ZSTACK_MACHINE", "ZSTACK_REPO"]) delete process.env[k];

const root = new URL("..", import.meta.url).pathname;
const hooks = JSON.parse(fs.readFileSync(`${root}hooks/hooks.json`, "utf8")).hooks;
const command = (event: string) => hooks[event][0].hooks[0].command.replaceAll("${CLAUDE_PLUGIN_ROOT}", root.replace(/\/$/, ""));
const repo = spawnSync("python3", ["-I", `${root}queue.py`, "get", "merge.repo"], { encoding: "utf8" }).stdout.trim();

const configured = { ZSTACK_REPO: repo };
const elsewhere = { ZSTACK_REPO: "" };

function guard(call: unknown, env: Record<string, string> = configured) {
	const text = typeof call === "string" ? call : JSON.stringify(call);
	return spawnSync("sh", ["-c", command("PreToolUse")], { input: text, encoding: "utf8", env: { ...process.env, ...env } });
}
const session = (event: string, env: Record<string, string>, i = 0) =>
	spawnSync("sh", ["-c", hooks[event][0].hooks[i].command.replaceAll("${CLAUDE_PLUGIN_ROOT}", root.replace(/\/$/, ""))], { encoding: "utf8", cwd: os.tmpdir(), env: { ...process.env, ...env } });

test("the Claude Code hook refuses what the pi extension refuses, with exit 2 and the reason alone on stderr", () => {
	const merge = guard({ tool_name: "Bash", tool_input: { command: `gh pr merge 12 --repo ${repo}` }, cwd: "/tmp" });
	assert.equal(merge.status, 2);
	assert.match(merge.stderr, /^blocked: `gh pr merge`/);
	assert.equal(merge.stderr.trim().split("\n").length, 1);
	const label = guard({ tool_name: "Bash", tool_input: { command: `gh pr edit 12 --repo ${repo} --remove-label hold` }, cwd: "/tmp" });
	assert.equal(label.status, 2);
	assert.match(label.stderr, /only the owner sets/);
	for (const tool of ["Write", "Edit", "MultiEdit"]) {
		const file = guard({ tool_name: tool, tool_input: { file_path: "/tmp/root/queue.json" }, cwd: "/tmp" });
		assert.equal(file.status, 2, tool);
		assert.match(file.stderr, /the queue's file/);
	}
});

test("an allowed call passes in silence", () => {
	for (const call of [{ tool_name: "Bash", tool_input: { command: "ls" } }, { tool_name: "Write", tool_input: { file_path: "/tmp/x.txt" } }]) {
		const r = guard({ ...call, cwd: "/tmp" });
		assert.equal(r.status, 0);
		assert.equal(r.stdout + r.stderr, "");
	}
});

test("`gh pr ready` is refused whatever the environment says", () => {
	const call = { tool_name: "Bash", tool_input: { command: `gh pr ready 12 --repo ${repo}` }, cwd: "/tmp" };
	assert.equal(guard(call).status, 2);
	assert.equal(guard(call, { ...configured, ONIGIRI_READY_ALLOWED: "1" }).status, 2);
});

test("input the hook cannot read is refused, not waved through", () => {
	assert.equal(guard("not json").status, 2);
});

test("the hook covers every tool that runs a command, writes a file or starts a helper, and session start prints the invariants", () => {
	assert.deepEqual(hooks.PreToolUse[0].matcher.split("|").sort(), ["Agent", "Bash", "Edit", "MultiEdit", "NotebookEdit", "Task", "Write", "mcp__.*__delegate_task"]);
	const rules = session("SessionStart", configured);
	assert.equal(rules.status, 0);
	assert.match(rules.stdout, /^## Invariants/m);
	const warm = session("SessionStart", configured, 1);
	assert.match(hooks.SessionStart[0].hooks[1].command, /queue\.py" warm$/);
	assert.deepEqual([warm.status, warm.stdout], [0, ""]);
});

test("the plugin and the pi package are one version", () => {
	const plugin = JSON.parse(fs.readFileSync(`${root}.claude-plugin/plugin.json`, "utf8"));
	const pkg = JSON.parse(fs.readFileSync(`${root}package.json`, "utf8"));
	assert.equal(plugin.version, pkg.version);
	assert.equal(plugin.name, pkg.name);
});

test("a machine with its own config directory gets its own rules and its own guarded repo", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zstack-config-"));
	try {
		fs.mkdirSync(path.join(dir, "machines"));
		fs.mkdirSync(path.join(dir, "repos", "acme", "widgets"), { recursive: true });
		fs.writeFileSync(path.join(dir, "machines", "default.toml"), fs.readFileSync(`${root}config/machines/default.toml`, "utf8").replaceAll(repo, "acme/widgets"));
		fs.writeFileSync(path.join(dir, "repos", "acme", "widgets", "policy.toml"), fs.readFileSync(`${root}config/repos/${repo}/policy.toml`, "utf8").replaceAll(repo, "acme/widgets"));
		const env = { ZSTACK_CONFIG: dir, ZSTACK_REPO: "acme/widgets" };
		const merge = (r: string) => guard({ tool_name: "Bash", tool_input: { command: `gh pr merge 12 --repo ${r}` }, cwd: "/tmp" }, env);
		assert.equal(merge("acme/widgets").status, 2);
		assert.match(merge("acme/widgets").stderr, /in acme\/widgets/);
		assert.equal(merge(repo).status, 0);
		const rules = session("SessionStart", env);
		assert.match(rules.stdout, /acme\/widgets/);
		assert.doesNotMatch(rules.stdout, new RegExp(repo));
	} finally {
		fs.rmSync(dir, { recursive: true });
	}
});

test("a config directory that is not there refuses every guarded call instead of falling back to the package's", () => {
	for (const where of [configured, elsewhere]) {
		const env = { ...where, ZSTACK_CONFIG: "/nonexistent/zstack-config" };
		assert.equal(guard({ tool_name: "Bash", tool_input: { command: `gh pr merge 12 --repo ${repo}` }, cwd: "/tmp" }, env).status, 2);
		assert.equal(guard({ tool_name: "Bash", tool_input: { command: "git push --force" }, cwd: "/tmp" }, env).status, 2);
		assert.notEqual(session("SessionStart", env).status, 0);
	}
});

test("a helper runs on the model the config gives its role, never as a subagent of the coding model", () => {
	const seat = (role: string) => spawnSync("python3", ["-I", `${root}queue.py`, "seat", role], { encoding: "utf8" }).stdout.trim().split(" ")[1];
	for (const type of ["zstack:verifier", "zstack:explorer", "verifier"]) {
		const r = guard({ tool_name: "Agent", tool_input: { subagent_type: type, prompt: "x" }, cwd: "/tmp" });
		assert.equal(r.status, 2, type);
		assert.match(r.stderr, /runs on its own model/);
	}
	assert.equal(guard({ tool_name: "Agent", tool_input: { subagent_type: "Explore", prompt: "x" }, cwd: "/tmp" }).status, 0);
	const delegate = (role: string, model?: string, mode: string | null = "wait") =>
		guard({ tool_name: "mcp__t3-code__delegate_task", tool_input: { task: "x", role, mode, target: model ? { model } : undefined }, cwd: "/tmp" });
	for (const mode of ["async", null]) {
		const r = delegate("review", seat("verifier"), mode);
		assert.equal(r.status, 2, String(mode));
		assert.match(r.stderr, /with mode "wait"/);
	}
	assert.equal(delegate("implementation", undefined, "async").status, 0);
	assert.equal(delegate("review", seat("verifier")).status, 0);
	assert.equal(delegate("research", seat("explorer")).status, 0);
	const wrong = delegate("review", "some-other-model");
	assert.equal(wrong.status, 2);
	assert.match(wrong.stderr, new RegExp(`the verifier runs on ${seat("verifier")}, not some-other-model`));
	assert.equal(delegate("review").status, 2);
	assert.equal(delegate("implementation").status, 0);
});

test("a delegate must match provider, model and effort on one seat", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	fs.cpSync(path.join(root, "config"), dir, { recursive: true });
	const machine = path.join(dir, "machines/default.toml");
	fs.writeFileSync(machine, fs.readFileSync(machine, "utf8").replace(/designer = \[[^\]]+\]/, `designer = [
		{ provider = "codex", model = "same", effort = "high" },
		{ provider = "claudeAgent", model = "same", effort = "low" },
	]`));
	const run = (providerInstanceId: string, options?: unknown) => guard({
		tool_name: "mcp__t3-code__delegate_task",
		tool_input: { role: "design", mode: "wait", target: { providerInstanceId, model: "same", options } },
	}, { ...configured, ZSTACK_CONFIG: dir, ZSTACK_MACHINE: "default" });
	assert.equal(run("codex", { reasoningEffort: "high" }).status, 0);
	assert.equal(run("claudeAgent", [{ id: "effort", value: "low" }]).status, 0);
	for (const options of [undefined, { reasoningEffort: "low" }, { effort: "low" }, [{ id: "reasoningEffort", value: "high" }, { id: "reasoningEffort", value: "low" }]]) {
		const result = run("codex", options);
		assert.equal(result.status, 2);
		assert.match(result.stderr, /configured effort/);
	}
});

test("outside a repo the machine works on, the session hooks do nothing and the guard keeps only the configured repo's rules", () => {
	const state = spawnSync("python3", ["-I", `${root}queue.py`, "get", "host.root"], { encoding: "utf8" }).stdout.trim();
	for (const [event, i] of [["SessionStart", 0], ["SessionStart", 1], ["Stop", 0], ["StopFailure", 0], ["SessionEnd", 0]] as const) {
		const r = session(event, elsewhere, i);
		assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""], `${event} ${i}`);
	}
	const other = fs.mkdtempSync(path.join(os.tmpdir(), "zstack-other-"));
	spawnSync("git", ["init", "-q", other]);
	spawnSync("git", ["-C", other, "remote", "add", "origin", "git@github.com:other/x.git"]);
	const bash = (command: string) => guard({ tool_name: "Bash", tool_input: { command }, cwd: other }, elsewhere).status;
	assert.equal(bash("git push --force origin main"), 0);
	assert.equal(bash("git push --no-verify"), 0);
	assert.equal(bash(`gh pr merge 12 --repo ${repo}`), 2);
	assert.equal(bash(`gh pr edit 12 --repo ${repo} --remove-label hold`), 2);
	assert.equal(bash(`gh issue close 3 --repo ${repo}`), 2);
	assert.equal(bash(`git push --force https://github.com/${repo}.git main`), 2);
	fs.rmSync(other, { recursive: true });
	const write = (file_path: string) => guard({ tool_name: "Write", tool_input: { file_path }, cwd: "/tmp" }, elsewhere).status;
	assert.equal(write("/tmp/other/queue.json"), 0);
	assert.equal(write(`${state}/queue.json`), 2);
	assert.equal(guard({ tool_name: "Agent", tool_input: { subagent_type: "zstack:verifier", prompt: "x" }, cwd: "/tmp" }, elsewhere).status, 0);
	assert.equal(guard({ tool_name: "mcp__t3-code__delegate_task", tool_input: { role: "review", mode: "async", target: { model: "x" } }, cwd: "/tmp" }, elsewhere).status, 0);
	assert.equal(guard({ tool_name: "Bash", tool_input: { command: "git push --force" }, cwd: "/tmp" }).status, 2);
	assert.equal(guard({ tool_name: "Write", tool_input: { file_path: "/tmp/other/queue.json" }, cwd: "/tmp" }).status, 2);
});
