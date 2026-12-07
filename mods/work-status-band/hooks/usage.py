"""Read one session's token usage from its transcript files.

Usage: python3 -I usage.py <claude config dir> <session id> [<usd jpy>]
       python3 -I usage.py record <claude config dir> <service> <plan> [<usd jpy>]
       python3 -I usage.py log <service> <amount> [<note>]

Prints JSON: {"main": [row, ...], "sub": [row, ...], "subCount": n, "services": [...]}.
A row is [model, input, output, cache_read, cache_write_5m, cache_write_1h],
one per API request. The band prices the rows itself.

"services" is what the session spent on generation, read from the same files. Only paid
generation counts:
- Reported by the service: Magnific credits and ElevenLabs credits (and API price) in
  their generation results, and BytePlus Seedance completion tokens, Gemini token counts,
  and Topaz credit drops in script output, counted only in a session that ran the script
  with that service's API key (run_with_key), so reading another session's logs adds nothing.
- Logged: `usage.py log <service> <amount>` commands (Chrome services, after each job).
What the assistant wrote about prices or amounts is never counted.
Lines a forked session copied from its parent keep the parent's session id; they are skipped,
so the parent's spending is not counted again.

"family" (when this session started others in the desktop app) adds the sessions started from it:
{"count": <children>, "rows": [row, ...] (their requests, their subagents' included),
"services": [...] (generation of this session and of them together)}.
Each job is priced in yen with the rate in force at its time: the latest entry of
config/work-status/rate-history.json (seeded from past payments) or
data/work-status/rate-ledger.jsonl (recorded since) whose "from" is not after it.
A Magnific balance check in the session records its plan in the ledger when the plan,
or its price in config/work-status/plan-prices.json, differs from the entry in force.
Subscription rules in config/work-status/service-rates.json count tool calls as units.

The band asks every minute in every open session, so the printed JSON is kept per session
(<config dir>/data/work-status/cache/usage/<session id>.json) with a key made of every file it was
read from (size and modification time), the yen rate, and the hour; while none of them changes the
kept JSON is printed again without reading the transcripts.
"""

import datetime
import hashlib
import fcntl
import json
import uuid
import os
import re
import sys
from pathlib import Path

RATES_FILE = Path("config/work-status/service-rates.json")
HISTORY_FILE = Path("config/work-status/rate-history.json")
PLAN_PRICES_FILE = Path("config/work-status/plan-prices.json")
LEDGER_FILE = Path("data/work-status/rate-ledger.jsonl")
CATALOG_FILE = Path("config/work-status/services.json")
FLAT_RUNS_FILE = Path("data/work-status/flat-runs.json")
# Generation jobs recorded outside the transcript: `usage.py log` (from a command, a script, or a
# background batch) and the one-time backfill, each line tagged with the app session it belongs to.
GEN_LEDGER_FILE = Path("data/work-status/gen-ledger.jsonl")
# Hand-offs to a new top-level session: {"at", "from": <earlier app id>, "to": <new app id>} per line,
# written by `usage.py handoff <earlier app id>` in the new session. The new session's band counts
# the earlier session (and the sessions started from it) like its own children.
HANDOFF_FILE = Path("data/work-status/handoffs.jsonl")
BACKFILL_FILE = Path("data/work-status/backfill.json")
BACKFILL_VERSION = 1
HOST_ENV = "CLAUDE_CODE_HOST_SESSION_ID"
# Magnific calls that only read, estimate, or wait; their credits are not new spending.
MAGNIFIC_READ = re.compile(r"simulate|creations_|_list$|_show$|_get$|_state$|_status$|balance|profile")
ELEVENLABS_FAILED = {"failed", "cancelled", "canceled", "error"}


def find_transcript(config_dir: Path, session_id: str) -> Path | None:
    for path in (config_dir / "projects").glob(f"*/{session_id}.jsonl"):
        return path
    return None


# A forked session starts with copies of its parent's lines. Copies made by a session started
# from another one keep the parent's session id; copies made by the app's fork take the new id
# but keep their old times, from before the file was created.
COPY_MARGIN_S = 120


def born(path: Path) -> float:
    try:
        st = path.stat()
    except OSError:
        return 0.0
    return getattr(st, "st_birthtime", 0.0) or 0.0


def stamp(entry: dict) -> float | None:
    value = entry.get("timestamp")
    if not isinstance(value, str):
        return None
    try:
        return datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def own(entry: dict, session_id: str | None, created: float = 0.0) -> bool:
    """A line this session wrote, not one a fork copied from its parent."""
    found = entry.get("sessionId")
    if session_id and isinstance(found, str) and found != session_id:
        return False
    when = stamp(entry) if created else None
    return when is None or when >= created - COPY_MARGIN_S


def read_rows(path: Path, seen: set[str], session_id: str | None = None) -> list[list]:
    rows = []
    created = born(path)
    try:
        lines = path.open(encoding="utf-8", errors="replace")
    except OSError:
        return rows
    with lines:
        for line in lines:
            if '"usage"' not in line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue  # a partial line still being written
            message = entry.get("message")
            if entry.get("type") != "assistant" or not isinstance(message, dict) or not own(entry, session_id, created):
                continue
            usage = message.get("usage")
            model = message.get("model") or ""
            if not isinstance(usage, dict) or model == "<synthetic>":
                continue
            # One request can be split over several lines that share its id.
            key = message.get("id") or entry.get("requestId") or entry.get("uuid")
            if key in seen:
                continue
            seen.add(key)
            write_total = usage.get("cache_creation_input_tokens") or 0
            split = usage.get("cache_creation")
            if isinstance(split, dict):
                write_5m = split.get("ephemeral_5m_input_tokens") or 0
                write_1h = split.get("ephemeral_1h_input_tokens") or 0
            else:
                write_5m, write_1h = 0, write_total
            rows.append([
                model,
                usage.get("input_tokens") or 0,
                usage.get("output_tokens") or 0,
                usage.get("cache_read_input_tokens") or 0,
                write_5m,
                write_1h,
            ])
    return rows


def load_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def load_rates(config_dir: Path) -> dict:
    body = load_json(config_dir / RATES_FILE)
    return body if isinstance(body, dict) else {}


def plan_rate(config_dir: Path, service: str, plan: str, usd_jpy: float) -> float | None:
    """Yen per credit of a plan from plan-prices.json: its monthly price over its monthly credits."""
    body = load_json(config_dir / PLAN_PRICES_FILE)
    entry = ((body or {}).get(service) or {}).get(plan) if isinstance(body, dict) else None
    if not isinstance(entry, dict):
        return None
    price, credits = entry.get("price"), entry.get("creditsPerMonth")
    if not isinstance(price, (int, float)) or not isinstance(credits, (int, float)) or credits <= 0:
        return None
    currency = str(entry.get("currency") or "JPY").upper()
    if currency == "USD":
        if usd_jpy <= 0:
            return None
        price = price * usd_jpy
    elif currency != "JPY":
        return None
    return price / credits


