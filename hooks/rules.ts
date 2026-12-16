import * as path from "node:path";
import { commands, program } from "./shell.ts";

export type Owned = ReadonlySet<string> | null;

export function mergeOwned(dump: () => string): Owned {
	try {
		const all = JSON.parse(dump())?.repos;
		const ok = Array.isArray(all) && all.length > 0 && all.every((r) => typeof r === "string" && /^[^/\s]+\/[^/\s]+$/.test(r));
		return ok ? new Set(all.map((r: string) => r.toLowerCase())) : null;
	} catch {
		return null;
	}
}

export interface Host {
	repoAt(dir: string): string | null | undefined;
	labels?: readonly string[] | null;
	ghRepo?: string;
	readonly?(): boolean | undefined;
	readText?(file: string, dir: string | undefined): string | undefined;
	thread?: string;
	gate?(repo: string, pr: number, head: string): string | undefined;
	pushRepo?(dir: string, remote: string | undefined): string | undefined;
}
const NO_HOST: Host = { repoAt: () => undefined };

const SHELLS = new Set(["ssh", "vm", "bash", "sh", "zsh", "eval"]);
const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--exec-path", "--list-cmds", "--attr-source"]);
interface Cmd { words: string[]; raw: string[]; dirs: (string | undefined)[]; at: (string | undefined)[]; remote: boolean }
const REMOTE = new Set(["ssh", "vm"]);

function unquotedEnd(s: string): boolean {
	let q = "";
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (q) { if (c === q) q = ""; else if (c === "\\" && q === '"') i++; }
		else if (c === "'" || c === '"') q = c;
		else if (c === "\\") { if (++i === s.length) return false; }
		else if (c === "#" && (i === 0 || /[\s;&|()]/.test(s[i - 1]))) return false;
	}
	return !q;
}

