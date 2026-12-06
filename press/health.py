# © 2026 Neiil Apshankar. All rights reserved. Personal project — not an app, platform, or business. See NOTICE.md.
"""Which sources answered: the paper's own health record, so a source that stops answering gets noticed instead of
quietly going stale (the sports page once showed weeks-old stories for a while before anyone saw).

note() records each read of a source by this server; espn() records what readers' browsers saw from ESPN's scoreboard
(press/scores_component reports a change). Both go to static/health.json beside the app, which Streamlit serves at
/app/static/health.json: per source the time of the last good read, the last failed read and what went wrong. Nothing
personal and no keys: just outlet names and times. Writing is throttled and never raises."""

from __future__ import annotations

import json
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

FILE = Path(__file__).resolve().parents[1] / "static" / "health.json"
QUIET = 600            # seconds: a source that keeps answering is written at most this often
_lock = threading.Lock()
_state: dict = {}
_written: dict[str, float] = {}


def _load() -> dict:
    try:
        return json.loads(FILE.read_text())
    except (OSError, ValueError):
        return {"sources": {}}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def note(source: str, ok: bool, detail: str = "") -> None:
    """One read of one source by this server. A failure, or a change from failing to answering, is written at once;
    a source that keeps answering at most every QUIET seconds."""
    try:
        with _lock:
            if not _state:
                _state.update(_load())
            s = _state.setdefault("sources", {}).setdefault(source, {})
            was_failing = bool(s.get("fail")) and (not s.get("ok") or s["fail"] > s["ok"])
            if ok:
                s["ok"] = _now()
                s.pop("detail", None)
                due = was_failing or time.time() - _written.get(source, 0) >= QUIET
            else:
                s["fail"], s["detail"] = _now(), (detail or "no answer")[:200]
                due = True
            if due:
                _written[source] = time.time()
                _save()
    except Exception:
        pass


def espn(report: dict | None) -> None:
    """What a reader's browser saw from ESPN's scoreboard: {"ok": bool, "failed": [league, ...], "at": ...}."""
    if not isinstance(report, dict) or "ok" not in report:
        return
    failed = [str(x)[:40] for x in report.get("failed") or []][:12]
    note("ESPN scores (readers' browsers)", bool(report["ok"]),
         "" if report["ok"] else "ESPN didn't answer for: " + (", ".join(failed) or "every league"))


def _save() -> None:
    _state["made_at"] = _now()
    FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(_state, indent=1, sort_keys=True))
    tmp.replace(FILE)


def ensure() -> None:
    """Create the health file if there is none yet, so it can be read before anyone has opened the paper."""
    try:
        if not FILE.exists():
            with _lock:
                _state.setdefault("sources", {})
                _save()
    except Exception:
        pass


def check() -> str:
    """Read every headline source once, as the paper would, and record each (run hourly on the paper's server by
    press-health.timer, so a source that stops answering is noticed even when no one is reading). The Guardian and
    New York Times APIs are left out: their free keys have small daily allowances, and the paper uses them itself."""
    from concurrent.futures import ThreadPoolExecutor

    from press import feeds, sports

    jobs = [lambda f=f, lg=lg: sports._feed(*f, 8, lg) for lg, (_, _, fs, _) in sports.LEAGUES.items() for f in fs]
    jobs += [lambda row=row: _rss(feeds, row) for row in feeds.RSS]
    with ThreadPoolExecutor(8) as pool:
        list(pool.map(lambda job: job(), jobs))
    s = _state.get("sources") or {}
    failing = sorted(n for n, v in s.items() if v.get("fail") and (not v.get("ok") or v["fail"] > v["ok"]))
    with _lock:
        _save()
    return f"{len(jobs)} sources read; failing: {', '.join(failing) or 'none'}"


def _rss(feeds, row) -> None:
    source, section, url, ordered = row
    try:
        feeds.parse_feed(feeds._get(url).text, source, section, ordered)
        note(f"{source} ({section})", True)
    except Exception as exc:
        note(f"{source} ({section})", False, f"{type(exc).__name__}: {exc}")


if __name__ == "__main__":
    print(check())
