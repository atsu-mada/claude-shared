"""This session and the sessions started from it, from the Claude desktop app's session records.

Each record (~/Library/Application Support/Claude/claude-code-sessions/*/*/local_*.json) holds the
app's id ("sessionId", local_...), the CLI's transcript id ("cliSessionId"), and, for a session
started from another one, "spawnedFrom": {"sessionId": <the parent's local id>}. The children of
this session are every record whose spawnedFrom chain reaches it (grandchildren included).

Loaded by usage.py and memory.py by path (they run with -I, which leaves this folder off sys.path).
"""
from __future__ import annotations

import fcntl
import json
import os
import re
import time
from pathlib import Path

RECORDS = Path.home() / "Library/Application Support/Claude/claude-code-sessions"
HOST_ID = "CLAUDE_CODE_HOST_SESSION_ID"
# Shared by every session's band: <config dir>/data/work-status/cache (data/ is not in Git).
CACHE_DIR = Path(os.environ.get("WORK_STATUS_BAND_CACHE")
                 or Path(__file__).absolute().parents[3] / "data/work-status/cache")
RECORD_KEYS = ("sessionId", "spawnedFrom", "createdAt", "cliSessionId", "lastAssistantCliSessionId")


def cached_json(name: str, max_age: float, build):
    """`build()`'s result, shared by all sessions for `max_age` seconds: one process builds it
    under a lock while the others wait and read the file, so the work is not done once per session."""
    path = CACHE_DIR / name

    def fresh():
        try:
            if time.time() - path.stat().st_mtime < max_age:
                return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass
        return None

    found = fresh()
    if found is not None:
        return found
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        lock = open(CACHE_DIR / f"{name}.lock", "w")
    except OSError:
        return build()
    with lock:
        deadline = time.monotonic() + 30
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() > deadline:
                    return build()
                time.sleep(0.1)
        found = fresh()
        if found is not None:
            return found
        value = build()
        try:
            tmp = path.with_name(f".{name}.{os.getpid()}.tmp")
            tmp.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, path)
        except OSError:
            pass
        return value


def spawned_records(max_age: float = 60) -> list[dict]:
    """records() without a CLI id, trimmed to the fields used here and shared for a minute."""
    return cached_json("records.json", max_age,
                       lambda: [{k: r[k] for k in RECORD_KEYS if k in r} for r in records()])


INDEX_KEYS = RECORD_KEYS + ("title", "cwd", "originCwd")


def index(max_age: float = 300) -> list[dict]:
    """Every session record (one per app id), trimmed to the fields that place a session in a
    project, shared by all sessions for five minutes (reading them all takes a few seconds)."""
    def build() -> list[dict]:
        found: dict[str, dict] = {}
        for path in RECORDS.glob("*/*/local_*.json"):
            try:
                body = json.loads(path.read_bytes())
            except (OSError, ValueError):
                continue
            if not isinstance(body, dict) or not isinstance(body.get("sessionId"), str):
                continue
            row = {k: body[k] for k in INDEX_KEYS if k in body}
            kept = found.get(row["sessionId"])
            if kept is None or (not kept.get("title") and row.get("title")):
                found[row["sessionId"]] = row
        return list(found.values())
    return cached_json("index.json", max_age, build)


PROJECTS = Path.home() / ".claude/projects"
HEAD_BYTES = 256 * 1024
TITLE_LINE = re.compile(r'"customTitle":"((?:[^"\\]|\\.)*)"')
CONTINUED = re.compile(r"read the full transcript at: \S*?/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl")


def transcripts(max_age: float = 600, root: Path = PROJECTS) -> list[dict]:
    """Every main transcript: {"cli", "title" (its custom title), "after" (the transcript it
    continues: a session that ran out of context goes on in a new file whose first message says
    "read the full transcript at: <earlier file>"), "born"}. A transcript's head never changes,
    so only files new since the last build are read; shared by all sessions for ten minutes."""
    def build() -> list[dict]:
        try:
            kept = {t["cli"]: t for t in json.loads((CACHE_DIR / "transcripts.json").read_text(encoding="utf-8"))}
        except (OSError, ValueError, TypeError, KeyError):
            kept = {}
        out = []
        for path in root.glob("*/*.jsonl"):
            cli = path.stem
            if cli in kept:
                out.append(kept[cli])
                continue
            try:
                with path.open("rb") as fh:
                    head = fh.read(HEAD_BYTES).decode("utf-8", "replace")
                born = path.stat().st_birthtime if hasattr(path.stat(), "st_birthtime") else path.stat().st_mtime
            except OSError:
                continue
            title = TITLE_LINE.search(head)
            after = CONTINUED.search(head)
            try:
                title_text = json.loads(f'"{title.group(1)}"') if title else ""
            except ValueError:
                title_text = ""
            out.append({"cli": cli, "folder": path.parent.name, "title": title_text, "after": after.group(1) if after and after.group(1) != cli else None,
                        "born": int(born * 1000)})
        return out
    return cached_json("transcripts.json", max_age, build)


def records(cli_id: str | None = None, root: Path = RECORDS) -> list[dict]:
    """The records that can matter: those started from another session, and the one holding
    `cli_id`. Parsing every record takes seconds, so the others are skipped unread."""
    out = []
    needle = cli_id.encode() if cli_id else None
    for path in root.glob("*/*/local_*.json"):
        try:
            raw = path.read_bytes()
            if b'"spawnedFrom"' not in raw and not (needle and needle in raw):
                continue
            body = json.loads(raw)
        except (OSError, ValueError):
            continue
        if isinstance(body, dict) and isinstance(body.get("sessionId"), str):
            out.append(body)
    return out


def record_by_id(local: str, root: Path = RECORDS) -> dict | None:
    """The app's record of one session by its app id (the file is named after it)."""
    for path in root.glob(f"*/*/{local}.json"):
        try:
            body = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(body, dict) and body.get("sessionId") == local:
            return {k: body[k] for k in RECORD_KEYS + ("title",) if k in body}
    return None


def local_id(rows: list[dict], cli_id: str | None) -> str | None:
    """This session's app id: from the CLI's environment, or the record that holds its CLI id."""
    found = os.environ.get(HOST_ID)
    if found:
        return found
    for row in rows:
        if cli_id and cli_id in (row.get("cliSessionId"), row.get("lastAssistantCliSessionId")):
            return row["sessionId"]
    return None


def children(rows: list[dict], parent: str | None) -> list[dict]:
    """Every record started from `parent`, directly or through other children, oldest first."""
    if not parent:
        return []
    by_parent: dict[str, list[dict]] = {}
    for row in rows:
        spawned = row.get("spawnedFrom")
        if isinstance(spawned, dict) and isinstance(spawned.get("sessionId"), str):
            by_parent.setdefault(spawned["sessionId"], []).append(row)
    found, stack, seen = [], [parent], {parent}
    while stack:
        for row in by_parent.get(stack.pop(), []):
            if row["sessionId"] not in seen:
                seen.add(row["sessionId"])
                found.append(row)
                stack.append(row["sessionId"])
    return sorted(found, key=lambda r: r.get("createdAt") or 0)


def cli_ids(row: dict) -> list[str]:
    ids = [row.get("cliSessionId"), row.get("lastAssistantCliSessionId")]
    return list(dict.fromkeys(i for i in ids if isinstance(i, str) and i))


def load(script: str):
    """Import this file from a script beside it (for -I runs)."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("band_family", Path(script).with_name("family.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
