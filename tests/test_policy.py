import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

for _k in ("ZSTACK_CONFIG", "ZSTACK_MACHINE", "ZSTACK_REPO"):
    os.environ.pop(_k, None)

PKG = Path(__file__).resolve().parent.parent
try:
    import tomllib
except ModuleNotFoundError:
    sys.path.insert(0, str(PKG / "vendor"))
    import tomli as tomllib
CONFIG_FILE = "config/zstack.toml"
SHIPPED = (PKG / CONFIG_FILE).read_text()


class Policy(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.pkg = Path(td.name) / "pkg"
        for f in ("queue.py", "hooks/pre-push", CONFIG_FILE, "config/invariants.toml"):
            (self.pkg / f).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(PKG / f, self.pkg / f)
        shutil.copytree(PKG / "vendor", self.pkg / "vendor")
        self.env = {**os.environ, "PATH": f"{Path(sys.executable).parent}:{os.environ['PATH']}"}
        self.env.pop("ONIGIRI_ROOT", None)

    def edit(self, old, new):
        self.assertEqual(SHIPPED.count(old), 1, old)
        (self.pkg / CONFIG_FILE).write_text(SHIPPED.replace(old, new))

    def run_(self, *args, prog="queue.py"):
        return subprocess.run([str(self.pkg / prog), *args], capture_output=True, text=True, env=self.env, timeout=60)

    def test_the_shipped_file_is_valid_and_get_reads_it(self):
        self.assertEqual(self.run_("check").returncode, 0)
        self.assertEqual(self.run_("get", "run.threads").stdout, "3\n")
        self.assertEqual(self.run_("get", "merge.gate_check").stdout, "ci-gate\n")
        self.assertEqual(json.loads(self.run_("get", "models.verifier").stdout), {"provider": "codex", "model": "gpt-6.1-terra"})
        self.assertEqual(json.loads(self.run_("get", "models.designer").stdout), {"provider": "codex", "model": "gpt-6.1-terra"})
        self.assertEqual(json.loads(self.run_("get", "hooks").stdout),
                         {"invariants": True, "warm": True, "guard": True, "release": True})
        dump = json.loads(self.run_("dump").stdout)
        cfg = tomllib.loads(SHIPPED)
        project = cfg["repos"]["acme/app"]
        self.assertEqual({k: dump[k] for k in ("models", "run", "wake", "hooks")}, {k: cfg[k] for k in ("models", "run", "wake", "hooks")})
        self.assertEqual({k: dump[k] for k in ("people", "patent", "issues", "review")},
                         {k: project[k] for k in ("people", "patent", "issues", "review")})
        self.assertEqual(dump["merge"], {"repo": "acme/app", **project["merge"]})
        self.assertEqual(dump["repos"], ["acme/app"])
        self.assertEqual(dump["host"], {"clone": "~/work/app", "root": "~/zstack/acme/app", "repos": ["acme/app"], "labels": [], "unlabelled": True,
                                        "all_labels": []})
        self.env["ONIGIRI_ROOT"] = "/somewhere/else/"
        self.assertEqual(self.run_("get", "host.root").stdout, "/somewhere/else\n")

    def test_here_names_the_repo_and_respects_declarative_hooks(self):
        def at(url, *args, **env):
            d = Path(tempfile.mkdtemp(dir=self.pkg))
            subprocess.run(["git", "init", "-q", str(d)], check=True)
            if url:
                subprocess.run(["git", "-C", str(d), "remote", "add", "origin", url], check=True)
            p = subprocess.run([str(self.pkg / "queue.py"), "here", *args],
                               capture_output=True, text=True, env={**self.env, **env}, cwd=d, timeout=60)
            return p.returncode, p.stdout
        self.assertEqual(at("git@github.com:Acme/App.git"), (0, "acme/app\n"))
        self.assertEqual(at("https://github.com/acme/app"), (0, "acme/app\n"))
        self.assertEqual(at("git@github.com:acme/other.git"), (4, ""))
        self.assertEqual(at(None), (4, ""))
        self.assertEqual(at(None, ZSTACK_REPO="acme/app"), (0, "acme/app\n"))
        self.assertEqual(at("git@github.com:acme/app.git", "--hook", "guard"), (0, "acme/app\n"))
        self.edit("guard = true", "guard = false")
        self.assertEqual(at("git@github.com:acme/app.git", "--hook", "guard"), (4, ""))
        self.assertEqual(at("git@github.com:acme/app.git", "--hook", "warm"), (0, "acme/app\n"))
        self.edit("[hooks]\ninvariants = true\nwarm = true\nguard = true\nrelease = true\n", "")
        self.assertEqual(at("git@github.com:acme/app.git", "--hook", "guard"), (4, ""))
        self.assertEqual(at("git@github.com:acme/app.git", "--hook", "invariants"), (4, ""))
        self.assertEqual(at("git@github.com:acme/app.git"), (0, "acme/app\n"))
        self.env["ZSTACK_CONFIG"] = str(self.pkg / "missing.toml")
        self.assertEqual(at("git@github.com:acme/app.git")[0], 1)

    def test_per_repo_hooks_override_top_level(self):
        self.edit("[hooks]\ninvariants = true\nwarm = true\nguard = true\nrelease = true\n",
                  '[hooks]\nguard = false\nwarm = true\n\n[repos."acme/app".hooks]\nguard = true\nwarm = false\n')
        hooks = json.loads(self.run_("get", "hooks").stdout)
        self.assertEqual(hooks, {"invariants": False, "warm": False, "guard": True, "release": False})

    def test_other_labels_prevents_taking_another_machines_items_and_refuses_overlap(self):
        self.edit("labels = []\nunlabelled = true", 'labels = ["mac"]\nother_labels = ["linux"]\nunlabelled = true')
        dump = json.loads(self.run_("dump").stdout)
        self.assertEqual(dump["host"]["all_labels"], ["linux", "mac"])
        code = ("import importlib.util, sys; s = importlib.util.spec_from_file_location('q', sys.argv[1]); "
                "q = importlib.util.module_from_spec(s); s.loader.exec_module(q); pol = q.load(); "
                "print(q.takes(['mac'], pol['host']), q.takes(['linux'], pol['host']), q.takes([], pol['host']))")
        r = subprocess.run([sys.executable, "-c", code, str(self.pkg / "queue.py")], capture_output=True, text=True, env=self.env, timeout=60)
        self.assertEqual((r.returncode, r.stdout), (0, "True False True\n"), r.stderr)
        self.edit("labels = []\nunlabelled = true", 'labels = ["mac", "arm"]\nother_labels = ["arm"]\nunlabelled = true')
        r = self.run_("check")
        self.assertEqual(r.returncode, 1)
        self.assertIn("other_labels overlaps labels on arm", r.stderr)
        self.edit("labels = []\nunlabelled = true", 'labels = ["mac"]\nother_labels = ["x", "x"]\nunlabelled = true')
        r = self.run_("check")
        self.assertEqual(r.returncode, 1)
        self.assertIn("other_labels must be a list of distinct label names", r.stderr)

    def test_effort_belongs_to_one_seat(self):
        self.assertEqual(self.run_("seat", "designer").stdout, "codex gpt-6.1-terra\n")
        for level in ("low", "medium", "high"):
            self.edit('designer = { provider = "codex", model = "gpt-6.1-terra" }',
                      f'designer = {{ provider = "codex", model = "example", effort = "{level}" }}')
            self.assertEqual(self.run_("seat", "designer").stdout, f"codex example {level}\n")
            targets = json.loads(self.run_("targets").stdout)
            self.assertEqual(targets["designer"], {"providerInstanceId": "codex", "model": "example", "options": {"reasoningEffort": level}})
            self.assertNotIn("options", targets["verifier"])
        for bad in ('"unknown"', '""', 'false', '1'):
            self.edit('coding = {', f'coding = {{ effort = {bad},')
            self.assertIn("models.coding must be", self.run_("check").stderr)

    def second_repo(self):
        extra = (
            '\n[repos."acme/tool"]\n'
            'clone = "~/work/tool"\n'
            'root = "~/zstack/acme/tool"\n'
            'labels = []\n'
            'unlabelled = false\n'
            '[repos."acme/tool".people]\n'
            'me = "octo"\n'
            'owner = "Robin"\n'
            'review_only = []\n'
            'skip = []\n'
            '[repos."acme/tool".merge]\n'
            'gate_check = "tool-gate"\n'
            'review_label = "needs-review"\n'
            'preapproved_labels = ["preapproved"]\n'
            'hold_label = "hold"\n'
            '[repos."acme/tool".issues]\n'
            'fixes = "Fixes #{issue}"\n'
            'refs = "Refs #{issue}"\n'
            'salvaged_from = "Salvaged from #{pr}"\n'
            '[repos."acme/tool".review]\n'
            'outside = "salvage"\n'
        )
        (self.pkg / CONFIG_FILE).write_text(SHIPPED + extra)

    def test_a_machine_with_two_repos_picks_by_name_then_by_the_clone_it_runs_in(self):
        self.second_repo()
        r = self.run_("get", "merge.repo")
        self.assertEqual(r.returncode, 1)
        self.assertEqual(r.stderr, "queue: this machine works on acme/app, acme/tool; set ZSTACK_REPO or run from one of their clones\n")
        self.env["ZSTACK_REPO"] = "Acme/Tool"
        self.assertEqual(self.run_("get", "merge.gate_check").stdout, "tool-gate\n")
        self.assertEqual(self.run_("get", "host.clone").stdout, "~/work/tool\n")
        self.assertEqual(json.loads(self.run_("get", "repos").stdout), ["acme/app", "acme/tool"])
        self.env["ZSTACK_REPO"] = "acme/nope"
        self.assertIn("not acme/nope", self.run_("get", "merge.repo").stderr)
        del self.env["ZSTACK_REPO"]
        clone = self.pkg.parent / "clone"
        subprocess.run(["git", "init", "-q", str(clone)], check=True)
        subprocess.run(["git", "-C", str(clone), "remote", "add", "origin", "git@github.com:acme/tool.git"], check=True)
        r = subprocess.run([str(self.pkg / "queue.py"), "get", "merge.repo"], capture_output=True, text=True, env=self.env, cwd=clone)
        self.assertEqual(r.stdout, "acme/tool\n")
        self.assertEqual(self.run_("check").returncode, 0)

    def test_zstack_config_accepts_a_single_file_path_or_a_directory(self):
        alt = self.pkg.parent / "custom.toml"
        alt.write_text(SHIPPED.replace("idle_min = 150", "idle_min = 7"))
        self.env["ZSTACK_CONFIG"] = str(alt)
        self.assertEqual(self.run_("get", "run.idle_min").stdout, "7\n")
        self.assertEqual(self.run_("check").returncode, 0)

    def test_a_repos_own_rules_are_added_to_the_stacks(self):
        base = SHIPPED[:SHIPPED.index('[[repos."acme/app".invariant]]')]
        (self.pkg / CONFIG_FILE).write_text(
            base
            + '[[repos."acme/app".invariant]]\nid = "project-gate"\ntext = "Wait for {merge.gate_check}."\nenforced = "ci"\ntest = "x"\n'
            + '[[repos."acme/app".guidance]]\nid = "project-tone"\ntext = "Be brief."\n'
        )
        out = self.run_("invariants").stdout
        self.assertIn("### In this repo\n\n- Wait for ci-gate.\n", out)
        self.assertNotIn("Be brief.", out)
        self.assertEqual(self.run_("invariants", "project-tone").stdout, "- Be brief.\n")
        self.assertIn("### Always", out)
        self.assertEqual(self.run_("invariants", "project-gate").stdout, "- Wait for ci-gate.\n")
        (self.pkg / CONFIG_FILE).write_text(base)
        self.assertNotIn("### In this repo", self.run_("invariants").stdout)

    def test_check_refuses_a_clone_whose_commits_would_carry_no_identity(self):
        clone = self.pkg.parent / "nameless"
        subprocess.run(["git", "init", "-q", str(clone)], check=True)
        subprocess.run(["git", "-C", str(clone), "remote", "add", "origin", "git@github.com:acme/app.git"], check=True)
        self.edit('clone = "~/work/app"', f'clone = "{clone}"')
        self.env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
        self.assertIn("has no git user.email", self.run_("check").stderr)
        subprocess.run(["git", "-C", str(clone), "config", "--local", "user.email", "dev@example.com"], check=True)
        self.assertEqual(self.run_("check").returncode, 0)

    def test_check_refuses_a_clone_whose_origin_is_not_its_repo(self):
        clone = self.pkg.parent / "elsewhere"
        subprocess.run(["git", "init", "-q", str(clone)], check=True)
        subprocess.run(["git", "-C", str(clone), "config", "--local", "user.email", "dev@example.com"], check=True)
        self.edit('clone = "~/work/app"', f'clone = "{clone}"')
        self.assertIn("is not a clone of acme/app", self.run_("check").stderr)
        subprocess.run(["git", "-C", str(clone), "remote", "add", "origin", "https://github.com/acme/other.git"], check=True)
        self.assertIn("is not a clone of acme/app", self.run_("check").stderr)
        subprocess.run(["git", "-C", str(clone), "remote", "set-url", "origin", "git@github.com:Acme/App.git"], check=True)
        self.assertEqual(self.run_("check").returncode, 0)

    def test_a_repo_with_no_patent_hold_leaves_it_out_and_pushes_freely(self):
        self.edit('[repos."acme/app".patent]', '[repos."acme/app".nopatent]')
        self.assertIn("unknown key acme/app.nopatent", self.run_("check").stderr)
        start, end = SHIPPED.index('[repos."acme/app".patent]'), SHIPPED.index('[repos."acme/app".merge]')
        no_patent = SHIPPED[:start] + SHIPPED[end:]
        (self.pkg / CONFIG_FILE).write_text(no_patent)
        self.assertIn("no key patent.held_words", self.run_("check").stderr)
        inv_start = no_patent.index('[[repos."acme/app".invariant]]')
        inv_end = no_patent.index('id = "text"') - len('[[repos."acme/app".invariant]]\n')
        (self.pkg / CONFIG_FILE).write_text(no_patent[:inv_start] + no_patent[inv_end:])
        self.assertEqual(self.run_("check").returncode, 0)
        self.assertNotIn("patent", json.loads(self.run_("dump").stdout))

    def test_a_missing_key_is_named(self):
        r = self.run_("get", "ci.nope")
        self.assertEqual((r.returncode, r.stderr), (1, "queue: no key ci.nope\n"))

    def test_every_bad_edit_is_refused_with_its_reason(self):
        cases = [
            ("threads = 3", "threads = 0", "run.threads must be a positive integer, not 0"),
            ("threads = 3", 'threads = "3"', "run.threads must be a positive integer, not '3'"),
            ("threads = 3", "threads = true", "run.threads must be a positive integer, not True"),
            ("threads = 3\n", "", "missing run.threads"),
            ("threads = 3", "threads = 3\ntotal = 7", "unknown key run.total"),
            ('outside = "salvage"', 'outside = "salvage"\noutsid = "x"', "unknown key review.outsid"),
            ("schema = 1\n", "schema = 2\n", "schema must be 1, not 2"),
            ("schema = 1\n", "schema = true\n", "schema must be 1, not True"),
            ("verifier = {", "verifer = {", "unknown key models.verifer"),
            ('main = { provider = "claudeAgent", model = "claude-opus-5-5" }\n', "", "missing models.main"),
            ('coding = {', 'explorer = { provider = "codex", model = "gpt-6.1-terra" }\ncoding = {', "unknown key models.explorer"),
            ("guard = true", 'guard = "yes"', "hooks.guard must be true or false"),
            ("guard = true", "guard = true\nlint = true", "unknown key hooks.lint"),
            ('t3 = "t3"\n', "", "missing run.t3"),
            ('t3 = "t3"', 't3 = ""', "run.t3 must be the T3 Code command"),
            ("lost_min = 15\n", "", "missing run.lost_min"),
            ("lost_min = 15", "lost_min = 0", "run.lost_min must be whole minutes"),
            ("lost_min = 15", 'lost_min = "15"', "run.lost_min must be whole minutes"),
            ("lost_min = 15", "lost_min = 2", "run.lost_min must be whole minutes, more than the 120 seconds a start may take, not 2"),
            ("disk_floor_gb = 20\n", "", "missing run.disk_floor_gb"),
            ("disk_floor_gb = 20", "disk_floor_gb = 0", "run.disk_floor_gb must be a positive integer, not 0"),
            ("disk_floor_gb = 20", 'disk_floor_gb = "20G"', "run.disk_floor_gb must be a positive integer, not '20G'"),
            ("schema = 1\n", "schema = 1\nslot = 3\n", "unknown key slot"),
            ('[repos."acme/app".review]\noutside = "salvage"\n', "", "[review] is missing or empty"),
            ('verifier = { provider = "codex", model = "gpt-6.1-terra" }', 'verifier = { provider = "codex" }',
             "models.verifier must be a {provider, model} table with optional effort"),
            ('verifier = { provider = "codex", model = "gpt-6.1-terra" }', "verifier = []", "models.verifier must be"),
            ('verifier = { provider = "codex", model = "gpt-6.1-terra" }',
             'verifier = { provider = "codex", model = "gpt-6.1-terra", fallback = true }', "models.verifier must be"),
            ('[repos."acme/app".people]', '[repos."acme/app".people', "is not TOML"),
            ('me = "octo"', 'me = ""', "people.me must be a login"),
            ('held_words = ["skyhook", "vaultkey", "sealing"]', "held_words = []", "patent.held_words must be a non-empty list"),
            ('held_words = ["skyhook", "vaultkey", "sealing"]', 'held_words = ["tele.port"]', "patent.held_words must be"),
            ('"Cargo.lock", "package-lock.json"', '"a/Cargo.lock", "package-lock.json"', "patent.skip_lockfiles must be"),
            ('private_repo = "acme/app-private"', 'private_repo = "acme/app"', "patent.private_repo must differ"),
            ('private_repo = "acme/app-private"', 'private_repo = "Acme/APP"', "patent.private_repo must differ"),
            ('[repos."acme/app"]', '[repos."acme"]', "repos.acme must be an owner/name table"),
            ("labels = []", 'labels = ["a", "a"]', 'repos."acme/app".labels must be a list of distinct label names'),
            ('review_label = "needs-review"', 'review_label = ""', "merge.review_label must be a label name"),
            ('preapproved_labels = ["preapproved"]', 'preapproved_labels = ["a", "a"]', "merge.preapproved_labels must be a list of distinct"),
            ('preapproved_labels = ["preapproved"]', 'preapproved_labels = ["needs-review"]', "merge.preapproved_labels must all differ"),
            ('hold_label = "hold"', 'hold_label = "needs-review"', "merge.preapproved_labels must all differ"),
            ('hold_label = "hold"', "", "missing merge.hold_label"),
            ('review_only = ["f-teammate"]', 'review_only = "f-teammate"', "people.review_only must be a list of distinct logins"),
            ('skip = ["app/app-agents"]', "", "missing people.skip"),
            ('gate_check = "ci-gate"', "", "missing merge.gate_check"),
            ('fixes = "Fixes #{issue}"', 'fixes = "Fixes #{n}"', "issues.fixes must be one line with {issue} once"),
            ('fixes = "Fixes #{issue}"', "", "missing issues.fixes"),
            ('refs = "Refs #{issue}"', 'refs = "Refs #{n}"', "issues.refs must be one line with {issue} once"),
            ('salvaged_from = "Salvaged from #{pr}"', 'salvaged_from = "Salvaged from {pr}"', "issues.salvaged_from must be"),
            ('url = "https://example.invalid/wake"', 'url = "http://example.invalid/wake"', "wake.url must be an https URL"),
            ('owner = "Robin"', "", "missing people.owner"),
            ('clone = "~/work/app"', 'clone = "work/app"', 'repos."acme/app".clone must be a path from / or ~/'),
        ]
        for old, new, why in cases:
            with self.subTest(new=new or f"drop {old.strip()}"):
                self.edit(old, new)
                r = self.run_("check")
                self.assertEqual(r.returncode, 1, r.stdout)
                self.assertIn(why, r.stderr)

    def test_a_missing_file_is_refused(self):
        (self.pkg / CONFIG_FILE).unlink()
        r = self.run_("check")
        self.assertEqual(r.returncode, 1)
        self.assertIn("cannot read", r.stderr)

    def test_every_reader_refuses_a_config_the_check_rejects(self):
        self.edit("threads = 3", "threads = -1")
        for args in (["seat", "coding"], ["invariants"], ["dump"]):
            with self.subTest(args=args):
                r = self.run_(*args)
                self.assertNotEqual(r.returncode, 0, r.stdout)
                self.assertIn("run.threads must be a positive integer, not -1", r.stderr)
                self.assertNotIn("Traceback", r.stderr)

    def test_a_push_is_refused_without_the_patent_policy(self):
        self.edit('held_words = ["skyhook", "vaultkey", "sealing"]', 'held_words = ["Skyhook"]')
        r = subprocess.run([str(self.pkg / "hooks/pre-push"), "origin", "https://github.com/acme/app"],
                           input=f"refs/heads/x {'a' * 40} refs/heads/x {'0' * 40}\n", capture_output=True, text=True, env=self.env, timeout=60)
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertIn("patent hold: the config is unreadable (patent.held_words must be", r.stderr)
        self.assertNotIn("Traceback", r.stderr)

    def test_a_push_under_a_python_without_tomllib_still_reads_the_patent_policy(self):
        (self.pkg / "notoml").mkdir()
        (self.pkg / "notoml" / "tomllib.py").write_text("raise ModuleNotFoundError(\"No module named 'tomllib'\")\n")
        code = ("import importlib.util, sys; s = importlib.util.spec_from_file_location('pp', sys.argv[1]); "
                "q = importlib.util.module_from_spec(s); s.loader.exec_module(q); print(q.Patent(q.load()).held_hits(['src/sealing.rs'], ''))")
        r = subprocess.run([sys.executable, "-c", code, str(self.pkg / "queue.py")], capture_output=True, text=True,
                           env={**self.env, "PYTHONPATH": str(self.pkg / "notoml")}, timeout=60)
        self.assertEqual((r.returncode, r.stdout), (0, "['src/sealing.rs']\n"), r.stderr)

    def test_the_old_json_configs_are_gone(self):
        for f in ("models.json", "slots.json", "ci.json"):
            self.assertFalse((PKG / "config" / f).exists(), f)


if __name__ == "__main__":
    unittest.main()
