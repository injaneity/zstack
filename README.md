# zstack

A drop-in structured workflow for coding agents in T3 Code, configured from one file (`zstack.toml`). It runs only in repos you configure, and hooks apply only when enabled in that file, so ordinary coding in other repos is untouched.

Derived from [pstack](https://github.com/cursor/plugins/tree/main/pstack) by Lauren Tan. `PROVENANCE.md` records what changed and why.

## Workflow

Every task — manual input or auto-picked from the queue (with or without preapproval) — follows the same five steps:

`main` (explore & design) → `designer` (second design opinion) → `coding` (implement) → `verifier` (cold verification) → `main` (merge or no merge)

- `main`: explores the repo directly, writes the design, opens the PR, and decides merge or no merge.
- `designer`: read-only second opinion on the design before coding starts (skipped for trivial fixes).
- `coding`: implements the agreed design in the worktree, runs local checks, and hands back the diff and test plan. Never pushes or merges.
- `verifier`: reviews the diff cold, runs the repo's verify skill and checks, and records the verdict (`queue.py verified`).

## How it fits together

- **One config file (`zstack.toml`).** Point `ZSTACK_CONFIG` at your file (or a folder containing `zstack.toml`). It holds `[models]`, opt-in `[hooks]`, `[run]`, `[wake]`, and each `[repos."owner/name"]` table (with its clone/state paths, `labels`, optional `other_labels` for labels owned by peer machines, `people`, `merge`, `issues`, `review`, optional `patent`, optional per-repo `hooks`, and optional `[[repos."owner/name".invariant]]` and `[[repos."owner/name".guidance]]` entries). `config/zstack.toml` is a complete example.
- **Inert outside configured repos.** Every hook checks `queue.py here --hook <name>` first. Outside a clone of a repo listed under `[repos]`, or when that hook is not enabled under `[hooks]` (or `[repos."owner/name".hooks]`), it exits 4 and does nothing.
- **The invariants.** Universal invariants ship in `config/invariants.toml`; each repo adds its own in `zstack.toml`. Every invariant names where it is enforced and what proves it: the five queue-state invariants are properties of `model/Queue.tla` (each with a mutant that breaks it), and the rest are tests.
- **The queue (`queue.py`).** One program per machine, accepting manual tasks (`queue.py add`, with optional `--preapproved`) and auto-picking assigned issues and review requests. Its state machine is model-checked in `model/Queue.tla`.
- **The pass (`queue.py pass`, or split `pickup` and `maintain`).** Reconciles running threads, settles waiting PRs, merges verified heads that are allowed to merge (including GitHub merge queues), and launches `models.main` threads up to `run.threads` while disk stays above `run.disk_floor_gb`.
- **The guard (`hooks/`).** When `hooks.guard = true` in a configured repo, blocks force-pushes, hook skips, unverified merges, queue tampering, label edits, and delegate calls that don't match `[models]` or `mode: "wait"`. `hooks/README.md` lists every rule.
- **Pre-push and updates.** `hooks/pre-push` enforces publishing invariants on the clone; `queue.py update` fast-forwards the checkout to `origin/main` and updates the installed Claude Code plugin.

## Install

As a Claude Code plugin, which T3 Code threads load:

```bash
claude plugin marketplace add /path/to/zstack
claude plugin install zstack@zstack
```

Needs `node`, `git`, `gh`, and `python3` 3.9 or newer on `PATH` (`queue.py` uses `tomllib`, else the vendored `vendor/tomli`).

## Configure and set up a machine

1. Copy `config/zstack.toml` to a private location (for example `~/.config/zstack/zstack.toml`), edit `[models]`, `[hooks]`, `[run]`, `[wake]`, and `[repos]`, and set `ZSTACK_CONFIG` in `~/.claude/settings.json` (`env`) and your shell profile. Run `./queue.py check`.
2. Ensure `merge.gate_check` names the required CI check and the repo has the labels named by `merge.hold_label`, `merge.review_label`, and `merge.preapproved_labels`.
3. Link the pre-push hook into each configured clone: `ln -s <zstack>/hooks/pre-push <clone>/.git/hooks/pre-push`.
4. Add each clone to T3 Code as a project, set `run.t3`, and optionally schedule `<zstack>/queue.py update && <zstack>/queue.py pass` (or independent `pickup` and `maintain`).

Each seat in `[models]` (`main`, `designer`, `coding`, `verifier`) sets `provider`, `model`, and optional `effort` (`"low"`, `"medium"`, or `"high"`). `queue.py targets` prints the T3 targets JSON (`effort` for Claude, `reasoningEffort` for Codex).

## Independent pickup and maintenance

For queues with many waiting PRs, schedule these commands independently instead of the combined `pass`:

- `queue.py pickup` reconciles running threads and fills available slots without scanning the waiting list.
- `queue.py maintain` checks waiting items, merges verified heads, and settles finished work without launching threads.

A host can call `run_pass(policy, pickup_only=True, admit=callback)` to enforce cross-repository capacity.

## Operating system targets

```sh
echo 'Check the desktop installer' | ./queue.py add installer --os windows
echo 'Verify the clipboard' | ./queue.py add clipboard --os linux,macos,windows --priority 5 --preapproved
```

Omit `--os` or use `auto` to let the thread choose. Explicit targets require every listed system. The queue also reads case-insensitive `Linux`, `macOS`, and `Windows` labels (including `os:` prefixes) on issues and review requests.

## Skills included

- **`zstack`**: the workflow skill (`main` → `designer` → `coding` → `verifier` → merge or no merge) and its pull-requests playbook.
- **`unslop`**: strips AI tells from prose.
- **`create-verification-skill`** and **`maintain-verification-skill`**: generate and maintain a repo's `verify-<app>` skill.
- **`statechart`**, **`create-formal-verification-skill`**, and **`maintain-formal-verification-skill`**: model-check a TLA+ spec with bundled `bin/everystate` and draw it as a Mermaid statechart.

Run `tests/queue-model.sh --idle` for the idle-thread model and mutants, or `tests/queue-model.sh` for the full suite.

## License

MIT, retained from pstack. Copyright (c) 2026 Lauren Tan for everything derived from it, including the three skills copied verbatim from pstack. Fork changes are under the same license.
