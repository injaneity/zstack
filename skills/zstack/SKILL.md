---
name: zstack
description: "Structured workflow for repos configured in zstack.toml (manual runs or auto-picked queue tasks). Main agent explores and designs, asks for a second design opinion, delegates implementation to coding and cold verification to verifier, then decides merge or no merge. Never applies outside configured repos."
license: MIT
---

# zstack

A drop-in structured workflow for configured repos, whether started manually or picked up from the queue (with or without preapproval). Outside repos listed in `zstack.toml`, zstack stays inert.

## Flow

1. **Explore and design — `main`.** Read the codebase and invariants directly. Reproduce a bug or pin a refactor first. Write a short design: the shape, touched files, build order, risks, and test plan.
2. **Second design opinion — `designer`.** Ask `designer` (`role: "design"`, read-only) to critique your design before coding starts. Skip only for trivial one-file fixes. Keep what holds up and drop what does not.
3. **Implement — `coding`.** Write a small fix yourself. Delegate any other implementation to `coding` (`role: "implementation"`) with the agreed design, scope, constraints, and worktree. It writes the code in small ordered commits, runs scoped local checks, and hands back the diff range and test plan. It never pushes, opens PRs, or merges.
4. **Verify — `verifier`.** Delegate cold verification to `verifier` (`role: "review"`) with the diff range, worktree, scope, platform limits, the repo's hot paths, test plan, and (for queue items) the `queue.py verified` line. If it fails, have its findings fixed, push, and re-verify the new head.
5. **Merge or no merge — `main`.** Open or update the PR (`playbooks/pull-requests.md`). Follow the verifier's `say` line and the `merge-verified` invariant: merge when allowed and checks are green, or leave it open for the owner and report why. Before leaving one on `review`, try the run the verifier named on a hosted CI runner and have it judge the result.

## Invariants

The invariants live in `config/invariants.toml` in the zstack package plus the repo's `[[repos."<owner>/<name>".invariant]]` entries in `zstack.toml`, and nowhere else. `queue.py` injects them directly into the brief of every launched thread (regardless of provider) and enforces them at the queue (`queue.py gate`, `queue.py verified`, `queue.py pass`) and git (`hooks/pre-push`) boundaries. Prose names config keys and never restates their values.

## Work

- **A question** gets a cited answer, not a fix. An unproved cause is a hypothesis, and you call it that.
- **A bug** is reproduced on the real surface before any fix. When a cheap local test exists, its failing test is the first commit. Reply with what broke, the root cause, and the failing-then-passing repro verbatim.
- **A refactor** pins behavior first with a characterization test, snapshot, or equivalence harness, lands deletions first, and is reverted if it does not lower reader load.
- **A measurement** uses a proven, frozen harness and keeps a change only when it moves past noise.
- **Every change** is small ordered commits, moves callers and deletes the old API with no shims, and ends in a PR (`playbooks/pull-requests.md`). Follow-ups get their own PRs.
- **Every claim** is measured, inferred, or a guess, and you say which. Prose goes through **unslop**.

## Subagents

The three delegates are the role files in the package's `agents/`. Each runs via `delegate_task` on the seat `[models]` gives its name, with `mode: "wait"`. Run `queue.py targets` and pass the full JSON object for that role as `target`, including `options`.

| Step | Agent | `delegate_task` role | When |
|---|---|---|---|
| Second design opinion | `designer` | `design` | Before coding on non-trivial changes; skip for trivial fixes. |
| Implement | `coding` | `implementation` | Every code change and fix round, except a small fix `main` writes itself. |
| Verify | `verifier` | `review` | Before calling work done or opening a PR, after every non-wording push, and for PR reviews, as the invariant `turn-ends-verified` says. |

- **The brief stands alone.** A delegate sees only its brief, never this conversation. Include the goal, worktree, scope, what is out of scope, and expected output shape. Pass long inputs as file paths.
- **Wait inside your turn.** Always pass `mode: "wait"` to `delegate_task`. Ending your turn while a delegate still runs frees the queue slot and marks the run unfinished.
- **No nesting.** A delegate starts no delegate of its own.
- **Fix rounds stay lean.** Send `coding` only the verifier's findings and scope; send `verifier` its brief again with its earlier findings and the new diff range. After three failed rounds, or once the diff is twice its first size, stop patching: take the findings to `designer` for a smaller shape, or cut back to the smallest fix that passes and list its known limits.
- **The gate is the verifier's.** For a queue item, pass the `queue.py verified` line from your brief with PR number and full head SHA filled in. The verifier runs it; `main` and `coding` never do.

## Autonomy

Reversible work proceeds without asking. Never block on a question you can answer by looking. Pause for the irreversible: force-pushes to shared branches, deploys, data deletion, and messages to people outside a requested PR playbook.

End with a final report: the PR URLs, then `follow-ups:` and `questions:` lists. Put anything that needs the owner's call under `questions:`.

## Playbooks

- **Pull requests** (`pull-requests`). `playbooks/pull-requests.md`: open a PR at the end of every change, and on request land or verify one.

## Repo rules

The target repo's `AGENTS.md`, `CLAUDE.md`, or `CONTRIBUTING.md` wins over this section. Read it before the first change. Where it says nothing:

- No admin bypass and no force-push: the invariant `own-controls`.
- Never print secrets or tokens. Never commit local agent config.
