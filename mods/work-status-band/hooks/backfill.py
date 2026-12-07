"""One-time backfill of generation spending that the transcripts alone do not show.

Run from usage.py (`usage.py backfill <config dir> <CLI session id>`) by the band on the person's
first prompt in a session after the band loads. It reads that session and every session started
from it (their children too), and:

1. Files: a generation script run with its API key (Seedance on BytePlus, Gemini) whose output went
   to a file (`> run.log`, `tee`, a background run's output file) is read back, and each finished
   job is written to the generation ledger, keyed by its task id where the file names one.
2. Chrome: services driven in Chrome (PixVerse, Midjourney, Suno, Kling, Hailuo, TapNow, Higgsfield)
   leave no cost in the transcript. Sessions that worked on such a site and logged nothing for it
   are listed as pending, with their time span, so Claude can ask the person once and read the
   service's own usage records.

Idempotent: ledger lines are unique per (service, job), so a second run adds only what is new.
The result is kept in data/work-status/backfill.json and printed as JSON.
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path

REDIRECT = re.compile(r"(?:^|[\s;&|(])(?:\d|&)?>>?[ \t]*(?!&)(['\"]?)([^\s;&|<>'\"]+)\1")
TEE = re.compile(r"\btee\s+(?:-a\s+)?(['\"]?)([^\s;&|<>'\"]+)\1")
CD = re.compile(r"(?:^|[;&|(]\s*|\n\s*)cd\s+(['\"]?)([^\s;&|'\"]+)\1")
ASSIGN = re.compile(r"(?:^|[\s;&(])([A-Za-z_]\w*)=(['\"]?)([^\s;&|'\"]+)\2")
LOOP = re.compile(r"\bfor\s+([A-Za-z_]\w*)\s+in\s+([^;\n]+?)\s*;\s*do\b")
BACKGROUND_OUTPUT = re.compile(r"[Oo]utput is being written to:?\s*(\S+)")

# Seedance batch logs: "A001 submitted cgt-…" then "A001 saved A001_v01.mp4 3011068 tokens 154120 $0.99".
SUBMITTED = re.compile(r"(\S+)\s+submitted\s+(cgt-[\w-]+)")
SAVED = re.compile(r"(\S+)\s+saved\b[^\n]*?\btokens\W{1,3}(\d+)")
MAX_FILE_BYTES = 30_000_000

# Sites of generation services driven in Chrome, and the Chrome actions that can start a job there.
CHROME_SITES = {
    "pixverse": re.compile(r"pixverse\.ai"),
    "midjourney": re.compile(r"midjourney\.com"),
    "suno": re.compile(r"suno\.(?:com|ai)"),
    "kling": re.compile(r"klingai\.com|kling\.ai"),
    "minimax": re.compile(r"hailuoai\.(?:video|com)|minimax(?:i)?\.(?:io|com)"),
    "tapnow": re.compile(r"tapnow\.ai"),
    "higgsfield": re.compile(r"higgsfield\.ai"),
}
CHROME_TOOL = re.compile(r"^mcp__(?:claude-in-chrome|Control_Chrome)__")
CHROME_ACTION = re.compile(r"__(?:computer|browser_batch|javascript_tool|execute_javascript|form_input|file_upload|find)$")
CHROME_NAVIGATE = re.compile(r"__(?:navigate|open_url|tabs_create_mcp|switch_to_tab)$")


def expand(path: str, values: dict[str, str]) -> str | None:
    def var(m: re.Match) -> str:
        return values.get(m.group(1) or m.group(2), m.group(0))

    path = re.sub(r"\$\{(\w+)\}|\$(\w+)", var, path)
    if "$" in path or "`" in path or path.startswith("/dev/"):
        return None
    if path.startswith("~"):
        path = str(Path.home()) + path[1:]
    return path


def output_files(command: str, cwd: str) -> list[Path]:
    """Files a command wrote its output to, resolved against the working directory it had there."""
    values = {"HOME": str(Path.home())}
    for m in ASSIGN.finditer(command):
        values.setdefault(m.group(1), m.group(3))
    # A loop over plain words ("for j in J1 J2 J3; do ... > jobs_$j.log") writes one file per word.
    loops = [(m.group(1), m.group(2).split()) for m in LOOP.finditer(command)]
    found = []
    for m in [*REDIRECT.finditer(command), *TEE.finditer(command)]:
        variants = [values]
        for name, words in loops:
            if re.search(rf"\$\{{?{name}\b", m.group(2)) and all(re.fullmatch(r"[\w.-]+", w) for w in words):
                variants = [{**v, name: w} for v in variants for w in words]
        for vals in variants:
            target = expand(m.group(2), vals)
            if not target or target.isdigit():
                continue
            base = cwd
            for c in CD.finditer(command[: m.start()]):
                moved = expand(c.group(2), vals)
                if moved:
                    base = moved if moved.startswith("/") else str(Path(base) / moved)
            path = Path(target if target.startswith("/") else str(Path(base) / target))
            if path not in found:
                found.append(path)
    return found


def read_text(path: Path) -> str:
    try:
        if path.stat().st_size > MAX_FILE_BYTES:
            return ""
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def jobs_in(usage, service: str, path: Path) -> list[dict]:
    """The finished jobs a script's output file records: job key, amount, and the token split."""
    text = read_text(path)
    out: list[dict] = []
    if not text:
        return out
    if service == "byteplus":
        tasks = {m.group(1): m.group(2) for m in SUBMITTED.finditer(text)}
        for m in SAVED.finditer(text):
            job = m.group(1)
            out.append({"job": tasks.get(job) or f"{path}#{job}", "amount": float(m.group(2))})
        if not out and "completion_tokens" in text:
            task = ""
            for i, m in enumerate(usage.BYTEPLUS_JOB.finditer(text)):
                if m.group(1):
                    task = m.group(1)
                elif m.group(2):
                    out.append({"job": task or f"{path}#{i}", "amount": float(m.group(2))})
                    task = ""
    elif service == "gemini":
        for i, m in enumerate(usage.GEMINI_USAGE.finditer(text)):
            tokens_in, tokens_out = float(m.group(1)), float(m.group(2))
            out.append({"job": f"{path}#{i}", "amount": tokens_in + tokens_out, "split": [tokens_in, tokens_out]})
        for m in usage.GEMINI_IMAGE.finditer(text):
            out.append({"job": m.group(1), "amount": 1.0, "service": "gemini-image"})
    return out


