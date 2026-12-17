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
const session = (event: string, env: Record<string, string>, i = 0, cwd = os.tmpdir()) =>
	spawnSync("sh", ["-c", hooks[event][0].hooks[i].command.replaceAll("${CLAUDE_PLUGIN_ROOT}", root.replace(/\/$/, ""))], { encoding: "utf8", cwd, env: { ...process.env, ...env } });

test("the Claude Code hook refuses guarded calls with exit 2 and the reason alone on stderr", () => {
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

test("a single config file sets a machine's rules and guarded repo", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zstack-config-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "zstack.toml");
	fs.writeFileSync(file, fs.readFileSync(`${root}config/zstack.toml`, "utf8").replaceAll(repo, "acme/widgets"));
	const env = { ZSTACK_CONFIG: file, ZSTACK_REPO: "acme/widgets" };
	const merge = (r: string) => guard({ tool_name: "Bash", tool_input: { command: `gh pr merge 12 --repo ${r}` }, cwd: "/tmp" }, env);
	assert.equal(merge("acme/widgets").status, 2);
	assert.match(merge("acme/widgets").stderr, /in acme\/widgets/);
	assert.equal(merge(repo).status, 0);
	const rules = session("SessionStart", env);
	assert.match(rules.stdout, /acme\/widgets/);
	assert.doesNotMatch(rules.stdout, new RegExp(repo));
});

test("a config file that is not there refuses every guarded call instead of falling back to the package's", () => {
	for (const where of [configured, elsewhere]) {
		const env = { ...where, ZSTACK_CONFIG: "/nonexistent/zstack.toml" };
		assert.equal(guard({ tool_name: "Bash", tool_input: { command: `gh pr merge 12 --repo ${repo}` }, cwd: "/tmp" }, env).status, 2);
		assert.equal(guard({ tool_name: "Bash", tool_input: { command: "git push --force" }, cwd: "/tmp" }, env).status, 2);
		assert.notEqual(session("SessionStart", env).status, 0);
	}
});

test("a helper runs on the model the config gives its role, never as a subagent of the main model", () => {
	const seat = (role: string) => spawnSync("python3", ["-I", `${root}queue.py`, "seat", role], { encoding: "utf8" }).stdout.trim().split(" ")[1];
	for (const type of ["zstack:verifier", "zstack:coding", "zstack:designer", "verifier", "coding", "designer"]) {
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
	assert.equal(delegate("research", undefined, "async").status, 0);
	assert.equal(delegate("design", seat("designer")).status, 0);
	assert.equal(delegate("implementation", seat("coding")).status, 0);
	assert.equal(delegate("review", seat("verifier")).status, 0);
	const wrong = delegate("review", "some-other-model");
	assert.equal(wrong.status, 2);
	assert.match(wrong.stderr, new RegExp(`the verifier runs on ${seat("verifier")}, not some-other-model`));
	assert.equal(delegate("review").status, 2);
	assert.equal(delegate("implementation").status, 2);
});

test("a delegate must match provider, model and effort on its seat", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "zstack.toml");
	fs.writeFileSync(file, fs.readFileSync(`${root}config/zstack.toml`, "utf8").replace(
		'designer = { provider = "codex", model = "gpt-6.1-terra" }',
		'designer = { provider = "codex", model = "same", effort = "high" }',
	));
	const run = (providerInstanceId: string, options?: unknown) => guard({
		tool_name: "mcp__t3-code__delegate_task",
		tool_input: { role: "design", mode: "wait", target: { providerInstanceId, model: "same", options } },
	}, { ...configured, ZSTACK_CONFIG: file });
	assert.equal(run("codex", { reasoningEffort: "high" }).status, 0);
	assert.equal(run("codex", [{ id: "reasoningEffort", value: "high" }]).status, 0);
	for (const options of [undefined, { reasoningEffort: "low" }, { effort: "high" }, [{ id: "reasoningEffort", value: "high" }, { id: "reasoningEffort", value: "low" }]]) {
		const result = run("codex", options);
		assert.equal(result.status, 2);
		assert.match(result.stderr, /configured effort/);
	}
});

test("outside a configured repo or when hooks are disabled, zstack does nothing — even on a multi-repo machine", (t) => {
	for (const [event, i] of [["SessionStart", 0], ["SessionStart", 1], ["Stop", 0], ["StopFailure", 0], ["SessionEnd", 0]] as const) {
		const r = session(event, elsewhere, i);
		assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""], `${event} ${i}`);
	}
	const call = (tool_name: string, tool_input: unknown, env = elsewhere, cwd = "/tmp") => guard({ tool_name, tool_input, cwd }, env).status;
	for (const command of ["git push --force origin main", `gh pr merge 12 --repo ${repo}`, `gh pr edit 12 --repo ${repo} --remove-label hold`, `gh issue close 3 --repo ${repo}`])
		assert.equal(call("Bash", { command }), 0, command);
	assert.equal(call("Write", { file_path: "/tmp/x/queue.json" }), 0);
	assert.equal(call("Agent", { subagent_type: "zstack:verifier", prompt: "x" }), 0);
	assert.equal(call("mcp__t3-code__delegate_task", { role: "review", mode: "async", target: { model: "x" } }), 0);
	for (const command of ["git push --force", `gh pr merge 12 --repo ${repo}`])
		assert.equal(call("Bash", { command }, configured), 2, command);
	assert.equal(call("Write", { file_path: "/tmp/x/queue.json" }, configured), 2);

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zstack-multi-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const base = fs.readFileSync(`${root}config/zstack.toml`, "utf8");
	const extra = `
[repos."acme/tool"]
clone = "~/work/tool"
root = "~/zstack/acme/tool"
labels = []
unlabelled = false
[repos."acme/tool".hooks]
guard = false
invariants = false
[repos."acme/tool".people]
me = "octo"
owner = "Robin"
review_only = []
skip = []
[repos."acme/tool".merge]
gate_check = "tool-gate"
review_label = "needs-review"
preapproved_labels = ["preapproved"]
hold_label = "hold"
[repos."acme/tool".issues]
fixes = "Fixes #{issue}"
refs = "Refs #{issue}"
salvaged_from = "Salvaged from #{pr}"
[repos."acme/tool".review]
outside = "salvage"
`;
	const file = path.join(dir, "zstack.toml");
	fs.writeFileSync(file, base + extra);
	const other = path.join(dir, "normal-repo");
	fs.mkdirSync(other);
	spawnSync("git", ["init", "-q", other], { check: true } as never);
	spawnSync("git", ["-C", other, "remote", "add", "origin", "https://github.com/someone/normal.git"]);
	const multiEnv = { ZSTACK_CONFIG: file, ZSTACK_REPO: "" };
	assert.equal(call("Bash", { command: "git push --force origin main" }, multiEnv, other), 0);
	assert.equal(call("mcp__t3-code__delegate_task", { role: "review", mode: "async", target: { model: "x" } }, multiEnv, other), 0);
	assert.deepEqual(session("SessionStart", multiEnv, 0, other).stdout, "");
	const toolEnv = { ZSTACK_CONFIG: file, ZSTACK_REPO: "acme/tool" };
	assert.equal(call("Bash", { command: "git push --force origin main" }, toolEnv, other), 0);
	assert.equal(session("SessionStart", toolEnv, 0, other).stdout, "");
	const appEnv = { ZSTACK_CONFIG: file, ZSTACK_REPO: "acme/app" };
	assert.equal(call("Bash", { command: "git push --force origin main" }, appEnv, other), 2);
});
