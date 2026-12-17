#!/bin/bash
set -u
src="$(cd "$(dirname "$0")/.." && pwd)"
if [[ ${1-} != --scoped ]]; then
    exec python3 -I "$src/tests/model_scope.py" bash "$0" --scoped "$@"
fi
shift
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
checker=$src/bin/everystate
"$checker" -help > /dev/null || { echo "FAIL  no checker: see the line above"; exit 1; }
if [[ ${1-} == --idle ]]; then
    python3 -I "$src/model/queue_mutants.py" "$checker" "$tmp" --idle
    exit $?
fi
mkdir "$tmp/spec" && cp "$src/model/Queue.tla" "$src/model/Queue.cfg" "$tmp/spec/"
(cd "$tmp/spec" && "$checker" -workers auto -metadir meta -config Queue.cfg Queue.tla) > "$tmp/out" 2>&1
grep -q "Model checking completed. No error has been found." "$tmp/out" || { tail -40 "$tmp/out"; echo "FAIL  everystate did not pass model/Queue.cfg"; exit 1; }
echo "ok    model/Queue.cfg: $(grep -E 'distinct states found' "$tmp/out" | tail -1)"
mkdir "$tmp/direct" && cp "$src/model/Queue.tla" "$tmp/direct/" && sed 's/^  Queues = {"i1"}$/  Queues = {}/' "$src/model/Queue.cfg" > "$tmp/direct/Queue.cfg"
grep -q '^  Queues = {}$' "$tmp/direct/Queue.cfg" || { echo "FAIL  model/Queue.cfg has no Queues = {\"i1\"} line to clear"; exit 1; }
(cd "$tmp/direct" && "$checker" -workers auto -metadir meta -config Queue.cfg Queue.tla) > "$tmp/out" 2>&1
grep -q "Model checking completed. No error has been found." "$tmp/out" || { tail -40 "$tmp/out"; echo "FAIL  everystate did not pass model/Queue.cfg with no merge queue"; exit 1; }
echo "ok    model/Queue.cfg with no merge queue: $(grep -E 'distinct states found' "$tmp/out" | tail -1)"
mkdir "$tmp/timeout" && cp "$src/model/Queue.tla" "$tmp/timeout/"
sed -e 's/^  Machines = {"mac", "linux"}$/  Machines = {"mac"}/' -e 's/^  NoTree = {"i3"}$/  NoTree = {}/' \
  -e 's/^  Timeouts = {}$/  Timeouts = {"i1"}/' "$src/model/Queue.cfg" > "$tmp/timeout/Queue.cfg"
(cd "$tmp/timeout" && "$checker" -workers auto -metadir meta -config Queue.cfg Queue.tla) > "$tmp/out" 2>&1
grep -q "Model checking completed. No error has been found." "$tmp/out" ||
  { tail -40 "$tmp/out"; echo "FAIL  settlement with a timed out removal"; exit 1; }
echo "ok    a timed out removal leaves other merged waits free to settle"
mkdir "$tmp/adopt" && cp "$src/model/Queue.tla" "$tmp/adopt/"
sed -e 's/^  Machines = {"mac", "linux"}$/  Machines = {"mac"}/' -e 's/^  Adopted = {}$/  Adopted = {"i2"}/' "$src/model/Queue.cfg" > "$tmp/adopt/Queue.cfg"
[ "$(grep -cxE '  (Machines = \{"mac"\}|Adopted = \{"i2"\})' "$tmp/adopt/Queue.cfg")" = 2 ] || { echo "FAIL  model/Queue.cfg has no Machines and Adopted lines to set"; exit 1; }
(cd "$tmp/adopt" && "$checker" -workers auto -metadir meta -config Queue.cfg Queue.tla) > "$tmp/out" 2>&1
grep -q "Model checking completed. No error has been found." "$tmp/out" ||
  { tail -40 "$tmp/out"; echo "FAIL  everystate did not pass model/Queue.cfg with an adopted PR"; exit 1; }
echo "ok    model/Queue.cfg with an adopted PR: $(grep -E 'distinct states found' "$tmp/out" | tail -1)"
mkdir "$tmp/resume" && cp "$src/model/Queue.tla" "$tmp/resume/"
sed -e 's/^  Machines = {"mac", "linux"}$/  Machines = {"mac"}/' -e 's/^  Resumes = {}$/  Resumes = {"i1", "i2", "i3"}/' -e 's/^  Retries = {}$/  Retries = {"i1"}/' \
  -e 's/^  Fills = {}$/  Fills = {"mac"}/' -e 's/^  Idles = {}$/  Idles = {"i1", "i2", "i3"}/' "$src/model/Queue.cfg" > "$tmp/resume/Queue.cfg"
[ "$(grep -cxE '  (Machines = \{"mac"\}|Resumes = \{"i1", "i2", "i3"\}|Retries = \{"i1"\}|Fills = \{"mac"\}|Idles = \{"i1", "i2", "i3"\})' "$tmp/resume/Queue.cfg")" = 5 ] ||
  { echo "FAIL  model/Queue.cfg has no Machines, Resumes, Retries, Fills and Idles lines to set"; exit 1; }
(cd "$tmp/resume" && "$checker" -workers auto -metadir meta -config Queue.cfg Queue.tla) > "$tmp/out" 2>&1
grep -q "Model checking completed. No error has been found." "$tmp/out" ||
  { tail -40 "$tmp/out"; echo "FAIL  everystate did not pass model/Queue.cfg on one machine that resumes every item, retries a dropped head, falls below its disk floor and has idle threads"; exit 1; }
echo "ok    model/Queue.cfg on one machine that resumes every item, retries a dropped head, falls below its disk floor and has idle threads: $(grep -E 'distinct states found' "$tmp/out" | tail -1)"
python3 -I "$src/model/queue_mutants.py" "$checker" "$tmp/mutants" || { echo "FAIL  a model/queue_mutants.py mutant was not killed by its rule"; exit 1; }
echo "ok    model/Queue.tla holds under everystate, and every mutant fails on its rule"
