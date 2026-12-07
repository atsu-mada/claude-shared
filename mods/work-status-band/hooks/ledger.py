"""Weekly usage ledger shared between Macs, and the estimate of the weekly limit in dollars.

The weekly limit is reported in whole percent. Each Mac writes, for each weekly window
(reset to reset), its API-equivalent Claude Code spend in 5-minute buckets and the moments
the reported percent stepped up, to its own file in a private Git repository:

    <config>/data/usage-ledger/weeks/<week start, JST date>/<host>.json

Every Mac reads all hosts' files, adds their spend, and fits the dollars per 1% from the
steps (the spend when the percent reached each whole number). The current spend over that
rate gives the percent to one decimal, kept inside the reported whole percent:

    <config>/data/work-status/weekly-estimate.json

Usage: python3 -I ledger.py run <config dir> [--min-interval SECONDS] [--no-push]
       python3 -I ledger.py estimate <config dir>

`run` writes this host's files for the current and previous week, commits and pushes them,
pulls the other hosts' files, and writes the estimate. It skips when another run is going
or the last one is younger than --min-interval (default 600). Spend from claude.ai chats
and other places with no local transcript is not counted.
"""
from __future__ import annotations

import datetime as dt
import fcntl
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

BUCKET_MIN = 5
WEEK = dt.timedelta(days=7)
JST = dt.timezone(dt.timedelta(hours=9))
LEDGER_DIR = "data/usage-ledger"
READINGS = "data/work-status/weekly-readings.json"
ESTIMATE = "data/work-status/weekly-estimate.json"
STATE = "data/work-status/ledger-state.json"
LOCK = "data/work-status/ledger.lock"
# Steps of this week weigh as much as this many steps of the weeks before, until they outnumber them.
PRIOR_STEPS = 3
PRIOR_WEEKS = 4


def utc(text: str) -> dt.datetime:
    return dt.datetime.fromisoformat(text.replace("Z", "+00:00")).astimezone(dt.timezone.utc)


def iso(t: dt.datetime) -> str:
    return t.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def host_id() -> str:
    try:
        name = subprocess.run(["scutil", "--get", "LocalHostName"], capture_output=True, text=True, timeout=10).stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        name = ""
    return re.sub(r"[^a-z0-9-]+", "-", (name or os.uname().nodename.split(".")[0]).lower()).strip("-") or "unknown"


def week_name(start: dt.datetime) -> str:
    return start.astimezone(JST).strftime("%Y-%m-%d")


def readings(config: Path) -> list[dict]:
    """The weekly readings the band kept, oldest first, one per change."""
    try:
        raw = json.loads((config / READINGS).read_text())
    except (OSError, ValueError):
        return []
    out: list[dict] = []
    for r in raw if isinstance(raw, list) else []:
        for limit in r.get("limits") or []:
            if limit.get("kind") != "seven_day" or not limit.get("resetsAt"):
                continue
            try:
                out.append({"at": utc(r["at"]), "percent": float(limit["percentUsed"]), "resetsAt": utc(limit["resetsAt"])})
            except (KeyError, TypeError, ValueError):
                continue
    out.sort(key=lambda x: x["at"])
    return out


def steps_of(reads: list[dict], reset: dt.datetime) -> list[dict]:
    """The first time each whole percent was seen in a week, when it was one more than the highest
    seen before (a late reading from another session that goes back is ignored), with the reading
    before it."""
    week = [r for r in reads if r["resetsAt"] == reset]
    out = []
    top = None
    last = None
    for r in week:
        if top is not None and r["percent"] == top + 1:
            out.append({"at": iso(r["at"]), "before": iso(last["at"]), "percent": int(r["percent"])})
        if top is None or r["percent"] > top:
            top = r["percent"]
        last = r
    return out


