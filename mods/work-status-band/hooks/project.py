"""The project (work) a session belongs to, and every session of that project.

A session's project is the first tag of a title's 【】 ('【作品A / 関所】...' -> '作品A'),
taken from the earliest session it descends from: up the app's spawnedFrom links (child and
grandchild sessions) and up `usage.py handoff` links (continued sessions). A grandchild titled
'【関所 / 参照】' still belongs to 作品A through its parent. A top-level session whose own first
tag is the same is a continuation of the project, with no link needed.

config/work-status/projects.json maps other tags to a project (aliases) and says which tags are
tracked: those it lists, and those whose first session ran under one of its workspaces.

A session that ran out of context goes on in a new transcript file, which the app's record does
not name; family.transcripts() links each such file to the one it continues, so a session's cost
includes every file it ran in. Files whose session has no record left (a deleted session) form a
session of their own, titled by the custom title the file carries.

Loaded by usage.py by path (it runs with -I, which leaves this folder off sys.path).
"""
from __future__ import annotations

import json
import re
from pathlib import Path

CONFIG_FILE = Path("config/work-status/projects.json")
TAG = re.compile(r"\s*【([^】]+)】")
RELATIONS = {0: "最初", 1: "子", 2: "孫"}


def tag_of(title: str | None) -> str | None:
    m = TAG.match(title or "")
    if not m:
        return None
    first = m.group(1).split("/")[0].strip()
    return first or None