function stripHeredocs(line: string): string {
	const lines = line.split("\n");
	const out: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		out.push(lines[i]);
		for (const m of lines[i].matchAll(/<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2(?=$|[\s;&|<>()])/g)) {
			if (!unquotedEnd(lines[i].slice(0, m.index))) continue;
			const end = lines.findIndex((l, k) => k > i && (m[1] ? l.replace(/^\t+/, "") : l) === m[3]);
			if (end < 0) continue;
			if (!m[2] && lines.slice(i + 1, end).some((l) => /\$\(|`/.test(l))) continue;
			if (/\\$/.test(lines[i]) || commands(lines[i]).some((c) => SHELLS.has(program(c)[0] ?? ""))) continue;
			lines.splice(i + 1, end - i - 1);
		}
	}
	return out.join("\n");
}

function simpleCommands(line: string, dirs: (string | undefined)[], remote = false, depth = 0, env: string[] = [], at = dirs): Cmd[] {
	const out: Cmd[] = [];
	const subst = /`|\$\(/.test(line);
	for (const words of commands(stripHeredocs(line))) {
		const w = program(words);
		if (w[0] === "cd" || w[0] === "pushd" || w[0] === "popd") {
			if (w[0] === "cd") {
				const to = w[1] ?? "~";
				const next = /^[~$]/.test(to) ? [undefined] : to.startsWith("/") ? [path.posix.resolve(to)] : dirs.map((d) => d && path.posix.resolve(d, to));
				dirs = [...new Set([...dirs, ...next])];
			}
			const to = w[0] === "popd" ? "-" : w.slice(1).find((a) => !/^-[LPe@]+$/.test(a)) ?? "~";
			const nextAt = subst || !to.startsWith("/") || /[$`*?[{]/.test(to) ? [undefined] : [to, path.posix.resolve(to)];
			at = [...new Set([...at, ...nextAt])];
			continue;
		}
		const raw = [...env, ...words];
		const pre = words.slice(0, words.length - w.length);
		const moved = pre.some((a) => /^(-C|--chdir|-D)(=|$)|^-C./.test(a) || /^-[A-Za-z]*[CD]$/.test(a));
		const here = moved ? [undefined] : at;
		out.push({ words: w, raw, dirs, at: here, remote });
		const inner = REMOTE.has(w[0]) ? [] : raw.slice(0, raw.length - w.length);
		if (depth < 3 && SHELLS.has(w[0] ?? ""))
			for (const a of w.slice(1)) if (/\s/.test(a)) out.push(...simpleCommands(a, [undefined], remote || REMOTE.has(w[0]), depth + 1, inner, REMOTE.has(w[0]) ? [undefined] : here));
	}
	return out;
}

function pushAt(w: string[]): number {
	let i = 1;
	while (i < w.length && w[i].startsWith("-")) i += GIT_VALUE_OPTS.has(w[i]) ? 2 : 1;
	return w[0] === "git" && w[i] === "push" ? i : -1;
}

function gitPush(w: string[], raw: string[]): string | undefined {
	let end = 1;
	while (end < w.length && w[end].startsWith("-")) end += GIT_VALUE_OPTS.has(w[end]) ? 2 : 1;
	const global = w.slice(1, end), env = raw.slice(0, raw.length - w.length);
	if (w[0] === "git" && (global.some((a, k) => (/^alias\./i.test(a) && (global[k - 1] === "-c" || global[k - 1] === "--config-env")) || /^(-c|--config-env=?)alias\./i.test(a))
		|| env.some((a) => /^GIT_CONFIG_(COUNT|KEY_\d+)=/.test(a))))
		return "it defines a git alias or config for this one command, which the guard cannot read";
	const i = pushAt(w);
	if (i < 0) return undefined;
	if ([...raw.slice(0, raw.length - w.length), ...w.slice(1, i)].some((a) => /core\.hookspath/i.test(a)))
		return "it overrides core.hooksPath, which skips the pre-push hook";
	for (const a of w.slice(i + 1)) {
		if (a === "--no-verify") return "`--no-verify` skips the pre-push hook (the patent hold)";
		if (/^--force(-with-lease|-if-includes)?(=|$)/.test(a) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a)) return "it force-pushes";
		if (/^\+/.test(a)) return `the refspec \`${a}\` forces the update`;
	}
	return undefined;
}

function gitPlaces({ words: w, raw, dirs }: Cmd): (string | undefined)[] {
	const out: (string | undefined)[] = [...dirs];
	const at = (v: string | undefined) => (v === undefined || /^[~$`]|[$`]/.test(v) ? [undefined] : v.startsWith("/") ? [path.posix.resolve(v)] : dirs.map((d) => d && path.posix.resolve(d, v)));
	for (const a of raw.slice(0, raw.length - w.length)) {
		const m = a.match(/^GIT_(?:DIR|WORK_TREE)=(.*)$/s);
		if (m) out.push(...at(m[1]));
	}
	let end = 1;
	while (end < w.length && w[end].startsWith("-")) {
		const m = w[end].match(/^(--git-dir|--work-tree)=(.*)$/s);
		if (m) out.push(...at(m[2]));
		else if (["-C", "--git-dir", "--work-tree"].includes(w[end])) out.push(...at(w[end + 1]));
		end += GIT_VALUE_OPTS.has(w[end]) ? 2 : 1;
	}
	return out;
}

const PUSH_VALUE_OPTS = new Set(["-o", "--push-option", "--receive-pack", "--exec", "--repo"]);
const GITHUB = /^(?:(?:https|ssh|git):\/\/(?:[\w.-]+@)?|[\w.-]+@)?(?:www\.)?github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;
const HOSTED = /^(?:[a-z][\w+.-]*:\/\/(?:[^@/\s]+@)?|[\w.-]+@)([\w.-]+)[:/]/i;

function pushTargets(c: Cmd, places: (string | undefined)[], local: (dir: string | undefined) => boolean, host: Host): (string | undefined)[] {
	const w = c.words, i = pushAt(w);
	let named: string | undefined;
	for (let k = i + 1; k < w.length && named === undefined; k++) {
		const m = w[k].match(/^--repo=(.*)$/s);
		if (m) named = m[1];
		else if (w[k] === "--repo") named = w[k + 1] ?? "";
		else if (w[k] === "--") named = w[k + 1];
		else if (PUSH_VALUE_OPTS.has(w[k])) k++;
		else if (!w[k].startsWith("-")) named = w[k];
	}
	if (named !== undefined && /[$`]/.test(named)) return [undefined];
	if (named !== undefined && /^(\/|\.|~|file:)/.test(named)) return local(named.startsWith("/") ? named : undefined) ? [undefined] : [""];
	if (named !== undefined && (/:\/\/|^[^/\s]+@[^:\s]+:|github\.com/i.test(named))) {
		const m = named.match(GITHUB), host = named.match(HOSTED)?.[1].toLowerCase();
		return [m ? `${m[1]}/${m[2]}`.toLowerCase() : host && !/(^|\.)github\.com$/.test(host) ? "" : undefined];
	}
	return places.map((d) => (d === undefined || !host.pushRepo ? undefined : host.pushRepo(d, named)));
}

function ghNamedRepo(w: string[]): string | undefined {
	const named = (m: RegExpMatchArray | null | undefined) => (m ? repoName(m[1]) : undefined);
	if (w[1] === "api") return named(operands(w.slice(2), GH_API_VALUE_OPTS)[0]?.match(/^(?:https?:\/\/[^/]+\/)?\/?repos\/([^/]+\/[^/]+)\//));
	let last: string | undefined, given = false;
	for (let i = 0; i < w.length; i++) {
		const a = w[i];
		const m = a === "-R" || a === "--repo" ? [a, w[++i] ?? ""] : a.match(/^(?:-R|--repo=)(.+)$/);
		if (m) [last, given] = [repoName(m[1]), true];
		else if (GH_VALUE_OPTS.has(a)) i++;
	}
	if (given) return last;
	for (const a of operands(w.slice(1), GH_VALUE_OPTS)) {
		const r = named(a.match(/github\.com\/([^/\s]+\/[^/\s#?]+)\/(?:pull|actions|issues)\//));
		if (r) return r;
	}
	return undefined;
}

function repoName(r: string | undefined): string | undefined {
	return r?.toLowerCase().replace(/^(https?:\/\/)?/, "").replace(/\.git$/, "").split("/").filter(Boolean).slice(-2).join("/");
}

function ghApiWrites(w: string[]): boolean {
	let method: string | undefined;
	let fields = false;
	for (let i = 2; i < w.length; i++) {
		const a = w[i];
		const m = a === "-X" || a === "--method" ? w[i + 1] : a.match(/^(?:-X|--method=)(.+)$/)?.[1];
		if (m !== undefined) method = m.toUpperCase();
		if (/^(-f|-F|--field|--raw-field|--input)(=|$)/.test(a) || /^-[fF]./.test(a)) fields = true;
	}
	return method ? method !== "GET" : fields;
}

const GH_CORE = new Set(["alias", "api", "attestation", "auth", "browse", "cache", "codespace", "completion", "config", "extension", "gist", "gpg-key",
	"help", "issue", "label", "org", "pr", "project", "release", "repo", "ruleset", "run", "search", "secret", "ssh-key", "status", "variable", "version", "workflow"]);
const GRAPHQL_MERGE = /\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest)\b/;
const GRAPHQL_READY = /\bmarkPullRequestReadyForReview\b/;

const GH_API_VALUE_OPTS = new Set(["-X", "--method", "-f", "--raw-field", "-F", "--field", "-H", "--header", "--input", "-q", "--jq", "-t", "--template", "--hostname", "--cache", "-p", "--preview"]);

const GH_VALUE_OPTS = new Set(["-R", "--repo", "-t", "--subject", "-b", "--body", "-F", "--body-file", "-A", "--author-email", "--match-head-commit", "-c", "--comment", "-r", "--reason", "--duplicate-of"]);

function targetRepos({ words: w, raw, dirs, remote }: Cmd, host: Host): (string | undefined)[] {
	const pre = raw.slice(0, raw.length - w.length);
	const inline = pre.map((a) => a.match(/^GH_REPO=(.*)$/)?.[1]).filter((v) => v !== undefined).pop();
	const cleared = pre.some((a, i) => a === "-i" || a === "--ignore-environment" || a === "--unset=GH_REPO" || ((a === "-u" || a === "--unset") && pre[i + 1] === "GH_REPO"));
	const pattern = ghNamedRepo(w);
	const named = pattern && !pattern.includes("{") ? pattern : repoName(inline !== undefined ? inline || undefined : cleared || remote ? undefined : host.ghRepo);
	const current = named ? [named] : dirs.map((d) => (d === undefined ? undefined : host.repoAt(d))).filter((r) => r !== null);
	const fill = (r: string | undefined) => {
		if (r === undefined) return undefined;
		const [o, n] = r.split("/");
		return pattern!.replace(/\{owner\}/g, o).replace(/\{repo\}/g, n);
	};
	return pattern?.includes("{") ? current.map(fill).map((r) => (r?.includes("{") ? undefined : r)) : current;
}

function ghOwned(c: Cmd, owned: Owned, host: Host): string | undefined {
	const w = c.words;
	if ((owned && !owned.size) || w[0] !== "gh") return undefined;
	const who = owned ? `${[...owned].join(", ")} merges only through the queue` : "the repos the queue owns are unknown (queue.py dump failed)";
	const api = w[1] === "api" && ghApiWrites(w);
	if (api && operands(w.slice(2), GH_API_VALUE_OPTS)[0] === "graphql" && w.some((a) => GRAPHQL_MERGE.test(a) || GRAPHQL_READY.test(a)))
		return `a GraphQL ready, merge, merge-queue or auto-merge mutation while ${who}`;
	if (api && operands(w.slice(2), GH_API_VALUE_OPTS)[0] === "graphql" && w.some((a) => /^--input(=|$)/.test(a) || /^[\w-]+=@/.test(a)))
		return `a GraphQL query read from a file or stdin, which the guard cannot read, while ${who}`;
	const flag = (f: string) => w.some((a, i) => a === f && !GH_VALUE_OPTS.has(w[i - 1]));
	const help = flag("--help") || flag("-h");
	const [g1, g2] = operands(w.slice(1), GH_VALUE_OPTS);
	if (!help && g1 !== undefined && (!GH_CORE.has(g1) || (g1 === "alias" && (g2 === "set" || g2 === "import"))))
		return `\`gh ${g1}${g1 === "alias" ? ` ${g2}` : ""}\`: the guard cannot read what an alias or extension runs, and ${who}`;
	const act = help ? undefined :
		g1 === "pr" && g2 === "merge" && !flag("--disable-auto") ? "`gh pr merge`" :
		g1 === "pr" && g2 === "ready" && !flag("--undo") ? "`gh pr ready` (a draft is a hold)" :
		api && w.some((a) => /\/pulls\/[^/]+\/merge(\b|$)/.test(a)) ? "a merge through `gh api`" : undefined;
	if (!act) return undefined;
	if (!owned) return `${act} while ${who}`;
	const repos = targetRepos(c, host);
	if (repos.includes(undefined)) return `${act} where the target repo can't be told (no -R, and the directory's remote is unknown); ${who}`;
	const hit = repos.find((r) => owned.has(r as string));
	if (!hit) return undefined;
	const how = "`gh pr merge <pr> --squash --match-head-commit <the head the verifier passed>`";
	if (act !== "`gh pr merge`" || !host.gate || repos.length !== 1) return `${act} in ${hit}: a PR there merges only with ${how} (the invariant merge-verified)`;
	const rest = w.slice(3), seen: Record<string, string[]> = { pr: [], head: [], repo: [], squash: [] };
	let odd = w[1] !== "pr" || w[2] !== "merge" || c.raw.length !== w.length;
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a === "--squash" || a === "-s") seen.squash.push(a);
		else if (a === "--delete-branch" || a === "-d") continue;
		else if (a === "--match-head-commit") seen.head.push(rest[++i] ?? "");
		else if (a === "-R" || a === "--repo") seen.repo.push(rest[++i] ?? "");
		else if (/^\d+$/.test(a)) seen.pr.push(a);
		else odd = true;
	}
	const [pr, head] = [seen.pr[0], seen.head[0]];
	if (odd || seen.pr.length !== 1 || seen.head.length !== 1 || seen.squash.length !== 1 || seen.repo.length > 1 || !/^[0-9a-f]{40}$/.test(head))
		return `${act} in ${hit} merges only as ${how}, as a plain command with the PR's number, each option once and no other option`;
	return host.gate(hit, Number(pr), head);
}

const QUEUE_MOVES = new Set(["add", "approve", "pass"]);

function ghLabels(c: Cmd, owned: Owned, host: Host): string | undefined {
	const w = c.words;
	if ((owned && !owned.size) || w[0] !== "gh") return undefined;
	const mine = host.labels?.map((x) => x.toLowerCase());
	const named: string[] = [];
	const [g1, g2] = operands(w.slice(1), GH_VALUE_OPTS);
	const edits = (g1 === "pr" || g1 === "issue") && (g2 === "create" || g2 === "edit");
	for (let i = 2; edits && i < w.length; i++) {
		const m = w[i].match(/^(--label|--add-label|--remove-label)(?:=(.*))?$/s) ?? w[i].match(/^(-l)(.+)?$/s);
		if (m) named.push(...(m[2] ?? w[++i] ?? "").split(","));
	}
	const api = w[1] === "api" && ghApiWrites(w) && w.some((a) => /\/labels(\/|$|\?)/.test(a) || /(^|[^a-z])labels(\[[^\]]*\])?\s*=/i.test(a) || /"labels"\s*:/i.test(a)
		|| /\b(addLabelsToLabelable|removeLabelsFromLabelable|clearLabelsFromLabelable|labelIds|createLabel|updateLabel|deleteLabel)\b/.test(a));
	const whole = g1 === "label" && ["delete", "edit", "create", "clone"].includes(g2 ?? "");
	if (whole) named.push(...operands(w.slice(3), GH_VALUE_OPTS));
	if (!named.length && !api) return undefined;
	const hit = api ? "a label write through `gh api`, which the guard cannot read" :
		!mine ? "a label change while the labels the queue reads are unknown (queue.py dump failed)" :
		named.find((x) => /[$`*?{]/.test(x) || mine.includes(x.trim().toLowerCase()));
	if (!hit) return undefined;
	const repos = owned ? targetRepos(c, host) : [undefined];
	if (!repos.includes(undefined) && !repos.some((r) => owned!.has(r as string))) return undefined;
	return api || !mine ? hit : `it adds, removes or changes the label \`${hit.trim()}\`, which only the owner sets (the invariant own-controls)`;
}
export const THREAD_VAR = "T3CODE_THREAD_ID";
export const PARENT_THREAD_VAR = "ZSTACK_PARENT_THREAD_ID";

const GH_READS = new Set(["view", "list", "status", "checks", "diff", "checkout", "download", "watch", "clone"]);
const GH_READ_GROUPS = new Set(["search", "auth", "status", "help", "version", "completion", "browse"]);

function writes(w: string[]): boolean {
	if (pushAt(w) >= 0) return true;
	if (w[0] !== "gh") return false;
	const [g1, g2] = operands(w.slice(1), GH_VALUE_OPTS);
	return g1 === "api" ? ghApiWrites(w) : g1 !== undefined && !GH_READ_GROUPS.has(g1) && !GH_READS.has(g2 ?? "");
}

function threadOnly(c: Cmd, owned: Owned, host: Host, cwd: string | undefined): string | undefined {
	if (writes(c.words) && host.readonly && host.readonly() !== false)
		return "a push or a GitHub write from a read-only item: this thread is a first review of a review-only teammate's PR (or the queue could not be read), so it pushes and posts nothing and puts every comment in its report";
	const at = cwd === undefined ? undefined : host.repoAt(cwd);
	if (owned && (!owned.size || !at || !owned.has(at))) return undefined;
	if (c.raw.some((a) => /queue\.json/.test(a)))
		return "it names the queue's file: a thread reads the queue with `queue.py list` and never touches the file";
	const set = [THREAD_VAR, PARENT_THREAD_VAR].find((v) => c.raw.some((a) => a === v || a.startsWith(`${v}=`)));
	if (set)
		return `it sets or clears ${set}: the queue tells an item's own thread from its verifier by ${THREAD_VAR}, and a subagent's parent by ${PARENT_THREAD_VAR}`;
	const w = c.words, i = w.findIndex((a) => /(^|\/)queue\.py$/.test(a));
	if (i >= 0 && i <= 2 && w[i + 1] === "verified" && !host.thread)
		return `\`queue.py verified\` from a session with no ${THREAD_VAR}: the guard cannot tell it from the item's own coding thread, which never records its verdict`;
	if (i >= 0 && i <= 2 && w[i + 1] === "release" && w[i + 2] !== undefined && w[i + 2] !== "--hook")
		return "`queue.py release <id>` from a coding thread: a thread releases only its own item, with `queue.py release`";
	if (i >= 0 && i <= 2 && QUEUE_MOVES.has(w[i + 1]))
		return `\`queue.py ${w[i + 1]}\` from a coding thread: only the machine's scheduled pass and the orchestrator move the queue. A thread reads it with \`queue.py list\``;
	if (w[0] === "gh" && w[1] === "api" && ghApiWrites(w) && w.some((a) => /\/(statuses|check-runs)(\/|$)/.test(a)))
		return "posting a commit status or check from a coding thread: only the verifier marks a head verified, with `queue.py verified`";
	return undefined;
}

const NAMES_PR = /(^|[^\w&])#\d+\b|github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/;
const closeWay = (issues: Owned) => {
	const repo = issues ? [...issues][0] : undefined;
	return `Close ${repo ? `a ${repo}` : "an"} issue by hand only when one of our merged PRs fixed it, with a comment naming that PR: \`gh issue close <n>${repo ? ` -R ${repo}` : ""} --comment "Fixed by #<pr>."\` (the repo invariant issue-close). Otherwise leave it open, or put it under questions:.`;
};

function ghIssueClose(c: Cmd, issues: Owned, host: Host): string | undefined {
	const w = c.words;
	if ((issues && !issues.size) || w[0] !== "gh") return undefined;
	const opt = (names: string[]) => {
		for (let i = 0; i < w.length; i++) {
			const m = w[i].match(/^(--?[\w-]+)=(.*)$/s);
			if (m && names.includes(m[1])) return m[2];
			if (names.includes(w[i])) return w[i + 1] ?? "";
			const short = names.find((n) => /^-\w$/.test(n) && w[i].startsWith(n) && w[i].length > 2 && !w[i].startsWith("--"));
			if (short) return w[i].slice(2);
		}
		return undefined;
	};
	let act: string | undefined;
	if (w[1] === "issue" && w[2] === "close" && !w.includes("--help") && !w.includes("-h")) {
		const comment = opt(["-c", "--comment"]);
		const reason = opt(["-r", "--reason"]);
		if (opt(["--duplicate-of"]) !== undefined || (reason !== undefined && !/^completed$/i.test(reason)))
			act = "`gh issue close` as not planned or a duplicate";
		else if (comment === undefined || !NAMES_PR.test(comment) || /^\$/.test(comment))
			act = "`gh issue close` without a `--comment` that names the PR that fixed it";
	} else if (w[1] === "api" && ghApiWrites(w)) {
		const ops = operands(w.slice(2), GH_API_VALUE_OPTS);
		const issue = /\/issues\/[^/]+\/?$/.test((ops[0] ?? "").replace(/[?#].*$/s, ""));
		if (ops[0] === "graphql" && w.some((a) => /\bcloseIssue\b/.test(a))) act = "a GraphQL closeIssue mutation";
		else if (issue && w.some((a) => /^state=closed$/i.test(a) || /"state"\s*:\s*"closed"/i.test(a)))
			act = "an issue close through `gh api`";
		else if (issue && w.some((a) => /^--input(=|$)/.test(a)))
			act = "an issue update through `gh api --input`, which may close it";
	}
	if (!act) return undefined;
	if (!issues) return `${act} while the repo the issue-close rule covers is unknown (queue.py dump failed)`;
	if (act.includes("GraphQL")) return act;
	const repos = targetRepos(c, host);
	if (repos.includes(undefined)) return `${act} where the target repo can't be told (no -R, and the directory's remote is unknown)`;
	const hit = repos.find((r) => issues.has(r as string));
	return hit ? `${act} in ${hit}` : undefined;
}

const TITLE = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([^()\s][^()]*\))?!?: \S/;
const LOCAL_PATH = /(^|[\s`'"(=])(\/home\/|\/Users\/)[\w.-]+\//;
const TEXT_WAY = "Fix the title or body and run it again (the repo invariant text).";

export function prTextProblems(title: string | undefined, body: string | undefined): string[] {
	const out: string[] = [];
	if (title !== undefined && !title.startsWith("$") && !TITLE.test(title)) out.push("a PR title that is not Conventional Commit syntax (`fix(scope): …`)");
	if (body === undefined) return out;
	if (/^.*generated with \[[^\]]+\]\(/im.test(body)) out.push("a PR body with a \"Generated with\" line for a tool");
	if (/^co-authored-by:/im.test(body)) out.push("a PR body with a `Co-authored-by` trailer");
	if (LOCAL_PATH.test(body)) out.push("a PR body with a local machine path");
	return out;
}

function ghPrText(c: Cmd, owned: Owned, host: Host): string | undefined {
	const w = c.words;
	if (!owned?.size || w[0] !== "gh" || w[1] !== "pr" || (w[2] !== "create" && w[2] !== "edit")) return undefined;
	const opt = (names: string[]) => {
		for (let i = 3; i < w.length; i++) {
			const m = w[i].match(/^(--[\w-]+)=(.*)$/s);
			if (m && names.includes(m[1])) return m[2];
			if (names.includes(w[i])) return w[i + 1] ?? "";
		}
		return undefined;
	};
	const file = opt(["-F", "--body-file"]);
	const body = opt(["-b", "--body"]) ?? (file && file !== "-" ? c.at.map((d) => host.readText?.(file, d)).find((t) => t !== undefined) : undefined);
	const problems = prTextProblems(opt(["-t", "--title"]), body);
	if (!problems.length) return undefined;
	const repos = targetRepos(c, host);
	return repos.some((r) => r !== undefined && r !== null && owned.has(r)) ? problems.join(", and ") : undefined;
}

function operands(args: string[], valued: Set<string> = new Set()): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--") { out.push(...args.slice(i + 1)); break; }
		if (args[i].startsWith("-") && args[i] !== "-") { if (valued.has(args[i])) i++; continue; }
		out.push(args[i]);
	}
	return out;
}

export function checkBash(command: string, owned: Owned, host: Host = NO_HOST, cwd?: string, issues: Owned = new Set(), local: (dir: string | undefined) => boolean = () => true): string | undefined {
	const subst = /`|\$\(|<\(/.test(command);
	for (const c of simpleCommands(command, [cwd])) {
		const places = c.words[0] === "git" ? gitPlaces(c) : [];
		const named = owned && c.raw.some((a) => [...owned].some((r) => a.toLowerCase().replace(/\/+/g, "/").includes(r)));
		const mine = c.words[0] === "git" && (places.some(local) || !owned || named
			|| (pushAt(c.words) >= 0 && (subst || pushTargets(c, places, local, host).some((r) => r === undefined || owned.has(r)))));
		const push = mine ? gitPush(c.words, c.raw) : undefined;
		const why = (c.words[0] === "git" ? push : ghOwned(c, owned, host) ?? ghLabels(c, owned, host)) ?? threadOnly(c, owned, host, cwd);
		if (why) return `blocked: ${why}. The invariants forbid it; if you think it is needed, put it under questions:.`;
		const words = ghPrText(c, owned, host);
		if (words) return `blocked: ${words}. ${TEXT_WAY}`;
		const close = ghIssueClose(c, issues, host);
		if (close) return `blocked: ${close}. ${closeWay(issues)}`;
	}
	return undefined;
}

export function checkWrite(file: string, guarded = true): string | undefined {
	return guarded && /(^|\/)queue\.json$/.test(file.replace(/^@/, "")) ? "blocked: it writes the queue's file. Only `queue.py` writes it (the invariant own-controls)." : undefined;
}