class RateBook:
    """Dated rates: the seeded history (config) and the entries recorded since (data).

    An entry is {"service", "from" (ISO date or time), "yenPerCredit" (or null), "plan", "basis"}.
    A job is priced with the latest entry of its service whose "from" is not after the job.
    """

    def __init__(self, config_dir: Path, usd_jpy: float = 0.0):
        self.config_dir = config_dir
        self.usd_jpy = usd_jpy
        self.entries: list[dict] = []
        history = load_json(config_dir / HISTORY_FILE)
        for entry in history if isinstance(history, list) else []:
            self.add(entry)
        try:
            lines = (config_dir / LEDGER_FILE).read_text(encoding="utf-8").splitlines()
        except OSError:
            lines = []
        for line in lines:
            try:
                self.add(json.loads(line))
            except ValueError:
                continue

    def add(self, entry) -> None:
        if isinstance(entry, dict) and isinstance(entry.get("service"), str) and isinstance(entry.get("from"), str):
            self.entries.append(entry)
            self.entries.sort(key=lambda e: e["from"])

    def at(self, service: str, when: str) -> dict | None:
        found = None
        for entry in self.entries:
            if entry["service"] == service and entry["from"] <= (when or "9999"):
                found = entry
        return found

    def rate(self, service: str, when: str) -> float | None:
        """Yen per unit at `when`: the entry's yenPerCredit or yenPerUnit, or its usdPerUnit at the
        yen the user paid per dollar (yenPerUsd) or, without one, today's exchange rate."""
        entry = self.at(service, when)
        if not entry:
            return None
        for key in ("yenPerUnit", "yenPerCredit"):
            value = entry.get(key)
            if isinstance(value, (int, float)) and value > 0:
                return float(value)
        usd = entry.get("usdPerUnit")
        per_usd = self.usd_rate(service, when) or self.usd_jpy
        if isinstance(usd, (int, float)) and usd > 0 and per_usd > 0:
            return float(usd) * per_usd
        return None

    def usd_rate(self, service: str, when: str) -> float | None:
        """Yen the user paid per dollar of this service's prepaid USD balance at `when`."""
        entry = self.at(service, when)
        value = entry.get("yenPerUsd") if entry else None
        return float(value) if isinstance(value, (int, float)) and value > 0 else None

    def record(self, entry: dict) -> None:
        path = self.config_dir / LEDGER_FILE
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as out:
            out.write(json.dumps(entry, ensure_ascii=False) + "\n")
        self.add(entry)

    def known_rate(self, service: str, plan: str, when: str) -> float | None:
        """The last rate an earlier entry gave the same plan (a seeded one, for example)."""
        found = None
        for entry in self.entries:
            value = entry.get("yenPerCredit")
            if entry["service"] == service and entry.get("plan") == plan and entry["from"] <= when and isinstance(value, (int, float)) and value > 0:
                found = float(value)
        return found

    def observe(self, service: str, plan: str, when: str, usd_jpy: float, basis: str) -> None:
        """Record a plan seen at `when` if it differs from the entry then in force, or if
        plan-prices.json now gives that plan a rate the entry lacks or differs from. A plan
        without a price there keeps the last rate an earlier entry gave it, or none."""
        current = self.at(service, when)
        rate = plan_rate(self.config_dir, service, plan, usd_jpy)
        source = "plan-prices.json"
        if rate is None:
            rate = self.known_rate(service, plan, when)
            source = "前の記録を引き継ぎ" if rate is not None else "未確認"
        same_plan = current is not None and current.get("plan") == plan
        if same_plan and (rate is None or (isinstance(current.get("yenPerCredit"), (int, float)) and abs(current["yenPerCredit"] - rate) < 1e-9)):
            return
        self.record({
            "service": service, "from": when, "plan": plan,
            "yenPerCredit": round(rate, 6) if rate is not None else None, "basis": f"{basis}、単価は{source}",
        })


def result_bodies(content) -> list:
    """The JSON values inside one tool result (a string, or a list of text blocks)."""
    texts = [content] if isinstance(content, str) else [
        b.get("text") for b in content if isinstance(b, dict) and isinstance(b.get("text"), str)
    ] if isinstance(content, list) else []
    bodies = []
    for text in texts:
        try:
            bodies.append(json.loads(text))
        except ValueError:
            continue
    return bodies


def walk(value):
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from walk(child)
    elif isinstance(value, list):
        for child in value:
            yield from walk(child)


# Generation services: label and the unit their use is counted in (used when services.json,
# the catalog with genres and billing, is missing an entry).
SERVICES = {
    "magnific": ("Magnific", "cr"),
    "elevenlabs": ("ElevenLabs", "cr"),
    "byteplus": ("Seedance（BytePlus）", "tok"),
    "topaz": ("Topaz", "cr"),
    "gemini": ("Gemini", "tok"),
    "tapnow": ("TapNow", "Tapies"),
    "suno": ("Suno", "cr"),
    "pixverse": ("PixVerse", "cr"),
    "midjourney": ("Midjourney", "GPU min"),
    "kling": ("Kling", "units"),
    "minimax": ("MiniMax", "USD"),
    "sunra": ("Sunra", "cr"),
    "seedream": ("Seedream（BytePlus）", "USD"),
}

# Script output counts only when the command itself names the service and the session ran
# that service's script with its API key; reading or grepping old logs adds nothing.
# Seedance jobs run in the background; their usage is read back from the job logs.
RUNS_BYTEPLUS = re.compile(r"run_with_key[^|;&]*byteplus|seedance[\w./-]*\.py|jobs_[\w*-]*\.log")
RUNS_TOPAZ = re.compile(r"run_with_key[^|;&]*topaz|topaz[\w./-]*\.py")
RUNS_GEMINI = re.compile(r"run_with_key[^|;&]*gemini|gemini[\w./-]*\.py")
KEY_USED = re.compile(r"run_with_key\b[^|;&]*?--key-id[ =]['\"]?([\w-]+)")
# Services whose script output counts only after their key was used.
KEYED = {"byteplus", "topaz", "gemini"}
# Flat subscriptions are counted by runs of their CLI; reading or editing the scripts is not a run.
NOT_A_RUN = re.compile(r"^\s*(cat|sed|head|tail|grep|rg|less|wc|ls|chmod|git|echo|printf)\b")
RUNS = {
    "grok": re.compile(r"(?:^|[\s;&|(/])grok\s+(?:-p\b|--prompt\b|chat\b|[\"'])|grok-x-research-operator/scripts/\w+\.(?:py|sh)"),
    "gemini-agy": re.compile(r"(?:^|[\s;&|(/])agy\s|antigravity-review-operator/scripts/\w+\.(?:py|sh)"),
}
# gemini_image.py prints one line per image: {"out": ..., "seconds": ..., "error": null}.
GEMINI_IMAGE = re.compile(r'"out":\s*"([^"]+)",\s*"seconds":[^,]*,\s*"error":\s*null')
# A run of the log command itself (python ... usage.py log), not the words in a file or heredoc.
LOG_COMMAND = re.compile(r"(?:^|[;&|(]\s*|\n\s*)(?:\S*python3?(?:\.\d+)?\s+(?:-I\s+)?)\S*usage\.py\s+log\s+([a-z-]+)\s+([\d.]+)")
BYTEPLUS_JOB = re.compile(r"(cgt-\d+-\w+)|completion_tokens\W{1,6}(\d+)")
TOPAZ_BALANCE = re.compile(r"available_credits\W{1,6}(\d+(?:\.\d+)?)")
GEMINI_USAGE = re.compile(r"promptTokenCount\W{1,6}(\d+)\W{1,8}candidatesTokenCount\W{1,6}(\d+)")