def load_config(config_dir: Path) -> dict:
    try:
        body = json.loads((config_dir / CONFIG_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        body = {}
    projects = body.get("projects") if isinstance(body.get("projects"), dict) else {}
    aliases: dict[str, str] = {}
    for name, entry in projects.items():
        aliases[name] = name
        for alias in (entry or {}).get("aliases") or []:
            if isinstance(alias, str) and alias:
                aliases[alias] = name
    home = str(Path.home())
    workspaces = [w.replace("~", home, 1) if w.startswith("~") else w
                  for w in body.get("workspaces") or [] if isinstance(w, str) and w]
    sessions = {k: v for k, v in (body.get("sessions") or {}).items() if isinstance(k, str) and isinstance(v, dict) and isinstance(v.get("project"), str)}
    repo = body.get("ledgerRepo") if isinstance(body.get("ledgerRepo"), str) else None
    if repo and repo.startswith("~"):
        repo = repo.replace("~", home, 1)
    folders = {name: entry["folder"] for name, entry in projects.items() if isinstance((entry or {}).get("folder"), str) and entry["folder"]}
    return {"aliases": aliases, "names": set(projects), "workspaces": workspaces, "ledgerRepo": repo, "folders": folders,
            "sessions": {k: aliases.get(v["project"], v["project"]) for k, v in sessions.items()}}


def folder_key(path: str) -> str:
    """The name of a transcript folder under ~/.claude/projects for a working directory."""
    return re.sub(r"[^A-Za-z0-9]", "-", path)


def under(row: dict, workspaces: list[str]) -> bool:
    folder = row.get("folder")
    if isinstance(folder, str) and any(folder == folder_key(w) or folder.startswith(folder_key(w.rstrip("/")) + "-") for w in workspaces):
        return True
    for key in ("originCwd", "cwd"):
        path = row.get(key)
        if isinstance(path, str) and any(path == w or path.startswith(w.rstrip("/") + "/") for w in workspaces):
            return True
    return False


class Projects:
    """Projects of the sessions in `rows` (family.index()), with hand-offs as extra parent links."""

    def __init__(self, rows: list[dict], handoffs: list[dict], config: dict, transcripts: list[dict] | None = None):
        self.by_id = {r["sessionId"]: dict(r) for r in rows if isinstance(r.get("sessionId"), str)}
        self.files: dict[str, list[str]] = {}
        self.link_transcripts(transcripts or [])
        self.handed: dict[str, str] = {}
        for h in handoffs:
            if h.get("to") in self.by_id and h.get("from") in self.by_id:
                self.handed.setdefault(h["to"], h["from"])
        self.config = config
        self._project: dict[str, str | None] = {}

    def link_transcripts(self, transcripts: list[dict]) -> None:
        """Give each session every transcript file it ran in (self.files), and add a session for
        each chain of files whose record is gone."""
        owner: dict[str, str] = {}
        for sid, row in self.by_id.items():
            for key in ("cliSessionId", "lastAssistantCliSessionId"):
                if isinstance(row.get(key), str) and row[key]:
                    owner.setdefault(row[key], sid)
        by_cli = {t["cli"]: t for t in transcripts if isinstance(t.get("cli"), str)}
        after = {cli: t.get("after") for cli, t in by_cli.items() if t.get("after") in by_cli}
        later: dict[str, list[str]] = {}
        for cli, earlier in after.items():
            later.setdefault(earlier, []).append(cli)
        for clis in later.values():
            clis.sort(key=lambda c: by_cli[c].get("born") or 0)

        def find(cli: str) -> str | None:
            # Up the chain of files this one continues, then down to the files continuing it.
            at, seen = cli, {cli}
            while True:
                if at in owner:
                    return owner[at]
                at = after.get(at)
                if not at or at in seen:
                    break
                seen.add(at)
            stack = list(later.get(cli, []))
            while stack:
                at = stack.pop(0)
                if at in owner:
                    return owner[at]
                if at not in seen:
                    seen.add(at)
                    stack.extend(later.get(at, []))
            return None

        orphans: dict[str, list[str]] = {}
        for cli in by_cli:
            sid = owner.get(cli) or find(cli)
            if sid:
                self.files.setdefault(sid, []).append(cli)
                continue
            first, seen = cli, {cli}
            while after.get(first) and after[first] not in seen:
                first = after[first]
                seen.add(first)
            orphans.setdefault(first, []).append(cli)
        for first, clis in orphans.items():
            clis.sort(key=lambda c: by_cli[c].get("born") or 0)
            title = next((by_cli[c]["title"] for c in reversed(clis) if by_cli[c].get("title")), "")
            if not tag_of(title):
                continue
            sid = f"cli:{first}"
            self.by_id[sid] = {"sessionId": sid, "title": title, "createdAt": by_cli[first].get("born") or 0,
                               "folder": by_cli[first].get("folder"), "orphan": True}
            self.files[sid] = clis
        for sid, clis in self.files.items():
            clis.sort(key=lambda c: by_cli[c].get("born") or 0)

    def spawned_parent(self, sid: str) -> str | None:
        spawned = self.by_id.get(sid, {}).get("spawnedFrom")
        parent = spawned.get("sessionId") if isinstance(spawned, dict) else None
        return parent if parent in self.by_id else None

    def parent(self, sid: str) -> str | None:
        return self.spawned_parent(sid) or self.handed.get(sid)

    def chain(self, sid: str) -> list[str]:
        """The session, its parent, ..., up to the earliest session (oldest last)."""
        out, seen = [sid], {sid}
        while (up := self.parent(out[-1])) and up not in seen:
            seen.add(up)
            out.append(up)
        return out

    def project(self, sid: str) -> str | None:
        if sid in self._project:
            return self._project[sid]
        found = None
        chain = list(reversed(self.chain(sid)))  # earliest first
        # A session placed by hand (projects.json "sessions") decides for itself and those below it.
        pinned = next((self.config.get("sessions", {})[at] for at in reversed(chain) if at in self.config.get("sessions", {})), None)
        if pinned:
            self._project[sid] = pinned
            return pinned
        names = [(at, self.config["aliases"].get(t, t)) for at in chain if (t := tag_of(self.by_id[at].get("title")))]
        # The earliest session with a listed project decides, so a grandchild keeps its
        # grandparent's project and a work started under a planning session ('【ストーリー・スキル】')
        # still counts as the work. Otherwise the earliest tag of a session in a workspace.
        found = next((name for _, name in names if name in self.config["names"]), None)
        if found is None:
            found = next((name for at, name in names if under(self.by_id[at], self.config["workspaces"])), None)
        self._project[sid] = found
        return found

    def depth(self, sid: str) -> int:
        """Spawned generations below the nearest top-level session (0 for a top-level one)."""
        n, at, seen = 0, sid, {sid}
        while (up := self.spawned_parent(at)) and up not in seen:
            seen.add(up)
            n += 1
            at = up
        return n

    def top(self, sid: str) -> str:
        """The nearest top-level session above `sid` through spawnedFrom (itself when top-level)."""
        at, seen = sid, {sid}
        while (up := self.spawned_parent(at)) and up not in seen:
            seen.add(up)
            at = up
        return at

    def members(self, sid: str) -> tuple[str | None, list[tuple[dict, str]]]:
        """The project of `sid`, and its sessions oldest first with how each joined it."""
        name = self.project(sid) if sid in self.by_id else None
        if not name:
            return None, []
        rows = sorted((r for r in self.by_id.values() if self.project(r["sessionId"]) == name),
                      key=lambda r: r.get("createdAt") or 0)
        out = []
        first_top = True
        for row in rows:
            depth = self.depth(row["sessionId"])
            if depth == 0:
                relation = "最初" if first_top else "引き継ぎ"
                first_top = False
            else:
                relation = RELATIONS.get(depth, "子孫")
            out.append(({**row, "transcripts": self.files.get(row["sessionId"], []), "top": self.top(row["sessionId"]), "parent": self.spawned_parent(row["sessionId"])}, relation))
        return name, out


def load(script: str):
    """Import this file from a script beside it (for -I runs)."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("band_project", Path(script).with_name("project.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
