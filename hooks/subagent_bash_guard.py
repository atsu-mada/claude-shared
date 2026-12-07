#!/usr/bin/env python3
"""PreToolUse hook: block destructive shell commands issued by subagents (incl. workflow agents).

Main-session commands pass through unchanged; only calls whose hook input carries
an agent_id are checked. Exit code 2 blocks the call and returns stderr to the agent.
"""
import json
import re
import sys

PATTERNS = [
    (r"\brm\s+(-[a-zA-Z]*[rRf][a-zA-Z]*\s+)+", "rm with -r or -f"),
    (r"\bgit\s+reset\s+--hard\b", "git reset --hard"),
    (r"\bgit\s+clean\s+-[a-zA-Z]*[fdx]", "git clean"),
    (r"\bgit\s+push\b[^\n]*(--force\b|-f\b|--force-with-lease\b)", "git push --force"),
    (r"\bgit\s+(checkout|restore)\s+(--\s+)?\.(\s|$)", "discard all working-tree changes"),
    (r"\bgit\s+branch\s+-D\b", "git branch -D"),
    (r"\bgit\s+worktree\s+remove\b", "git worktree remove"),
    (r"\bfind\b[^\n]*\s-delete\b", "find -delete"),
    (r"\bshutil\.rmtree\b|\bos\.(remove|unlink|rmdir)\b|\bPath\([^)]*\)\.unlink\b", "file deletion from inline code"),
    (r"\bunlink(Sync)?\(|\brmSync\(|\brmdirSync\(", "file deletion from inline JS"),
    (r"\bdd\s+[^\n]*\bof=", "dd to a target"),
    (r"\bmkfs\b|\bdiskutil\s+(erase|reformat)", "disk formatting"),
    (r">\s*/dev/(disk|sd)", "write to a raw disk"),
]


def main() -> int:
    try:
        data = json.load(sys.stdin)
    except Exception:
        return 0
    if not data.get("agent_id"):
        return 0
    if data.get("tool_name") != "Bash":
        return 0
    command = (data.get("tool_input") or {}).get("command", "")
    for pattern, label in PATTERNS:
        if re.search(pattern, command):
            print(
                f"Blocked for subagents: {label}. Report the command and its reason to the main session "
                "instead of running it.",
                file=sys.stderr,
            )
            return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
