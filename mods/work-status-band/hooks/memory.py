#!/usr/bin/env python3
"""CPU, GPU, memory, and disk use of the whole machine, of this session, and of this session together
with the sessions started from it (its children in the desktop app), as JSON for the band.

CPU and GPU are averages over the time since the previous reading (about the band's 15-second
refresh), from counters that only grow: the kernel's CPU ticks (busy over all ticks, every core),
each process's CPU time, and each GPU client's accumulated GPU time. The counters of each reading
are kept in the shared cache, so the next one subtracts them. With no usable previous reading
(the first one, or one older than INTERVAL_MAX seconds) the counters are read one second apart.
Memory is a level, read at the moment: the machine's is 100 minus memory_pressure's free percentage.
Disk is the free space of the data volume (statvfs; purgeable space is not counted as free).

The session is the Claude Code CLI process that started this script (found by walking
up the parent processes) together with every process under it: shells, scripts, MCP
servers, subagents. Its memory share is its total resident memory over the machine's RAM; its CPU share is
the sum of its processes' CPU use over all logical cores, so it compares with the machine's.
Its GPU share is the GPU time its processes used over about one second (ioreg's per-client
accumulatedGPUTime), over that second; the machine's is the GPU's own Device Utilization %.
A child counts while its CLI process runs (found by CLAUDE_CODE_HOST_SESSION_ID in its environment).

The machine-wide readings (top, ioreg, ps, memory_pressure) are the same for every session, so they
are taken by one process at a time and shared for MACHINE_MAX_AGE seconds (family.cached_json);
each session only works out its own share from them. With many sessions open, sampling them once
per session every 15 seconds kept several cores busy.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import time
from pathlib import Path

HOST_ID = re.compile(r"CLAUDE_CODE_HOST_SESSION_ID=(local_[\w-]+)")
SESSION_PROC = re.compile(r"/claude-code/[^ ]+/claude(\s|$)|(^|/)claude(\s|$)")
MACHINE_MAX_AGE = 10
# A previous reading older than this is not averaged over (the band was idle); 1 second is sampled.
INTERVAL_MAX = 300
INTERVAL_MIN = 2
DATA_VOLUME = "/System/Volumes/Data"


def run(cmd: list[str]) -> str:
    return subprocess.run(cmd, capture_output=True, text=True, timeout=20, check=True).stdout


def cpu_seconds(text: str) -> float:
    """ps's cumulative CPU time ('12:34.56', '1:02:03.04', '2-01:02:03') in seconds."""
    days, _, clock = text.rpartition("-")
    total = 0.0
    for part in clock.split(":"):
        total = total * 60 + float(part)
    return total + (int(days) * 86400 if days.isdigit() else 0)


def processes(with_times: bool = False):
    """pid -> (ppid, rss_kb, args), pid -> CPU percent of one core (ps's decaying average), and,
    with_times, pid -> CPU seconds used so far."""
    table, cpu, used = {}, {}, {}
    for line in run(["ps", "-axo", "pid=,ppid=,rss=,pcpu=,time=,args="]).splitlines():
        parts = line.split(None, 5)
        if len(parts) >= 5 and parts[0].isdigit() and parts[1].isdigit():
            pid = int(parts[0])
            table[pid] = (int(parts[1]), int(parts[2]) if parts[2].isdigit() else 0,
                          parts[5] if len(parts) > 5 else "")
            try:
                cpu[pid] = float(parts[3])
            except ValueError:
                cpu[pid] = 0.0
            try:
                used[pid] = cpu_seconds(parts[4])
            except ValueError:
                pass
    return (table, cpu, used) if with_times else (table, cpu)


def cpu_ticks() -> list[int] | None:
    """The kernel's CPU ticks since boot over every core: user, system, idle, nice."""
    try:
        import ctypes
        import ctypes.util

        libc = ctypes.CDLL(ctypes.util.find_library("c"))
        libc.mach_host_self.restype = ctypes.c_uint
        info, count = (ctypes.c_uint * 4)(), ctypes.c_uint(4)
        if libc.host_statistics(libc.mach_host_self(), 3, ctypes.byref(info), ctypes.byref(count)) != 0:
            return None  # 3 is HOST_CPU_LOAD_INFO
        return list(info)
    except (OSError, AttributeError):
        return None


def busy_pct(before: list[int] | None, after: list[int] | None) -> float | None:
    """The share of CPU ticks between two readings that were not idle."""
    if not before or not after or len(before) != 4 or len(after) != 4:
        return None
    delta = [b - a for a, b in zip(before, after)]
    total = sum(delta)
    if total <= 0 or min(delta) < 0:
        return None
    return round((total - delta[2]) * 100 / total, 1)