def spend(config: Path, start: dt.datetime, end: dt.datetime) -> tuple[dict[str, float], dict[str, float]]:
    """API-equivalent USD of this Mac's Claude Code requests in [start, end): per 5-minute bucket
    (keyed by the bucket's start) and per model."""
    sys.path.insert(0, str(config / "src/work_status_pace"))
    import weights  # noqa: E402  (the band's pricing of a request)

    pricing = json.loads((config / "config/pricing.json").read_text()).get("models", {})
    buckets: dict[str, float] = {}
    models: dict[str, float] = {}
    seen: set[str] = set()
    for path in (config / "projects").rglob("*.jsonl"):
        try:
            if path.stat().st_mtime < start.timestamp():
                continue
            lines = path.open(encoding="utf-8", errors="replace")
        except OSError:
            continue
        with lines:
            for line in lines:
                if '"usage"' not in line:
                    continue
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                message = entry.get("message")
                if entry.get("type") != "assistant" or not isinstance(message, dict):
                    continue
                usage, model, stamp = message.get("usage"), message.get("model") or "", entry.get("timestamp")
                if not isinstance(usage, dict) or model == "<synthetic>" or not stamp:
                    continue
                key = message.get("id") or entry.get("uuid")
                if key in seen:
                    continue
                seen.add(key)
                try:
                    at = utc(stamp)
                except ValueError:
                    continue
                if not (start <= at < end):
                    continue
                usd = weights.request_usd(pricing, model, usage)
                if usd <= 0:
                    continue
                slot = at.replace(minute=at.minute - at.minute % BUCKET_MIN, second=0, microsecond=0)
                buckets[iso(slot)] = buckets.get(iso(slot), 0.0) + usd
                family = re.sub(r"-\d{8}$", "", model)
                models[family] = models.get(family, 0.0) + usd
    return {k: round(v, 6) for k, v in sorted(buckets.items())}, {k: round(v, 4) for k, v in sorted(models.items())}


def write_host(config: Path, host: str, reset: dt.datetime, reads: list[dict]) -> Path:
    start = reset - WEEK
    buckets, models = spend(config, start, reset)
    path = config / LEDGER_DIR / "weeks" / week_name(start) / f"{host}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    body = {
        "host": host,
        "weekStart": iso(start),
        "resetsAt": iso(reset),
        "updatedAt": iso(dt.datetime.now(dt.timezone.utc)),
        "bucketMinutes": BUCKET_MIN,
        "usd": round(sum(buckets.values()), 4),
        "models": models,
        "steps": steps_of(reads, reset),
        "buckets": buckets,
    }
    old = None
    try:
        old = json.loads(path.read_text())
    except (OSError, ValueError):
        pass
    # Keep steps written earlier (the readings file holds only the last readings).
    if isinstance(old, dict):
        known = {s["percent"]: s for s in old.get("steps") or []}
        for s in body["steps"]:
            known.setdefault(s["percent"], s)
        body["steps"] = sorted(known.values(), key=lambda s: s["percent"])
        if {k: v for k, v in old.items() if k != "updatedAt"} == {k: v for k, v in body.items() if k != "updatedAt"}:
            return path
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(body, ensure_ascii=False, indent=0) + "\n")
    os.replace(tmp, path)
    return path


def git(repo: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, timeout=120)


def publish(config: Path, host: str, push: bool) -> str:
    repo = config / LEDGER_DIR
    if not (repo / ".git").exists():
        return "no ledger repository"
    git(repo, "add", "-A", "weeks")
    if git(repo, "diff", "--cached", "--quiet").returncode != 0:
        git(repo, "commit", "-q", "-m", f"data: {host} usage {dt.datetime.now(JST):%Y-%m-%d %H:%M}")
    if not push:
        return "committed"
    pull = git(repo, "pull", "-q", "--rebase")
    if pull.returncode != 0:
        git(repo, "rebase", "--abort")
        return "pull failed: " + (pull.stderr.strip().splitlines() or ["?"])[-1]
    out = git(repo, "push", "-q")
    return "pushed" if out.returncode == 0 else "push failed: " + (out.stderr.strip().splitlines() or ["?"])[-1]


def load_week(config: Path, start: dt.datetime) -> list[dict]:
    folder = config / LEDGER_DIR / "weeks" / week_name(start)
    out = []
    for p in sorted(folder.glob("*.json")):
        try:
            out.append(json.loads(p.read_text()))
        except (OSError, ValueError):
            continue
    return out


def cumulative(hosts: list[dict]):
    """Spend of all hosts up to a time, spreading each bucket evenly over its minutes."""
    slots: dict[dt.datetime, float] = {}
    for h in hosts:
        for k, v in (h.get("buckets") or {}).items():
            t = utc(k)
            slots[t] = slots.get(t, 0.0) + v
    ordered = sorted(slots.items())
    width = dt.timedelta(minutes=BUCKET_MIN)

    def at(t: dt.datetime) -> float:
        total = 0.0
        for start, usd in ordered:
            if start + width <= t:
                total += usd
            elif start < t:
                total += usd * (t - start) / width
            else:
                break
        return total

    return at