class Scan:
    """One session's transcript files: keyed runs that wrote to files, Chrome work per site, and
    the services it logged."""

    def __init__(self, usage, session_id: str):
        self.usage = usage
        self.session_id = session_id
        self.keyed: set[str] = set()
        self.runs: dict[str, tuple[str, str, str]] = {}  # tool_use id -> (service, cwd, time)
        self.files: list[tuple[str, Path, str]] = []  # (service, file, time)
        self.site: str | None = None
        self.chrome: dict[str, dict] = {}  # service -> {"first", "last", "actions"}
        self.logged: set[str] = set()

    def read(self, path: Path) -> None:
        usage = self.usage
        created = usage.born(path)
        try:
            lines = path.open(encoding="utf-8", errors="replace")
        except OSError:
            return
        with lines:
            for line in lines:
                if '"tool_use"' not in line and '"tool_result"' not in line:
                    continue
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                message = entry.get("message")
                content = message.get("content") if isinstance(message, dict) else None
                if not isinstance(content, list) or not usage.own(entry, self.session_id, created):
                    continue
                when = entry.get("timestamp") if isinstance(entry.get("timestamp"), str) else ""
                cwd = entry.get("cwd") if isinstance(entry.get("cwd"), str) else str(Path.home())
                for block in content:
                    if not isinstance(block, dict):
                        continue
                    if block.get("type") == "tool_use":
                        self.use(block, when, cwd)
                    elif block.get("type") == "tool_result":
                        self.result(block)

    def use(self, block: dict, when: str, cwd: str) -> None:
        usage = self.usage
        name = block.get("name") or ""
        data = block.get("input") if isinstance(block.get("input"), dict) else {}
        if name == "Bash":
            command = data.get("command") if isinstance(data.get("command"), str) else ""
            for m in usage.LOG_COMMAND.finditer(command):
                self.logged.add(m.group(1))
            for m in usage.KEY_USED.finditer(command):
                for service in usage.KEYED:
                    if service in m.group(1).lower():
                        self.keyed.add(service)
            lower = command.lower()
            if usage.NOT_A_RUN.match(command):
                return
            for service, runs in (("byteplus", usage.RUNS_BYTEPLUS), ("gemini", usage.RUNS_GEMINI)):
                if service in self.keyed and runs.search(lower) and "run_with_key" in lower:
                    self.runs[block.get("id") or ""] = (service, cwd, when)
                    for target in output_files(command, cwd):
                        self.files.append((service, target, when))
            return
        if not CHROME_TOOL.search(name):
            return
        text = json.dumps(data, ensure_ascii=False)
        named = next((s for s, site in CHROME_SITES.items() if site.search(text)), None)
        if CHROME_NAVIGATE.search(name):
            self.site = named
            return
        service = named or self.site
        if service and CHROME_ACTION.search(name):
            seen = self.chrome.setdefault(service, {"first": when, "last": when, "actions": 0})
            seen["last"] = when or seen["last"]
            seen["actions"] += 1

    def result(self, block: dict) -> None:
        run = self.runs.pop(block.get("tool_use_id") or "", None)
        if not run:
            return
        m = BACKGROUND_OUTPUT.search(self.usage.result_text(block.get("content")))
        if m:
            self.files.append((run[0], Path(m.group(1).rstrip(".")), run[2]))


