#!/bin/bash
set -u
src="$(cd "$(dirname "$0")/.." && pwd)"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
checker=$src/bin/everystate
"$checker" -help > /dev/null || { echo "FAIL  no checker: see the line above"; exit 1; }
mkdir "$tmp/spec" && cp "$src/model/Queue.tla" "$src/model/Queue.cfg" "$tmp/spec/"
(cd "$tmp/spec" && "$checker" -workers auto -metadir meta -config Queue.cfg Queue.tla) > "$tmp/out" 2>&1
grep -q "Model checking completed. No error has been found." "$tmp/out" || { tail -40 "$tmp/out"; echo "FAIL  everystate did not pass model/Queue.cfg"; exit 1; }
echo "ok    model/Queue.cfg: $(grep -E 'distinct states found' "$tmp/out" | tail -1)"
mkdir "$tmp/direct" && cp "$src/model/Queue.tla" "$tmp/direct/" && sed 's/^  Queues = {"i1"}$/  Queues = {}/' "$src/model/Queue.cfg" > "$tmp/direct/Queue.cfg"
grep -q '^  Queues = {}$' "$tmp/direct/Queue.cfg" || { echo "FAIL  model/Queue.cfg has no Queues = {\"i1\"} line to clear"; exit 1; }
(cd "$tmp/direct" && "$checker" -workers auto -metadir meta -config Queue.cfg Queue.tla) > "$tmp/out" 2>&1
grep -q "Model checking completed. No error has been found." "$tmp/out" || { tail -40 "$tmp/out"; echo "FAIL  everystate did not pass model/Queue.cfg with no merge queue"; exit 1; }
echo "ok    model/Queue.cfg with no merge queue: $(grep -E 'distinct states found' "$tmp/out" | tail -1)"
mkdir "$tmp/resume" && cp "$src/model/Queue.tla" "$tmp/resume/"
sed -e 's/^  Machines = {"mac", "linux"}$/  Machines = {"mac"}/' -e 's/^  Resumes = {}$/  Resumes = {"i1", "i2", "i3"}/' -e 's/^  Retries = {}$/  Retries = {"i1"}/' \
  -e 's/^  Fills = {}$/  Fills = {"mac"}/' -e 's/^  Idles = {}$/  Idles = {"i1", "i2", "i3"}/' "$src/model/Queue.cfg" > "$tmp/resume/Queue.cfg"
[ "$(grep -cxE '  (Machines = \{"mac"\}|Resumes = \{"i1", "i2", "i3"\}|Retries = \{"i1"\}|Fills = \{"mac"\}|Idles = \{"i1", "i2", "i3"\})' "$tmp/resume/Queue.cfg")" = 5 ] ||
  { echo "FAIL  model/Queue.cfg has no Machines, Resumes, Retries, Fills and Idles lines to set"; exit 1; }
(cd "$tmp/resume" && "$checker" -workers auto -metadir meta -config Queue.cfg Queue.tla) > "$tmp/out" 2>&1
grep -q "Model checking completed. No error has been found." "$tmp/out" ||
  { tail -40 "$tmp/out"; echo "FAIL  everystate did not pass model/Queue.cfg on one machine that resumes every item, retries a dropped head, falls below its disk floor and has idle threads"; exit 1; }
echo "ok    model/Queue.cfg on one machine that resumes every item, retries a dropped head, falls below its disk floor and has idle threads: $(grep -E 'distinct states found' "$tmp/out" | tail -1)"
mkdir "$tmp/outside" && cp "$src/model/Queue.tla" "$tmp/outside/"
sed -e 's/^  Machines = {"mac", "linux"}$/  Machines = {"mac"}/' -e 's/^  Resumes = {}$/  Resumes = {"i1"}/' \
  -e 's/^  Outside = {}$/  Outside = {"mac"}/' -e 's/^  Queues = {"i1"}$/  Queues = {}/' "$src/model/Queue.cfg" > "$tmp/outside/Queue.cfg"
[ "$(grep -cxE '  (Machines = \{"mac"\}|Resumes = \{"i1"\}|Outside = \{"mac"\}|Queues = \{\})' "$tmp/outside/Queue.cfg")" = 4 ] ||
  { echo "FAIL  model/Queue.cfg has no Machines, Resumes and Outside lines to set"; exit 1; }
(cd "$tmp/outside" && "$checker" -workers auto -metadir meta -config Queue.cfg Queue.tla) > "$tmp/out" 2>&1
grep -q "Model checking completed. No error has been found." "$tmp/out" ||
  { tail -40 "$tmp/out"; echo "FAIL  everystate did not pass model/Queue.cfg on one machine with active threads outside the queue"; exit 1; }
echo "ok    model/Queue.cfg on one machine with active threads outside the queue: $(grep -E 'distinct states found' "$tmp/out" | tail -1)"
mkdir "$tmp/stale" && cp "$src/model/Queue.tla" "$tmp/stale/"
sed -e 's/^  Machines = {"mac", "linux"}$/  Machines = {"mac"}/' -e 's/^  Resumes = {}$/  Resumes = {"i1"}/' \
  -e 's/^  Stale = {}$/  Stale = {"mac"}/' -e 's/^  Queues = {"i1"}$/  Queues = {}/' "$src/model/Queue.cfg" > "$tmp/stale/Queue.cfg"
[ "$(grep -cxE '  (Machines = \{"mac"\}|Resumes = \{"i1"\}|Stale = \{"mac"\}|Queues = \{\})' "$tmp/stale/Queue.cfg")" = 4 ] ||
  { echo "FAIL  model/Queue.cfg has no Machines, Resumes, Stale and Queues lines to set"; exit 1; }
(cd "$tmp/stale" && "$checker" -workers auto -metadir meta -config Queue.cfg Queue.tla) > "$tmp/out" 2>&1
grep -q "Model checking completed. No error has been found." "$tmp/out" ||
  { tail -40 "$tmp/out"; echo "FAIL  everystate did not pass model/Queue.cfg on one machine with stale-policy transitions"; exit 1; }
echo "ok    model/Queue.cfg on one machine with stale-policy transitions: $(grep -E 'distinct states found' "$tmp/out" | tail -1)"
python3 -I "$src/model/queue_mutants.py" "$checker" "$tmp/mutants" || { echo "FAIL  a model/queue_mutants.py mutant was not killed by its rule"; exit 1; }
echo "ok    model/Queue.tla holds under everystate, and every mutant fails on its rule"