class Services:
    """Every paid generation job of the sessions read, each with its time, amount, and where it
    came from: 'reported' (the service's own result) or 'log' (a `usage.py log` command)."""

    def __init__(self, rates: dict):
        self.rules = []
        for rule in rates.get("subscriptions") or []:
            try:
                exclude = re.compile(rule["exclude"]) if rule.get("exclude") else None
                self.rules.append((rule, re.compile(rule.get("tool") or ".*"), re.compile(rule.get("input") or ""), exclude))
            except (re.error, TypeError):
                continue
        self.labels = {k: (v or {}).get("label") for k, v in (rates.get("api") or {}).items() if isinstance(v, dict)}
        self.calls: dict[str, tuple[str, str]] = {}  # tool_use id -> (tool name, input text)
        self.jobs: dict[tuple[str, str], dict] = {}  # (service, job id) -> job
        self.plans: list[tuple[str, str, str]] = []  # (service, plan, time) from balance checks
        self.topaz: dict[str, list[tuple[str, float]]] = {}  # session -> (time, available credits)
        self.keyed: dict[str, set[str]] = {}  # session -> services whose API key it used
        self.units: dict[str, int] = {}
        self.seen_uses: set[str] = set()
        self.log_keys: dict[str, list[tuple[str, str]]] = {}  # tool_use id -> jobs its log command added

    def add(self, service: str, ident: str, when: str, amount: float, source: str, usd: float = 0.0, split: tuple[float, float] | None = None) -> None:
        key = (service, ident)
        if key not in self.jobs:
            self.jobs[key] = {"service": service, "when": when, "amount": amount, "source": source, "usd": usd, "split": split}

    def read(self, path: Path, session_id: str | None = None) -> None:
        """Read one transcript file; with `session_id`, only the lines that session wrote."""
        self.session = session_id or str(path)
        created = born(path)
        try:
            lines = path.open(encoding="utf-8", errors="replace")
        except OSError:
            return
        with lines:
            for line in lines:
                is_tool = '"tool_use"' in line or '"tool_result"' in line
                if not is_tool and '"assistant"' not in line:
                    continue
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                message = entry.get("message")
                content = message.get("content") if isinstance(message, dict) else None
                if not isinstance(content, list) or not own(entry, session_id, created):
                    continue
                when = entry.get("timestamp") if isinstance(entry.get("timestamp"), str) else ""
                for block in content:
                    if not isinstance(block, dict):
                        continue
                    if block.get("type") == "tool_use":
                        self.use(block, when)
                    elif block.get("type") == "tool_result":
                        self.result(block, when)

    def use(self, block: dict, when: str) -> None:
        use_id, name = block.get("id") or "", block.get("name") or ""
        text = json.dumps(block.get("input"), ensure_ascii=False)
        self.calls[use_id] = (name, text)
        if use_id in self.seen_uses:
            return
        self.seen_uses.add(use_id)
        for rule, tool, pattern, exclude in self.rules:
            if tool.search(name) and pattern.search(text) and not (exclude and exclude.search(text)):
                key = rule.get("id") or rule.get("label") or "?"
                self.units[key] = self.units.get(key, 0) + 1
        if name == "Bash":
            command = (block.get("input") or {}).get("command") if isinstance(block.get("input"), dict) else None
            command = command if isinstance(command, str) else ""
            for m in LOG_COMMAND.finditer(command):
                key = (m.group(1), f"log-{use_id}-{m.start()}")
                self.add(key[0], key[1], when, float(m.group(2)), "log")
                self.log_keys.setdefault(use_id, []).append(key)
            for m in KEY_USED.finditer(command):
                for service in KEYED:
                    if service in m.group(1).lower():
                        self.keyed.setdefault(self.session, set()).add(service)
            for service in runs_in(command):
                self.add(service, f"run-{use_id}", when, 1.0, "reported")

    def result(self, block: dict, when: str) -> None:
        use_id = block.get("tool_use_id") or ""
        name, command = self.calls.get(use_id, ("", ""))
        lower = name.lower()
        if block.get("is_error"):
            return
        if "magnific" in lower and lower.endswith("account_balance"):
            for body in result_bodies(block.get("content")):
                plan = (body.get("plan") or {}).get("productName") if isinstance(body, dict) else None
                if isinstance(plan, str) and plan:
                    self.plans.append(("magnific", plan, when))
        elif "magnific" in lower and not MAGNIFIC_READ.search(lower):
            for body in result_bodies(block.get("content")):
                for item in walk(body):
                    ident, credits = item.get("identifier"), item.get("credits")
                    if isinstance(ident, str) and isinstance(credits, (int, float)):
                        self.add(magnific_genre(lower), ident, when, float(credits), "reported")
        elif "elevenlabs" in lower:
            for body in result_bodies(block.get("content")):
                for item in walk(body):
                    ident, price = item.get("id"), item.get("price")
                    if not isinstance(ident, str) or not isinstance(price, dict):
                        continue
                    cents, credits = price.get("price_cents"), price.get("credits")
                    if isinstance(cents, (int, float)) and str(item.get("status", "")).lower() not in ELEVENLABS_FAILED:
                        amount = float(credits) if isinstance(credits, (int, float)) else 0.0
                        self.add("elevenlabs", ident, when, amount, "reported", float(cents) / 100)
        elif name == "Bash":
            text = result_text(block.get("content"))
            if use_id in self.log_keys and "job=" in text:
                # This log command wrote the ledger, which is read as the record instead.
                for key in self.log_keys.pop(use_id):
                    self.jobs.pop(key, None)
            cmd = command.lower()
            keyed = self.keyed.get(self.session, set())
            if "completion_tokens" in text and RUNS_BYTEPLUS.search(cmd) and "byteplus" in keyed:
                job = ""
                for i, m in enumerate(BYTEPLUS_JOB.finditer(text)):
                    if m.group(1):
                        job = m.group(1)
                    elif m.group(2):
                        # The same job is often read again from its log: one count per task id.
                        self.add("byteplus", job or f"tokens-{m.group(2)}", when, float(m.group(2)), "reported")
                        job = ""
            if "available_credits" in text and RUNS_TOPAZ.search(cmd) and "topaz" in keyed:
                for m in TOPAZ_BALANCE.finditer(text):
                    self.topaz.setdefault(self.session, []).append((when, float(m.group(1))))
            if "gemini_image.py" in cmd and "gemini" in keyed:
                for m in GEMINI_IMAGE.finditer(text):
                    self.add("gemini-image", m.group(1), when, 1.0, "reported")
            if "candidatesTokenCount" in text and RUNS_GEMINI.search(cmd) and "gemini" in keyed:
                for i, m in enumerate(GEMINI_USAGE.finditer(text)):
                    tokens_in, tokens_out = float(m.group(1)), float(m.group(2))
                    self.add("gemini", f"{use_id}-{i}", when, tokens_in + tokens_out, "reported", split=(tokens_in, tokens_out))

    def ledger(self, entries: list[dict], hosts: set[str], clis: set[str]) -> None:
        """Add the ledger's jobs of these sessions (app ids or CLI ids)."""
        for e in entries:
            if e.get("host") not in hosts and e.get("cli") not in clis:
                continue
            service, job, amount = e.get("service"), e.get("job"), e.get("amount")
            if not isinstance(service, str) or not isinstance(job, str) or not isinstance(amount, (int, float)):
                continue
            split = e.get("split")
            split = (float(split[0]), float(split[1])) if isinstance(split, list) and len(split) == 2 else None
            if service == "byteplus":
                # A job read from a tool result without its task id is keyed by its tokens alone;
                # the ledger's record of the same job replaces it.
                self.jobs.pop((service, f"tokens-{int(amount)}"), None)
            self.add(service, job, str(e.get("at") or ""), float(amount), str(e.get("source") or "log"), split=split)

    def finish(self) -> None:
        """Turn each session's Topaz balance readings into jobs (a drop is credits used)."""
        for session, readings in self.topaz.items():
            previous = None
            for i, (when, available) in enumerate(sorted(readings)):
                if previous is not None and available < previous:
                    self.add("topaz", f"balance-{session}-{i}", when, previous - available, "reported")
                previous = available
        self.topaz = {}

    def record_plans(self, book: "RateBook", usd_jpy: float) -> None:
        for service, plan, when in sorted(self.plans, key=lambda p: p[2]):
            book.observe(service, plan, when, usd_jpy, "account_balance で検出")

    def summary(self, book: "RateBook", catalog: list[dict] | None = None, flat: "FlatRates | None" = None) -> list[dict]:
        """One item per catalog service, in the catalog's order, used or not, then any other
        service with jobs. Each job is priced at its own time: a subscription's credits at the
        plan's share in force then, an API's use at its price then, a flat subscription's runs at
        the previous month's fee over the previous month's runs."""
        self.finish()
        catalog = catalog or []
        known = {c["id"] for c in catalog}
        extra = sorted({j["service"] for j in self.jobs.values()} - known)
        now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        out = []
        for entry in catalog + [{"id": e} for e in extra]:
            service = entry["id"]
            jobs = [j for j in self.jobs.values() if j["service"] == service]
            label, unit = SERVICES.get(service, (service, "回"))
            rate_id = entry.get("rate") or service
            billing = entry.get("billing") or "api"
            price = (lambda when: flat.rate(service, when)) if billing == "flat" and flat else (lambda when: book.rate(rate_id, when))
            item = {
                "id": service, "label": entry.get("label") or self.labels.get(service) or label, "kind": "api",
                "unit": entry.get("unit") or unit, "genre": entry.get("genre") or "other", "billing": billing,
                "countedBy": entry.get("countedBy") or "", "rateNow": price(now), "rateNote": token_note(book.at(rate_id, now)),
                **({"group": entry["group"]} if isinstance(entry.get("group"), str) and entry.get("group") else {}),
                "amount": 0.0, "jobs": len(jobs), "yen": 0.0, "unpriced": 0.0, "usd": 0.0,
                "rates": [], "yenPerUsd": [], "sources": sorted({j["source"] for j in jobs}),
            }
            rates = set()
            per_usd = set()
            for job in jobs:
                item["amount"] += job["amount"]
                job_usd = token_usd(book.at(rate_id, job["when"]), job.get("split"))
                if job_usd is not None:
                    job = {**job, "usd": job_usd, "amount": 0.0}  # priced by input and output tokens
                rate = price(job["when"])
                if rate is not None and job["amount"] > 0:
                    item["yen"] += job["amount"] * rate
                    rates.add(rate)
                elif job["usd"] > 0 and book.usd_rate(rate_id, job["when"]):
                    paid = book.usd_rate(rate_id, job["when"]) or 0.0
                    item["yen"] += job["usd"] * paid  # USD at the yen the user paid per dollar
                    per_usd.add(paid)
                elif job["usd"] > 0:
                    item["usd"] += job["usd"]  # an API price in USD (ElevenLabs)
                else:
                    item["unpriced"] += job["amount"]
            item["rates"] = sorted(rates)
            item["yenPerUsd"] = sorted(per_usd)
            out.append({k: round(v, 6) if isinstance(v, float) else v for k, v in item.items()})
        for rule, *_ in self.rules:
            key = rule.get("id") or rule.get("label") or "?"
            if self.units.get(key):
                out.append({
                    "id": key, "label": rule.get("label") or key, "kind": "subscription",
                    "units": self.units[key], "unit": rule.get("unit") or "回",
                    "yenPerUnit": rule.get("yenPerUnit"),
                })
        return out


