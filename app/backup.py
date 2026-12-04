"""Backs the library up to its own git repository (your private GitHub repository).

Whenever cards, poems, books, people or topics change, a backup is scheduled
for a short while later, so a burst of edits becomes one commit. A backup
commits every change in the library folder (hand edits too) and pushes it.
If the push fails (offline, signed out), the commit stays on the Mac and is
pushed with the next backup. Nothing happens if the library is not a git
repository or `backup` is switched off in settings.json."""
from __future__ import annotations

import os
import subprocess
import threading
import time
from datetime import datetime

from .config import LIBRARY, SETTINGS

DELAY = float(SETTINGS.get("backup_delay", 30))      # seconds to wait after the last change

_lock = threading.Lock()
_timer: threading.Timer | None = None
state = {"enabled": False, "last_ok": None, "last_try": None, "error": "", "pending": False}

# git and the GitHub sign-in helper live here; they are not on PATH when the app is started from the Dock
_ENV = dict(os.environ, PATH=os.environ.get("PATH", "") + ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
            GIT_TERMINAL_PROMPT="0")


def enabled() -> bool:
    return bool(SETTINGS.get("backup", True)) and (LIBRARY / ".git").exists()


def _git(*args: str, timeout: float = 60) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-c", "core.quotePath=false", "-C", str(LIBRARY), *args], capture_output=True, text=True,
                          timeout=timeout, env=_ENV)


def _message(changed: list[str]) -> str:
    names = sorted({line[3:].strip().strip('"').split("/")[-1].removesuffix(".md") for line in changed})
    shown = ", ".join(names[:4]) + (f" and {len(names) - 4} more" if len(names) > 4 else "")
    return f"Update {shown}" if shown else "Update library"


def run() -> dict:
    """Commit and push now. Safe to call from any thread."""
    state["enabled"] = enabled()
    if not state["enabled"]:
        return status()
    with _lock:
        state["last_try"] = time.time()
        state["pending"] = False
        try:
            _git("add", "-A")
            changed = _git("status", "--porcelain").stdout.splitlines()
            if changed:
                commit = _git("commit", "-q", "-m", _message(changed))
                if commit.returncode != 0:
                    raise RuntimeError(commit.stderr.strip() or "commit failed")
            ahead = _git("rev-list", "--count", "@{u}..HEAD")
            if ahead.returncode != 0 or ahead.stdout.strip() != "0":
                push = _git("push", "-q", "origin", "HEAD", timeout=90)
                if push.returncode != 0:
                    raise RuntimeError(push.stderr.strip().splitlines()[-1] if push.stderr.strip() else "push failed")
            state.update(last_ok=time.time(), error="")
        except (OSError, subprocess.SubprocessError, RuntimeError) as e:
            state["error"] = str(e)[:300]
    return status()


def schedule(delay: float = DELAY) -> None:
    """Back up a little later; another change before then restarts the wait."""
    global _timer
    if not enabled():
        return
    state["pending"] = True
    if _timer:
        _timer.cancel()
    _timer = threading.Timer(delay, run)
    _timer.daemon = True
    _timer.start()


def flush() -> None:
    """Run a pending backup right away (used when the app closes)."""
    if _timer:
        _timer.cancel()
    if state["pending"]:
        run()


def status() -> dict:
    state["enabled"] = enabled()
    when = state["last_ok"]
    return {**state, "last_ok_text": datetime.fromtimestamp(when).strftime("%H:%M") if when else ""}
