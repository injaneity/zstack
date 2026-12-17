# zstack

For any non-trivial coding task, read the **zstack** skill first.

Follow the pipeline in `skills/zstack/SKILL.md`: `main` explores and designs, gets a second design opinion from `designer`, delegates implementation to `coding`, delegates cold verification to `verifier`, and decides merge or no merge.

A change to `queue.py`'s steps or its pass changes `model/Queue.tla` to match in the same change, with a mutant in `model/queue_mutants.py` for the bug it fixes, so the fix is model-checked (`tests/queue-model.sh`).

The stack (`skills/`, `agents/`, `hooks/`, `queue.py`) names no repo, person or machine. Such a value is a key in the config, and prose names the key.