def token_usd(entry: dict | None, split: tuple[float, float] | None) -> float | None:
    """USD of a job counted in input and output tokens, from the entry's per-1M prices."""
    if not entry or not split:
        return None
    price_in, price_out = entry.get("usdPerMInput"), entry.get("usdPerMOutput")
    if not isinstance(price_in, (int, float)) or not isinstance(price_out, (int, float)):
        return None
    return (split[0] * price_in + split[1] * price_out) / 1_000_000


def token_note(entry: dict | None) -> str | None:
    """'$2/$12 per 1M in/out' for a service priced by input and output tokens."""
    if not entry or not isinstance(entry.get("usdPerMInput"), (int, float)) or not isinstance(entry.get("usdPerMOutput"), (int, float)):
        return None
    return f"${entry['usdPerMInput']:g}/${entry['usdPerMOutput']:g} per 1M in/out"


def runs_in(command: str) -> list[str]:
    """The flat-subscription CLIs a Bash command runs (once each), skipping reads of their files."""
    found = []
    for part in re.split(r"[;&|\n]+", command):
        if NOT_A_RUN.search(part):
            continue
        for service, pattern in RUNS.items():
            if pattern.search(part) and service not in found:
                found.append(service)
    return found


def magnific_genre(tool: str) -> str:
    """Magnific spans genres; its tool name says which (video_*, audio_*, else image)."""
    name = tool.rsplit("__", 1)[-1]
    if name.startswith("video_") or "video" in name:
        return "magnific-video"
    if name.startswith("audio_"):
        return "magnific-audio"
    return "magnific-image"


def load_catalog(config_dir: Path) -> list[dict]:
    body = load_json(config_dir / CATALOG_FILE)
    services = body.get("services") if isinstance(body, dict) else None
    return [s for s in services or [] if isinstance(s, dict) and isinstance(s.get("id"), str)]