def week_rate(hosts: list[dict]) -> tuple[float | None, int]:
    """Dollars per 1% from a week's steps (least squares through zero), and the number of steps."""
    at = cumulative(hosts)
    steps: dict[int, dict] = {}
    for h in hosts:
        for s in h.get("steps") or []:
            if s["percent"] not in steps or s["at"] < steps[s["percent"]]["at"]:
                steps[s["percent"]] = s
    # The spend when the new whole percent was first seen. The crossing came at or before it, but
    # with no use in between the spend did not move (only the request that showed it was added).
    pairs = [(p, at(utc(s["at"]))) for p, s in steps.items() if p > 0]
    if not pairs:
        return None, 0
    return sum(p * c for p, c in pairs) / sum(p * p for p, _ in pairs), len(pairs)


def estimate(config: Path) -> dict:
    reads = readings(config)
    now = dt.datetime.now(dt.timezone.utc)
    current = [r for r in reads if r["resetsAt"] > now]
    if not current:
        return {"ok": False, "reason": "no weekly reading for the current week"}
    latest = current[-1]
    reset = latest["resetsAt"]
    hosts = load_week(config, reset - WEEK)
    rate, n = week_rate(hosts)
    prior_rates = []
    for back in range(1, PRIOR_WEEKS + 1):
        r, m = week_rate(load_week(config, reset - WEEK * (back + 1)))
        if r:
            prior_rates.append((r, m))
    prior = sum(r * m for r, m in prior_rates) / sum(m for _, m in prior_rates) if prior_rates else None
    if rate and prior and n < PRIOR_STEPS:
        used_rate = (rate * n + prior * (PRIOR_STEPS - n)) / PRIOR_STEPS
    else:
        used_rate = rate or prior
    usd_now = cumulative(hosts)(now)
    result = {
        "ok": used_rate is not None,
        "at": iso(now),
        "weekStart": iso(reset - WEEK),
        "resetsAt": iso(reset),
        "reported": latest["percent"],
        "reportedAt": iso(latest["at"]),
        "usdNow": round(usd_now, 2),
        "usdPerPercent": round(used_rate, 3) if used_rate else None,
        "weekLimitUsd": round(used_rate * 100, 1) if used_rate else None,
        "steps": n,
        "priorUsdPerPercent": round(prior, 3) if prior else None,
        "hosts": [{"host": h.get("host"), "updatedAt": h.get("updatedAt"), "usd": h.get("usd")} for h in hosts],
    }
    if used_rate:
        raw = usd_now / used_rate
        floor = latest["percent"]
        # Never below the reported whole percent, never at the next one.
        result["raw"] = round(raw, 2)
        result["estimate"] = round(min(max(raw, floor), floor + 0.9), 1)
    return result


def write_json(path: Path, body: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(body, ensure_ascii=False, indent=1) + "\n")
    os.replace(tmp, path)


def run(config: Path, min_interval: float, push: bool) -> dict:
    (config / LOCK).parent.mkdir(parents=True, exist_ok=True)
    with open(config / LOCK, "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return {"skipped": "another run is going"}
        try:
            state = json.loads((config / STATE).read_text())
        except (OSError, ValueError):
            state = {}
        if time.time() - float(state.get("lastRun") or 0) < min_interval:
            return {"skipped": "ran recently"}
        reads = readings(config)
        host = host_id()
        now = dt.datetime.now(dt.timezone.utc)
        resets = sorted({r["resetsAt"] for r in reads if r["resetsAt"] > now})
        written = []
        if resets:
            reset = resets[-1]
            for r in (reset - WEEK, reset):
                written.append(str(write_host(config, host, r, reads)))
        status = publish(config, host, push)
        result = estimate(config)
        write_json(config / ESTIMATE, result)
        write_json(config / STATE, {"lastRun": time.time(), "host": host, "publish": status, "written": written})
        return {"host": host, "publish": status, "written": written, "estimate": result}


def main(argv: list[str]) -> int:
    if len(argv) < 3 or argv[1] not in {"run", "estimate"}:
        print(__doc__, file=sys.stderr)
        return 2
    config = Path(argv[2]).expanduser()
    if argv[1] == "estimate":
        result = estimate(config)
        write_json(config / ESTIMATE, result)
        print(json.dumps(result, ensure_ascii=False, indent=1))
        return 0
    interval = 600.0
    if "--min-interval" in argv:
        interval = float(argv[argv.index("--min-interval") + 1])
    print(json.dumps(run(config, interval, "--no-push" not in argv), ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