def disk() -> tuple[int | None, int | None]:
    """Free and total bytes of the data volume (the startup disk's user data)."""
    for path in (DATA_VOLUME, "/"):
        try:
            st = os.statvfs(path)
            return st.f_bavail * st.f_frsize, st.f_blocks * st.f_frsize
        except OSError:
            continue
    return None, None


def gpu_times() -> dict[int, int]:
    """pid -> GPU time used so far (ns), summed over the process's GPU clients."""
    try:
        out = run(["ioreg", "-r", "-c", "AGXDeviceUserClient", "-l", "-w0"])
    except (OSError, subprocess.SubprocessError):
        return {}
    used: dict[int, int] = {}
    pid = None
    for line in out.splitlines():
        m = re.search(r'"IOUserClientCreator" = "pid (\d+),', line)
        if m:
            pid = int(m.group(1))
        elif pid is not None and '"AppUsage"' in line:
            used[pid] = used.get(pid, 0) + sum(int(n) for n in re.findall(r'"accumulatedGPUTime"=(\d+)', line))
    return used


def system_gpu_pct() -> float | None:
    try:
        out = run(["ioreg", "-r", "-d", "1", "-c", "IOAccelerator", "-w0"])
    except (OSError, subprocess.SubprocessError):
        return None
    found = [float(v) for v in re.findall(r'"Device Utilization %"=(\d+)', out)]
    return max(found) if found else None


def host_ids(table: dict[int, tuple[int, int, str]]) -> dict[str, int]:
    """The app's session id -> the pid of its CLI process, for every running session."""
    pids = [pid for pid, (_, _, args) in table.items() if SESSION_PROC.search(args)]
    if not pids:
        return {}
    try:
        out = run(["ps", "-E", "-ww", "-o", "pid=,command=", "-p", ",".join(map(str, pids))])
    except (OSError, subprocess.SubprocessError):
        return {}
    found: dict[str, int] = {}
    for line in out.splitlines():
        head = line.split(None, 1)
        m = HOST_ID.search(line)
        if m and head and head[0].isdigit():
            found.setdefault(m.group(1), int(head[0]))
    return found


def session_root(table: dict[int, tuple[int, int, str]], start: int) -> int | None:
    pid, seen = start, set()
    while pid in table and pid not in seen and pid > 1:
        seen.add(pid)
        if SESSION_PROC.search(table[pid][2]):
            return pid
        pid = table[pid][0]
    return None


def tree(table: dict[int, tuple[int, int, str]], root: int, skip: int | set[int]) -> list[int]:
    skip = skip if isinstance(skip, set) else {skip}
    children: dict[int, list[int]] = {}
    for pid, (ppid, _, _) in table.items():
        children.setdefault(ppid, []).append(pid)
    found, stack = [], [root]
    while stack:
        pid = stack.pop()
        if pid not in skip:
            found.append(pid)
        stack.extend(children.get(pid, []))
    return found


def load_family():
    family = __import__("importlib.util").util
    spec = family.spec_from_file_location("band_family", Path(__file__).with_name("family.py"))
    module = family.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def children_of(module, running: dict[str, int], root: int | None) -> tuple[int, list[int]]:
    """How many sessions were started from this one, and the CLI pids of those running now."""
    try:
        me = os.environ.get(module.HOST_ID) or next((k for k, v in running.items() if v == root), None)
        rows = module.children(module.spawned_records(), me)
        return len(rows), [running[r["sessionId"]] for r in rows if r["sessionId"] in running]
    except Exception:
        return 0, []


def previous_counters(path: Path, now: float) -> dict | None:
    """The counters of the last shared reading, when it is recent enough to average over."""
    try:
        counters = json.loads(path.read_text(encoding="utf-8")).get("counters")
    except (OSError, ValueError, AttributeError):
        return None
    if not isinstance(counters, dict) or not isinstance(counters.get("t"), (int, float)):
        return None
    return counters if INTERVAL_MIN <= now - counters["t"] <= INTERVAL_MAX else None


def grown(after: dict, before: dict) -> dict:
    """Per pid, what a counter grew by; a pid not in the earlier reading started since, so all of it."""
    return {pid: v - before.get(pid, 0) for pid, v in after.items() if v > before.get(pid, 0)}


