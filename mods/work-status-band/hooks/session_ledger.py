"""Session ledgers: every session of a project and what it cost, kept as text in the work's
repository, so a project's total survives when the app's records or the transcript files are gone.

One file per project: <repo>/docs/ai-video-production/_session-ledgers/<folder>.tsv, where <repo>
and <folder> come from config/work-status/projects.json ("ledgerRepo", and each project's "folder",
else the project's name). The band rewrites a project's file whenever a session's figures change;
a session whose transcripts are gone keeps the figures last written, and a session the ledger
holds but the app no longer knows still counts. The repository's daily sweep commits the files. The band writes only where the folder's README.md
is (it arrives with the committed ledgers), so a checkout not yet up to date with them gets no
untracked copies that would block its update.

Columns:
  session      the app's session id (local_...), or cli:<first transcript id> for a session
               whose record is gone
  title        the session's title
  relation     how it joined the project: 最初, 引き継ぎ, 子, 孫, 子孫
  started      when it started (UTC, ISO 8601)
  transcripts  the transcript ids it ran in, comma separated
  claude_usd   Claude Code at API price, USD
  gen_yen      generation in yen (USD prices at the exchange rate of the day it was written)
  gen_partial  1 when some generation has no price yet
  services     the generation services it used, as JSON (amounts, jobs, yen, ...)
  source       transcripts (read from the files) or ledger (the files are gone)
  updated      when the row's figures last changed (UTC)
"""
from __future__ import annotations

import datetime
import json
import os
from pathlib import Path

LEDGER_DIR = Path("docs/ai-video-production/_session-ledgers")
COLS = ["session", "title", "relation", "started", "transcripts", "claude_usd", "gen_yen", "gen_partial", "services", "source", "updated"]
FIGURES = ("claude_usd", "gen_yen", "gen_partial", "services", "transcripts")
SERVICE_KEYS = ("id", "kind", "label", "genre", "group", "billing", "unit", "countedBy", "amount", "jobs", "yen", "unpriced", "usd", "units", "yenPerUnit")


def path_for(config: dict, project: str) -> Path | None:
    repo = config.get("ledgerRepo")
    if not repo or not Path(repo).is_dir():
        return None
    folder = (config.get("folders") or {}).get(project) or project
    return Path(repo) / LEDGER_DIR / f"{folder}.tsv"


def clean(text: str) -> str:
    return str(text).replace("\t", " ").replace("\n", " ").replace("\r", " ")


def read(path: Path | None) -> dict[str, dict]:
    if path is None:
        return {}
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return {}
    if not lines:
        return {}
    head = lines[0].split("\t")
    out = {}
    for line in lines[1:]:
        cells = line.split("\t")
        row = dict(zip(head, cells + [""] * (len(head) - len(cells))))
        if row.get("session"):
            out[row["session"]] = row
    return out


def services_of(row: dict) -> list[dict]:
    try:
        items = json.loads(row.get("services") or "[]")
    except ValueError:
        return []
    return [i for i in items if isinstance(i, dict) and isinstance(i.get("id"), str)]


def number(row: dict, key: str) -> float:
    try:
        return float(row.get(key) or 0)
    except ValueError:
        return 0.0


def services_cell(services: list[dict]) -> str:
    used = [{k: s[k] for k in SERVICE_KEYS if k in s and s[k] not in (None, "")}
            for s in services if (s.get("jobs") or 0) > 0 or (s.get("units") or 0) > 0]
    return json.dumps(used, ensure_ascii=False, separators=(",", ":"))


def iso(ms: float | int | None) -> str:
    if not ms:
        return ""
    return datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def write(path: Path | None, rows: list[dict], kept: dict[str, dict]) -> bool:
    """Write the rows (oldest first), keeping a row's "updated" while its figures are unchanged.
    Nothing is written when the text would not change."""
    if path is None or not (path.parent / "README.md").is_file():
        return False
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    lines = ["\t".join(COLS)]
    for row in rows:
        old = kept.get(row["session"])
        same = old is not None and all(str(old.get(k, "")) == str(row.get(k, "")) for k in FIGURES)
        row = {**row, "updated": old.get("updated", now) if same and old else now}
        lines.append("\t".join(clean(row.get(c, "")) for c in COLS))
    text = "\n".join(lines) + "\n"
    try:
        if path.read_text(encoding="utf-8") == text:
            return False
    except OSError:
        pass
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        return False
    return True
