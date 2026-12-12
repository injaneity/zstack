import fcntl
import os
import sys
from pathlib import Path


def scope(group, root):
    available = next(int(line.split()[1]) * 1024 for line in Path("/proc/meminfo").read_text().splitlines() if line.startswith("MemAvailable:"))
    parent = None
    for path in (group, *group.parents):
        if path == root:
            break
        if not parent and path.suffix == ".slice":
            parent = path.name
        for name in ("memory.high", "memory.max"):
            limit = path / name
            if limit.exists() and (value := limit.read_text().strip()) != "max":
                stats = dict(line.split() for line in (path / "memory.stat").read_text().splitlines())
                clean = int(stats["inactive_file"]) - int(stats.get("file_dirty", 0)) - int(stats.get("file_writeback", 0))
                available = min(available, int(value) - int((path / "memory.current").read_text()) + max(0, clean))
    if available <= 0:
        sys.exit("No memory left under the current cgroup limit for the queue model")
    return ["systemd-run", "--user", "--scope", "--collect", "--unit=zstack-queue-model", *([f"--slice={parent}"] if parent else []),
            "-p", f"MemoryMax={available // 2}", "-p", "MemorySwapMax=0", "-p", "CPUQuota=200%"]


if __name__ == "__main__":
    cache = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "zstack"
    cache.mkdir(parents=True, exist_ok=True)
    lock = (cache / "queue-model.lock").open("a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit("A queue model check is already running. No second check started.")
    os.set_inheritable(lock.fileno(), True)
    root = Path("/sys/fs/cgroup")
    args = sys.argv[1:]
    manager = Path(os.environ.get("XDG_RUNTIME_DIR", "/nonexistent")) / "systemd/private"
    if os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted" and (root / "cgroup.controllers").exists() and manager.is_socket():
        group = next(line[3:] for line in Path("/proc/self/cgroup").read_text().splitlines() if line.startswith("0::"))
        os.environ["ZSTACK_MODEL_SERIAL"] = "1"
        args = scope(root / group.lstrip("/"), root) + args
    os.execvp(args[0], args)