def machine(previous_file: Path | None = None) -> dict:
    """The readings every session shares; JSON-ready, so pids are strings."""
    mem_bytes = int(run(["sysctl", "-n", "hw.memsize"]).strip())
    m = re.search(r"memory free percentage:\s*(\d+)%", run(["memory_pressure"]))
    cores = int(run(["sysctl", "-n", "hw.logicalcpu"]).strip()) or 1
    prev = previous_counters(previous_file, time.time()) if previous_file else None
    if prev is None:
        # Nothing to average over: read the counters one second apart.
        ticks_before, gpu_before, t0 = cpu_ticks(), gpu_times(), time.time()
        time.sleep(1)
        prev = {"t": t0, "ticks": ticks_before, "gpuNs": {str(k): v for k, v in gpu_before.items()}, "cpuSec": None}
    ticks, gpu_now, now = cpu_ticks(), gpu_times(), time.time()
    table, pcpu, used = processes(with_times=True)
    seconds = now - prev["t"]
    gpu = grown({str(k): v for k, v in gpu_now.items()}, prev.get("gpuNs") or {})
    if prev.get("cpuSec"):
        # Each process's CPU over the interval, in percent of one core.
        cpu = {pid: round(d * 100 / seconds, 2) for pid, d in grown({str(k): v for k, v in used.items()}, prev["cpuSec"]).items()}
    else:
        cpu = {str(pid): v for pid, v in pcpu.items()}
    gpu_system = min(100.0, round(sum(gpu.values()) / (seconds * 1e9) * 100, 1)) if gpu_now else system_gpu_pct()
    free, total = disk()
    return {
        "memBytes": mem_bytes,
        "systemPct": 100 - int(m.group(1)) if m else None,
        "cores": cores,
        "cpuSystemPct": busy_pct(prev.get("ticks"), ticks),
        "gpuSystemPct": gpu_system,
        "gpuSeconds": seconds,
        "intervalSec": round(seconds, 1),
        "diskFreeBytes": free,
        "diskTotalBytes": total,
        "gpu": gpu,
        "procs": {str(pid): [ppid, rss, args[:400], cpu.get(str(pid), 0.0)] for pid, (ppid, rss, args) in table.items()},
        "hosts": host_ids(table),
        "sampler": os.getpid(),
        "counters": {"t": now, "ticks": ticks, "gpuNs": {str(k): v for k, v in gpu_now.items()},
                     "cpuSec": {str(k): v for k, v in used.items()}},
    }


def main() -> None:
    family_module = load_family()
    snap = family_module.cached_json("machine.json", MACHINE_MAX_AGE,
                                     lambda: machine(family_module.CACHE_DIR / "machine.json"))
    table = {int(pid): (row[0], row[1], row[2]) for pid, row in snap["procs"].items()}
    cpu = {int(pid): row[3] for pid, row in snap["procs"].items()}
    root = session_root(table, os.getppid())
    if root is None:
        # A session newer than the shared reading: read the process table again for it alone.
        table, cpu = processes()
        root = session_root(table, os.getppid())
    skip = {os.getpid(), int(snap.get("sampler") or 0)}
    pids = tree(table, root, skip) if root else None
    gpu = {int(pid): ns for pid, ns in snap["gpu"].items()}
    cores, mem_bytes, seconds = snap["cores"], snap["memBytes"], snap.get("gpuSeconds")

    def use(group: list[int] | None) -> dict:
        if group is None:
            return {"cpu": None, "mem": None, "mb": None, "gpu": None}
        kb = sum(table[pid][1] for pid in group if pid in table)
        gpu_ns = sum(gpu.get(pid, 0) for pid in group)
        return {
            "cpu": round(sum(cpu.get(pid, 0.0) for pid in group) / cores, 1),
            "mem": round(kb * 1024 * 100 / mem_bytes, 1),
            "mb": round(kb / 1024),
            "gpu": round(gpu_ns / (seconds * 1e9) * 100, 1) if seconds else None,
        }

    mine = use(pids)
    count, child_roots = children_of(family_module, snap["hosts"], root) if root else (0, [])
    family = None
    if count:
        group = set(pids or [])
        for child in child_roots:
            group.update(tree(table, child, skip))
        family = {"count": count, "running": len(child_roots), **use(sorted(group))}
    print(json.dumps({
        "systemPct": snap["systemPct"],
        "sessionPct": mine["mem"],
        "sessionMb": mine["mb"],
        "cpuSystemPct": snap["cpuSystemPct"],
        "cpuSessionPct": mine["cpu"],
        "gpuSystemPct": snap["gpuSystemPct"],
        "gpuSessionPct": mine["gpu"],
        "intervalSec": snap.get("intervalSec"),
        "diskFreeBytes": snap.get("diskFreeBytes"),
        "diskTotalBytes": snap.get("diskTotalBytes"),
        "family": family,
    }))


if __name__ == "__main__":
    main()