def backfill(usage, config_dir: Path, session_id: str) -> dict:
    mine, family = usage.family_entries(config_dir, session_id)
    transcript = usage.find_transcript(config_dir, session_id)
    if transcript is None:
        return {"children": 0, "found": 0, "added": 0, "pending": []}
    me = (mine or {}).get("sessionId") or os.environ.get(usage.HOST_ENV)
    sessions = [(session_id, transcript, me, (mine or {}).get("title") or "this session"), *family]
    ledger = usage.read_ledger(config_dir)
    entries: list[dict] = []
    pending: list[dict] = []
    files_read = 0
    for cli_id, path, local, title in sessions:
        scan = Scan(usage, cli_id)
        for p in [path, *usage.subagent_files(path, cli_id)]:
            scan.read(p)
        seen_files: set[tuple[str, Path]] = set()
        for service, target, when in scan.files:
            if (service, target) in seen_files:
                continue
            seen_files.add((service, target))
            files_read += 1
            for job in jobs_in(usage, service, target):
                entry = {"at": when, "host": local, "cli": cli_id, "service": job.get("service", service),
                         "amount": job["amount"], "job": job["job"], "source": "backfill", "file": str(target)}
                if job.get("split"):
                    entry["split"] = job["split"]
                entries.append(entry)
        hosts_logged = {e.get("service") for e in ledger if e.get("host") == local or e.get("cli") == cli_id}
        for service, seen in scan.chrome.items():
            if service in scan.logged or service in hosts_logged:
                continue
            label = usage.SERVICES.get(service, (service, ""))[0]
            pending.append({"service": service, "label": label, "session": local, "cli": cli_id, "title": title,
                            "first": seen["first"], "last": seen["last"], "actions": seen["actions"]})
    added = usage.append_ledger(config_dir, entries) if entries else 0
    result = {"session": me, "children": len(family), "version": usage.BACKFILL_VERSION, "at": usage.now_iso(),
              "files": files_read, "found": len(entries), "added": added, "pending": pending}
    state_path = config_dir / usage.BACKFILL_FILE
    try:
        state = json.loads(state_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        state = {}
    if not isinstance(state, dict):
        state = {}
    state[me or session_id] = result
    try:
        state_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = state_path.with_name(f".{state_path.name}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps(state, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, state_path)
    except OSError:
        pass
    return result
