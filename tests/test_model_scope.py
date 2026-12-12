import fcntl
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from model_scope import scope


class ModelScope(unittest.TestCase):
    def test_parent_high_limits_a_child_with_a_larger_max(self):
        if not Path("/proc/meminfo").is_file():
            self.skipTest("Linux memory accounting")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            parent = root / "app.slice"
            child = parent / "worker.scope"
            child.mkdir(parents=True)
            (parent / "memory.high").write_text("1000")
            (parent / "memory.current").write_text("600")
            (parent / "memory.stat").write_text("inactive_file 300\nfile_dirty 90\nfile_writeback 10\n")
            (child / "memory.stat").write_text("inactive_file 0\n")
            (child / "memory.max").write_text("2000")
            (child / "memory.current").write_text("100")
            args = scope(child, root)
            self.assertIn("MemoryMax=300", args)
            self.assertIn("--slice=app.slice", args)
            (parent / "memory.current").write_text("1200")
            with self.assertRaises(SystemExit):
                scope(child, root)

    def test_hosted_runner_uses_the_whole_vm(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = {**os.environ, "XDG_CACHE_HOME": tmp, "RUNNER_ENVIRONMENT": "github-hosted"}
            env.pop("ZSTACK_MODEL_SERIAL", None)
            result = subprocess.run([sys.executable, "-I", Path(__file__).with_name("model_scope.py"), sys.executable,
                                     "-c", "import os; print(os.getenv('ZSTACK_MODEL_SERIAL'))"], env=env, capture_output=True, text=True)
            self.assertEqual(result.stdout.strip(), "None", result.stderr)

    def test_a_second_checkout_does_not_start_a_checker(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp) / "zstack"
            cache.mkdir()
            with (cache / "queue-model.lock").open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                result = subprocess.run([sys.executable, "-I", Path(__file__).with_name("model_scope.py"), "true"],
                                        env={**os.environ, "XDG_CACHE_HOME": tmp}, capture_output=True, text=True)
                self.assertIn("already running", result.stderr)
                self.assertNotEqual(result.returncode, 0)