class FlatRates:
    """Yen per run of a flat subscription: the fee in force that month (rate-history.json entries
    with "yenPerMonth") over that month's runs in every session. A finished month uses its full
    count; the current month uses its runs so far projected to the whole month, or the previous
    month's count when that is larger, so the first days of a month do not price a run too high.
    Counts are kept in data/work-status/flat-runs.json: a finished month once, the current month
    once a day."""

    def __init__(self, config_dir: Path, book: "RateBook", today: datetime.date | None = None):
        self.config_dir = config_dir
        self.book = book
        self.today = today or datetime.datetime.now(datetime.timezone.utc).date()
        self.path = config_dir / FLAT_RUNS_FILE
        body = load_json(self.path)
        self.counts: dict = body if isinstance(body, dict) else {}

    def rate(self, service: str, when: str) -> float | None:
        month = (when or "")[:7]
        if not re.match(r"\d{4}-\d{2}$", month):
            return None
        entry = self.book.at(service, when)
        fee = entry.get("yenPerMonth") if entry else None
        if not isinstance(fee, (int, float)) or fee <= 0:
            return None
        runs = self.runs_for(service, month)
        return fee / runs if runs else None

    def runs_for(self, service: str, month: str) -> float:
        current = self.today.strftime("%Y-%m")
        if month < current:
            return float(self.count(service, month))
        if month > current:
            return 0.0
        days = (datetime.date(self.today.year + self.today.month // 12, self.today.month % 12 + 1, 1) - datetime.timedelta(days=1)).day
        projected = self.count(service, month) * days / max(self.today.day, 1)
        return max(projected, float(self.count(service, previous_month(month) or "")))

    def count(self, service: str, month: str) -> int:
        if not month:
            return 0
        stamp = self.today.isoformat() if month == self.today.strftime("%Y-%m") else "final"
        cached = (self.counts.get(month) or {})
        if cached.get("at") == stamp:
            return int(cached.get(service) or 0)
        counts = count_runs(self.config_dir, month)
        self.counts[month] = {"at": stamp, **counts}
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.write_text(json.dumps(self.counts, ensure_ascii=False, indent=1), encoding="utf-8")
        except OSError:
            pass
        return counts.get(service, 0)


def previous_month(month: str) -> str | None:
    m = re.match(r"(\d{4})-(\d{2})", month)
    if not m:
        return None
    year, mon = int(m.group(1)), int(m.group(2)) - 1
    if mon == 0:
        year, mon = year - 1, 12
    return f"{year:04d}-{mon:02d}"


def count_runs(config_dir: Path, month: str) -> dict[str, int]:
    """Runs of each flat-subscription CLI in `month` (YYYY-MM), over every session's own lines.
    Files are searched as bytes for Bash calls first, so only those lines are parsed."""
    counts = {service: 0 for service in RUNS}
    year, mon = int(month[:4]), int(month[5:])
    start = datetime.datetime(year, mon, 1, tzinfo=datetime.timezone.utc).timestamp()
    root = config_dir / "projects"
    for path in list(root.glob("*/*.jsonl")) + list(root.glob("*/*/subagents/*.jsonl")):
        try:
            if path.stat().st_mtime < start:
                continue
            data = path.read_bytes()
        except OSError:
            continue
        if b"grok" not in data and b"agy" not in data:
            continue
        created = born(path)
        session_id = path.parent.parent.name if path.parent.name == "subagents" else path.stem
        i = data.find(b'"Bash"')
        while i >= 0:
            begin = data.rfind(b"\n", 0, i) + 1
            end = data.find(b"\n", i)
            end = len(data) if end < 0 else end
            line = data[begin:end]
            i = data.find(b'"Bash"', end)
            if b"grok" not in line and b"agy" not in line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if not str(entry.get("timestamp", "")).startswith(month) or not own(entry, session_id, created):
                continue
            for block in (entry.get("message") or {}).get("content") or []:
                if isinstance(block, dict) and block.get("type") == "tool_use" and block.get("name") == "Bash":
                    command = (block.get("input") or {}).get("command") or ""
                    for service in runs_in(command if isinstance(command, str) else ""):
                        counts[service] += 1
    return counts


def result_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(b.get("text", "") for b in content if isinstance(b, dict) and isinstance(b.get("text"), str))
    return ""


def record_main(argv: list[str]) -> None:
    """usage.py record <config dir> <service> <plan> [<usd jpy>]: record a plan seen now,
    priced from plan-prices.json (the operator skills run this after a balance check)."""
    config_dir, service, plan = Path(argv[0]), argv[1], argv[2]
    usd_jpy = float(argv[3]) if len(argv) > 3 else 0.0
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    book = RateBook(config_dir)
    book.observe(service, plan, now, usd_jpy, "スキルの残高確認で記録")
    entry = book.at(service, now)
    json.dump(entry, sys.stdout, ensure_ascii=False)
    print()


def config_home() -> Path:
    return Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")


def now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def read_ledger(config_dir: Path) -> list[dict]:
    out = []
    try:
        with (config_dir / GEN_LEDGER_FILE).open(encoding="utf-8") as f:
            for line in f:
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if isinstance(entry, dict):
                    out.append(entry)
    except OSError:
        pass
    return out


def append_ledger(config_dir: Path, entries: list[dict]) -> int:
    """Append the entries whose (service, job) is not in the ledger yet; returns how many."""
    path = config_dir / GEN_LEDGER_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path.with_name(path.name + ".lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        known = {(e.get("service"), e.get("job")) for e in read_ledger(config_dir)}
        fresh = []
        for e in entries:
            key = (e.get("service"), e.get("job"))
            if key not in known:
                known.add(key)
                fresh.append(e)
        if fresh:
            with path.open("a", encoding="utf-8") as f:
                for e in fresh:
                    f.write(json.dumps(e, ensure_ascii=False) + "\n")
    return len(fresh)


HANDOFF_USAGE = "usage: usage.py handoff <earlier session app id local_...> [--session <this app id>]"


def handoff_main(argv: list[str]) -> None:
    """usage.py handoff <earlier app id>: link this session to the one it continues, so the band
    of this session adds the earlier session's Claude and generation cost (and its children's)."""
    opts: dict[str, str] = {}
    rest: list[str] = []
    args = iter(argv)
    for arg in args:
        if arg == "--session":
            opts["session"] = next(args, "")
        else:
            rest.append(arg)
    if len(rest) != 1 or not rest[0].startswith("local_"):
        sys.exit(HANDOFF_USAGE)
    earlier = rest[0]
    me = opts.get("session") or os.environ.get(HOST_ENV)
    if not me:
        sys.exit("handoff: this session's app id is unknown (run it inside the desktop app or pass --session)")
    if me == earlier:
        sys.exit("handoff: a session cannot continue itself")
    path = config_home() / HANDOFF_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    known = read_handoffs(config_home())
    if any(h.get("from") == earlier and h.get("to") == me for h in known):
        print(f"handoff already linked: {earlier} -> {me}")
        return
    with open(path, "a", encoding="utf-8") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        fh.write(json.dumps({"at": now_iso(), "from": earlier, "to": me}) + "\n")
    print(f"handoff linked: {earlier} -> {me}")


def read_handoffs(config_dir: Path) -> list[dict]:
    try:
        lines = (config_dir / HANDOFF_FILE).read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    out = []
    for line in lines:
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict) and isinstance(row.get("from"), str) and isinstance(row.get("to"), str):
            out.append(row)
    return out


def earlier_sessions(config_dir: Path, me: str | None) -> list[str]:
    """The app ids this session continues, through every hand-off before it (oldest last)."""
    if not me:
        return []
    by_to: dict[str, list[str]] = {}
    for h in read_handoffs(config_dir):
        by_to.setdefault(h["to"], []).append(h["from"])
    found, stack, seen = [], [me], {me}
    while stack:
        for earlier in by_to.get(stack.pop(), []):
            if earlier not in seen:
                seen.add(earlier)
                found.append(earlier)
                stack.append(earlier)
    return found


LOG_USAGE = "usage: usage.py log <service> <amount> [<note>] [--job ID] [--usd X] [--at ISO] [--session local_...]"


def log_main(argv: list[str]) -> None:
    """usage.py log <service> <amount> [<note>]: a generation job's use (Chrome services: credits
    before minus after; scripts: one call per finished job). Inside a desktop session (or with
    --session) it is written to the generation ledger, so a script or a background batch is counted
    too; the band also reads the command itself from the transcript, for logs from before the ledger."""
    opts: dict[str, str] = {}
    rest: list[str] = []
    args = iter(argv)
    for arg in args:
        if arg in ("--job", "--usd", "--at", "--session"):
            opts[arg[2:]] = next(args, "")
        else:
            rest.append(arg)
    if len(rest) < 2:
        sys.exit(LOG_USAGE)
    service, amount = rest[0], float(rest[1])
    label, unit = SERVICES.get(service, (service, ""))
    host = opts.get("session") or os.environ.get(HOST_ENV)
    if not host:
        print(f"logged {label} {amount:g}{unit}")
        return
    job = opts.get("job") or f"log-{uuid.uuid4().hex[:12]}"
    entry = {"at": opts.get("at") or now_iso(), "host": host, "service": service, "amount": amount,
             "job": job, "source": "log"}
    if opts.get("usd"):
        entry["usd"] = float(opts["usd"])
    if rest[2:]:
        entry["note"] = " ".join(rest[2:])
    added = append_ledger(config_home(), [entry])
    print(f"logged {label} {amount:g}{unit} job={job}" + ("" if added else " (already recorded)"))


def main() -> None:
    if len(sys.argv) > 1 and sys.argv[1] == "record":
        record_main(sys.argv[2:])
        return
    if len(sys.argv) > 1 and sys.argv[1] == "log":
        log_main(sys.argv[2:])
        return
    if len(sys.argv) > 1 and sys.argv[1] == "handoff":
        handoff_main(sys.argv[2:])
        return
    if len(sys.argv) > 1 and sys.argv[1] == "backfill":
        backfill_main(sys.argv[2:])
        return
    config_dir = Path(sys.argv[1])
    session_id = sys.argv[2]
    usd_jpy = float(sys.argv[3]) if len(sys.argv) > 3 else 0.0
    transcript = find_transcript(config_dir, session_id)
    family = family_sessions(config_dir, session_id) if transcript is not None else []
    key = cache_key(config_dir, session_id, usd_jpy, transcript, family)
    cache = cache_path(session_id)
    out = None
    try:
        kept = json.loads(cache.read_text(encoding="utf-8"))
        if kept.get("key") == key:
            out = kept["out"]
    except (OSError, ValueError, AttributeError, KeyError, TypeError):
        pass
    if out is not None:
        sys.stdout.write(with_project(out, config_dir, session_id, usd_jpy))
        return
    out = usage_json(config_dir, session_id, usd_jpy, transcript, family)
    sys.stdout.write(with_project(out, config_dir, session_id, usd_jpy))
    try:
        cache.parent.mkdir(parents=True, exist_ok=True)
        tmp = cache.with_name(f".{cache.name}.{os.getpid()}.tmp")
        # The key from before reading: a line written meanwhile, or a ledger or run-count file
        # written by this run, makes the next call read again rather than keep a stale result.
        tmp.write_text(json.dumps({"key": key, "out": out}), encoding="utf-8")
        os.replace(tmp, cache)
    except OSError:
        pass


def cache_path(session_id: str) -> Path:
    name = re.sub(r"[^\w-]", "_", session_id)
    return load_family().CACHE_DIR / "usage" / f"{name}.json"


def cache_key(config_dir: Path, session_id: str, usd_jpy: float, transcript: Path | None,
              family: list[tuple[str, Path]]) -> str:
    """Changes when anything the output is read from changes, and every hour (rates in force)."""
    paths = [Path(__file__)]
    paths += [config_dir / f for f in (RATES_FILE, HISTORY_FILE, PLAN_PRICES_FILE, LEDGER_FILE, CATALOG_FILE, FLAT_RUNS_FILE, GEN_LEDGER_FILE, HANDOFF_FILE)]
    if transcript is not None:
        paths += [transcript, *subagent_files(transcript, session_id)]
    for child_id, child in family:
        paths += [child, *subagent_files(child, child_id)]
    parts = [session_id, repr(usd_jpy), datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H")]
    for path in paths:
        try:
            st = path.stat()
            parts.append(f"{path}:{st.st_size}:{st.st_mtime_ns}")
        except OSError:
            parts.append(f"{path}:-")
    return hashlib.sha256("\n".join(parts).encode()).hexdigest()


def usage_json(config_dir: Path, session_id: str, usd_jpy: float, transcript: Path | None,
               family: list[tuple[str, Path]]) -> str:
    result = {"main": [], "sub": [], "subCount": 0, "services": []}
    if transcript is not None:
        seen: set[str] = set()
        rates = load_rates(config_dir)
        services = Services(rates)
        result["main"] = read_rows(transcript, seen, session_id)
        sub_files = subagent_files(transcript, session_id)
        result["subCount"] = len(sub_files)
        for path in sub_files:
            result["sub"].extend(read_rows(path, seen, session_id))
        read_session(services, transcript, session_id)
        ledger = read_ledger(config_dir)
        me = own_host(session_id)
        services.ledger(ledger, {me} if me else set(), {session_id})
        book = RateBook(config_dir, usd_jpy)
        services.record_plans(book, usd_jpy)
        catalog = load_catalog(config_dir)
        flat = FlatRates(config_dir, book)
        result["services"] = services.summary(book, catalog, flat)
        if family:
            together = Services(rates)
            read_session(together, transcript, session_id)
            child_rows: list[list] = []
            for child_id, child in family:
                read_session(together, child, child_id)
            hosts = {me} if me else set()
            hosts.update(local for _, _, local, _ in family_entries(config_dir, session_id)[1])
            together.ledger(ledger, hosts, {session_id, *(cid for cid, _ in family)})
            for child_id, child in family:
                child_rows.extend(read_rows(child, seen, child_id))
                for path in subagent_files(child, child_id):
                    child_rows.extend(read_rows(path, seen, child_id))
            earlier = len(_EARLIER.get(session_id, ()))
            result["family"] = {"count": len(family), "earlier": earlier, "rows": child_rows,
                                "services": together.summary(book, catalog, flat)}
    return json.dumps(result, separators=(",", ":"), ensure_ascii=False)


def subagent_files(transcript: Path, session_id: str) -> list[Path]:
    return sorted((transcript.parent / session_id / "subagents").rglob("*.jsonl"))


def read_session(services: Services, transcript: Path, session_id: str) -> None:
    services.read(transcript, session_id)
    for path in subagent_files(transcript, session_id):
        services.read(path, session_id)


def backfill_main(argv: list[str]) -> None:
    """usage.py backfill <config dir> <CLI session id>: the one-time backfill (hooks/backfill.py)."""
    spec = __import__("importlib.util").util.spec_from_file_location("band_backfill", Path(__file__).with_name("backfill.py"))
    module = __import__("importlib.util").util.module_from_spec(spec)
    spec.loader.exec_module(module)
    result = module.backfill(sys.modules[__name__], Path(argv[0]), argv[1])
    print(json.dumps(result, ensure_ascii=False))


def load_family():
    family = __import__("importlib.util").util
    spec = family.spec_from_file_location("band_family", Path(__file__).with_name("family.py"))
    module = family.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_FAMILY: dict[str, tuple] = {}
_EARLIER: dict[str, set[str]] = {}


def family_entries(config_dir: Path, session_id: str) -> tuple[dict | None, list[tuple[str, Path, str, str]]]:
    """This session's own record (None when it has none), and the sessions started from it:
    (CLI id, transcript, app id, title) each (see family.py)."""
    if session_id in _FAMILY:
        return _FAMILY[session_id]
    result: tuple[dict | None, list] = (None, [])
    try:
        module = load_family()
        # With the app's id in the environment the shared list of started sessions is enough;
        # otherwise this session's own record has to be found among all of them.
        rows = module.spawned_records() if os.environ.get(module.HOST_ID) else module.records(session_id)
        me = module.local_id(rows, session_id)
        mine = next((r for r in rows if r.get("sessionId") == me), None) or ({"sessionId": me} if me else None)
        found = []
        taken = {session_id}

        def take(row: dict) -> bool:
            for cli_id in module.cli_ids(row):
                path = find_transcript(config_dir, cli_id)
                if path is not None and cli_id not in taken:
                    taken.add(cli_id)
                    found.append((cli_id, path, row["sessionId"], str(row.get("title") or "")))
                    return True
            return False

        for row in module.children(rows, me):
            take(row)
        # Sessions this one continues after a hand-off, and the sessions started from them.
        earlier_ids: set[str] = set()
        for lid in earlier_sessions(config_dir, me):
            row = module.record_by_id(lid)
            if row is not None and take(row):
                earlier_ids.add(found[-1][0])
            for child in module.children(rows, lid):
                if take(child):
                    earlier_ids.add(found[-1][0])
        _EARLIER[session_id] = earlier_ids
        result = (mine, found)
    except Exception:
        pass
    _FAMILY[session_id] = result
    return result


def family_sessions(config_dir: Path, session_id: str) -> list[tuple[str, Path]]:
    """The transcripts of the sessions started from this one."""
    return [(cli_id, path) for cli_id, path, _, _ in family_entries(config_dir, session_id)[1]]


def own_host(session_id: str) -> str | None:
    """This session's app id (local_...), when the app started it."""
    found = os.environ.get(HOST_ENV)
    if found:
        return found
    mine, _ = family_entries(config_home(), session_id)
    return mine.get("sessionId") if mine else None


PRICING_FILE = Path("config/pricing.json")
PROJECT_FILE = Path("config/work-status/projects.json")


def with_project(out: str, config_dir: Path, session_id: str, usd_jpy: float) -> str:
    """The usage JSON with "project" added when this session belongs to a project of two or more
    sessions (see project.py); a failure leaves the usage as it is."""
    try:
        project = project_summary(config_dir, session_id, usd_jpy)
    except Exception:
        project = None
    if not project:
        return out
    body = json.loads(out)
    body["project"] = project
    return json.dumps(body, separators=(",", ":"), ensure_ascii=False)


def request_usd(pricing: dict, row: list) -> float:
    """API-equivalent USD of one request row (the band's requestUsd)."""
    model, inp, out, read, w5, w1 = row
    models = pricing.get("models") or {}
    key = next((k for k in models if str(model).startswith(k)), None)
    entry = models.get(key) if key else None
    if not isinstance(entry, dict):
        return 0.0
    if "tiers" in entry:
        prompt = inp + read + w5 + w1
        entry = next((t for t in entry["tiers"] if t.get("max_prompt_tokens") is None or prompt <= t["max_prompt_tokens"]), None)
        if entry is None:
            return 0.0
    return (inp * entry.get("input", 0) + out * entry.get("output", 0) + read * entry.get("cache_read", 0)
            + w5 * entry.get("cache_write_5m", 0) + w1 * entry.get("cache_write_1h", 0)) / 1_000_000


def member_files(config_dir: Path, row: dict, taken: set[str]) -> list[tuple[str, Path]]:
    """The transcripts of one session (each file it ran in, a new one after each time it ran out of
    context), skipping ones already counted."""
    found = []
    for cli_id in [*(row.get("transcripts") or []), row.get("cliSessionId"), row.get("lastAssistantCliSessionId")]:
        if isinstance(cli_id, str) and cli_id and cli_id not in taken:
            path = find_transcript(config_dir, cli_id)
            if path is not None:
                taken.add(cli_id)
                found.append((cli_id, path))
    return found


def member_usage(config_dir: Path, row: dict, files: list[tuple[str, Path]], usd_jpy: float,
                 ledger: list[dict], pricing: dict) -> dict:
    """One session's own Claude cost (USD) and generation summary, kept per session in
    <cache>/project/<app id>.json while none of its files, its ledger lines, or the rate files change."""
    local = row["sessionId"]
    clis = {cid for cid, _ in files}
    mine = [e for e in ledger if e.get("host") == local or e.get("cli") in clis]
    paths = [Path(__file__), Path(__file__).with_name("project.py")]
    paths += [config_dir / f for f in (RATES_FILE, HISTORY_FILE, PLAN_PRICES_FILE, LEDGER_FILE, CATALOG_FILE, FLAT_RUNS_FILE, PRICING_FILE)]
    for cid, path in files:
        paths += [path, *subagent_files(path, cid)]
    parts = [local, repr(usd_jpy), datetime.date.today().isoformat(), json.dumps(mine, sort_keys=True)]
    for path in paths:
        try:
            st = path.stat()
            parts.append(f"{path}:{st.st_size}:{st.st_mtime_ns}")
        except OSError:
            parts.append(f"{path}:-")
    key = hashlib.sha256("\n".join(parts).encode()).hexdigest()
    cache = load_family().CACHE_DIR / "project" / f"{re.sub(r'[^\w-]', '_', local)}.json"
    try:
        kept = json.loads(cache.read_text(encoding="utf-8"))
        if kept.get("key") == key:
            return kept["value"]
    except (OSError, ValueError, AttributeError, KeyError, TypeError):
        pass
    seen: set[str] = set()
    usd = 0.0
    services = Services(load_rates(config_dir))
    for cid, path in files:
        for p in [path, *subagent_files(path, cid)]:
            usd += sum(request_usd(pricing, r) for r in read_rows(p, seen, cid))
        read_session(services, path, cid)
    services.ledger(ledger, {local}, clis)
    book = RateBook(config_dir, usd_jpy)
    value = {"claudeUsd": round(usd, 6),
             "services": services.summary(book, load_catalog(config_dir), FlatRates(config_dir, book))}
    try:
        cache.parent.mkdir(parents=True, exist_ok=True)
        tmp = cache.with_name(f".{cache.name}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps({"key": key, "value": value}, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, cache)
    except OSError:
        pass
    return value


SUMMED = ("amount", "jobs", "yen", "unpriced", "usd", "units")
JOINED = ("rates", "yenPerUsd", "sources")


def merge_services(lists: list[list[dict]]) -> list[dict]:
    """Several sessions' generation summaries as one: amounts added, rates and sources joined,
    in the first list's order (every summary lists the whole catalog)."""
    merged: dict[tuple[str, str], dict] = {}
    for items in lists:
        for item in items:
            key = (item.get("kind", ""), item.get("id", ""))
            if key not in merged:
                merged[key] = dict(item)
                continue
            into = merged[key]
            for f in SUMMED:
                if isinstance(item.get(f), (int, float)):
                    into[f] = round((into.get(f) or 0) + item[f], 6)
            for f in JOINED:
                if isinstance(item.get(f), list):
                    into[f] = sorted(set(into.get(f) or []) | set(item[f]))
    return list(merged.values())


def gen_yen(services: list[dict], usd_jpy: float) -> tuple[float, bool]:
    """Yen of the generation services (subscription estimates left out) and whether some use has no price."""
    total, partial = 0.0, False
    for item in services:
        if item.get("kind") != "api":
            continue
        total += item.get("yen") or 0.0
        usd = item.get("usd") or 0.0
        if usd > 0 and usd_jpy > 0:
            total += usd * usd_jpy
        if (item.get("unpriced") or 0) > 0 or (usd > 0 and usd_jpy <= 0):
            partial = True
    return total, partial


def project_summary(config_dir: Path, session_id: str, usd_jpy: float) -> dict | None:
    """{"name", "count", "claudeUsd", "services", "sessions": [{"title", "relation", "isSelf",
    "claudeUsd", "genYen", "genPartial"}]} for this session's project, or None."""
    family = load_family()
    module = __import__("importlib.util").util
    spec = module.spec_from_file_location("band_project", Path(__file__).with_name("project.py"))
    project = module.module_from_spec(spec)
    spec.loader.exec_module(project)
    rows = family.index()
    me = own_host(session_id) or family.local_id(rows, session_id)
    config = project.load_config(config_dir)
    projects = project.Projects(rows, read_handoffs(config_dir), config, family.transcripts())
    if not me:
        # A session with no record: the file chain this CLI id belongs to.
        me = next((sid for sid, clis in projects.files.items() if session_id in clis), None)
        if not me:
            return None
    name, members = projects.members(me)
    if not name:
        return None
    spec = module.spec_from_file_location("band_session_ledger", Path(__file__).with_name("session_ledger.py"))
    book_module = module.module_from_spec(spec)
    spec.loader.exec_module(book_module)
    ledger_path = book_module.path_for(config, name)
    kept = book_module.read(ledger_path)
    known = {row["sessionId"] for row, _ in members}
    # Sessions the ledger holds but the app and the transcripts no longer show.
    for sid, old in kept.items():
        if sid not in known:
            members.append(({"sessionId": sid, "title": old.get("title", ""), "fromLedger": old}, old.get("relation", "")))
    if len(members) < 2:
        return None
    ledger = read_ledger(config_dir)
    pricing = load_json(config_dir / PRICING_FILE) or {}
    taken: set[str] = set()
    sessions, lists, total, written = [], [], 0.0, []
    for row, relation in members:
        old = kept.get(row["sessionId"])
        if row.get("fromLedger") is not None:
            value, source, ids = None, "ledger", (old or {}).get("transcripts", "")
            files = []
        else:
            files = member_files(config_dir, row, taken)
            source, ids = "transcripts", ",".join(cid for cid, _ in files)
        if row["sessionId"] == me and not any(cid == session_id for cid, _ in files):
            path = find_transcript(config_dir, session_id)
            if path is not None and session_id not in taken:
                taken.add(session_id)
                files.append((session_id, path))
        if files:
            value = member_usage(config_dir, row, files, usd_jpy, ledger, pricing)
            yen, partial = gen_yen(value["services"], usd_jpy)
            gone = old is not None and any(t and t not in ids.split(",") for t in old.get("transcripts", "").split(","))
            if gone and book_module.number(old, "claude_usd") > value["claudeUsd"]:
                # Some of its files were deleted: the ledger's figure from before stays.
                value = {**value, "claudeUsd": book_module.number(old, "claude_usd")}
                ids = old.get("transcripts", "")
                source = "transcripts+ledger"
            if gone and book_module.number(old, "gen_yen") > yen:
                value = {**value, "services": book_module.services_of(old)}
                yen, partial = book_module.number(old, "gen_yen"), old.get("gen_partial") == "1"
                source = "transcripts+ledger"
        elif old is not None:
            value = {"claudeUsd": book_module.number(old, "claude_usd"), "services": book_module.services_of(old)}
            yen, partial, source, ids = book_module.number(old, "gen_yen"), old.get("gen_partial") == "1", "ledger", old.get("transcripts", "")
        elif row["sessionId"] == me:
            value = member_usage(config_dir, row, files, usd_jpy, ledger, pricing)
            yen, partial = gen_yen(value["services"], usd_jpy)
        else:
            continue
        total += value["claudeUsd"]
        lists.append(value["services"])
        started = book_module.iso(row.get("createdAt")) or (old or {}).get("started", "")
        sessions.append({"id": row["sessionId"], "top": row.get("top") or row["sessionId"], "parent": row.get("parent") or "",
                         "title": str(row.get("title") or ""), "relation": relation, "isSelf": row["sessionId"] == me,
                         "started": started, "claudeUsd": value["claudeUsd"],
                         "genYen": round(yen, 2), "genPartial": partial})
        written.append({"session": row["sessionId"], "title": str(row.get("title") or ""), "relation": relation,
                        "started": started, "transcripts": ids, "claude_usd": f"{value['claudeUsd']:.6f}",
                        "gen_yen": f"{yen:.2f}", "gen_partial": "1" if partial else "0",
                        "services": book_module.services_cell(value["services"]), "source": source})
    order = sorted(range(len(sessions)), key=lambda i: sessions[i]["started"] or "")
    sessions = [sessions[i] for i in order]
    book_module.write(ledger_path, [written[i] for i in order], kept)
    if len(sessions) < 2:
        return None
    return {"name": name, "count": len(sessions), "claudeUsd": round(total, 6),
            "services": merge_services(lists), "sessions": sessions}


if __name__ == "__main__":
    main()
