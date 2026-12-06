# © 2026 Neiil Apshankar. All rights reserved. Personal project — not an app, platform, or business. See NOTICE.md.
"""Sports: the leagues, their latest headlines and what people said. The scores are read elsewhere.

Scores, results, fixtures and tables come from ESPN's public scoreboard data, read by the READER'S BROWSER
(press/scores.js): ESPN refuses requests from cloud servers (the newspaper's server got 403s and empty feeds from
early December 2026, so the sports page went blank), but lets any web page read its scoreboard API. This module
gives that script each league's ESPN address and kind, and gathers the slow parts on the server: headlines from
outlets that answer servers (CBS Sports, BBC Sport, the Guardian), newest first and never older than NEWS_DAYS, and
"What people said", quoted word for word from those stories with the link.
"""

from __future__ import annotations

import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

from press import health
from press.edition import _words, same_story
from press.feeds import Story, _get, _key, parse_feed

CBS = "https://www.cbssports.com/rss/headlines/{}/"
BBC = "https://feeds.bbci.co.uk/sport/{}/rss.xml"
SPAIN = (r"\b(Spain|Spanish|La ?Liga|Real Madrid|Barcelona|Barça|Atl[eé]tico|Sevilla|Villarreal|Betis|Athletic Club|"
         r"Real Sociedad|Valencia|Girona|Mbapp[eé]|Yamal|Flick|Simeone)\b")
LEAGUES = {
    # name: (ESPN path, kind, headline feeds as (outlet, address, only titles matching), Guardian tag)
    "NBA": ("basketball/nba", "us", [("CBS Sports", CBS.format("nba"), None)], "sport/nba"),
    "NFL": ("football/nfl", "us", [("CBS Sports", CBS.format("nfl"), None)], "sport/nfl"),
    "College football": ("football/college-football", "us", [("CBS Sports", CBS.format("college-football"), None)],
                         "sport/college-football"),
    "NHL": ("hockey/nhl", "us", [("Sportsnet", "https://www.sportsnet.ca/hockey/nhl/feed/", None),      # CBS's NHL feed is
                                 ("NBC Sports", "https://www.nbcsports.com/nhl.rss", None)], "sport/nhl"),   # stale and mostly picks
    "Premier League": ("soccer/eng.1", "soccer", [("BBC Sport", BBC.format("football/premier-league"), None)],
                       "football/premierleague"),
    "LaLiga": ("soccer/esp.1", "soccer", [("BBC Sport", BBC.format("football/european"), SPAIN),
                                          ("CBS Sports", CBS.format("soccer"), SPAIN)], "football/laligafootball"),
    "Champions League": ("soccer/uefa.champions", "soccer", [("BBC Sport", BBC.format("football/champions-league"), None),
                                                             ("CBS Sports", CBS.format("soccer"), r"\b(Champions League|UCL)\b")],
                         "football/championsleague"),
    "MLS": ("soccer/usa.1", "soccer", [("CBS Sports", CBS.format("soccer"), r"\b(MLS|Major League Soccer)\b")], "football/mls"),
    "Tennis": ("tennis/atp", "tennis", [("BBC Sport", BBC.format("tennis"), None)], "sport/tennis"),
}
WEEKLY = {"NFL", "College football"}          # ESPN's default scoreboard is the current week
NO_TABLES = {"College football", "Tennis"}    # dozens of conference tables / no league table
NEWS_DAYS = 4                                  # "the latest" means the last few days: older headlines are left out


def browser_config() -> dict:
    """What press/scores.js needs about each league: ESPN path, kind, whether it plays by the week, has a table."""
    return {name: {"path": path, "kind": kind, "weekly": name in WEEKLY, "tables": name not in NO_TABLES}
            for name, (path, kind, _, _) in LEAGUES.items()}


_QUOTE = re.compile(r"[“\"‘]([^”\"’]{40,240})[”\"’]")
_NAME = r"((?:[A-Z][\w'’.-]+)(?:\s+(?:[A-Z][\w'’.-]+|de|van|von|da|di|del|la|le)){0,3})"
_VERB = r"(?:said|says|told [^.,;]{1,40}?|added|explained|insisted|admitted|wrote|posted)"
_AFTER = [re.compile(r"^[,.]?\s*" + _VERB + r"\s+" + _NAME), re.compile(r"^[,.]?\s*" + _NAME + r"\s+" + _VERB + r"\b")]
_BEFORE = re.compile(_NAME + r",?\s+(?:" + _VERB + r")(?:\s+[^:“\"]{0,40})?:\s*$")
_NOT_NAMES = {"The", "He", "She", "They", "It", "This", "That", "But", "And", "When", "After", "His", "Her", "We", "I"}


def _speaker(text: str, start: int, end: int) -> str:
    """Who said the quote between start and end, when the text names them right beside it."""
    after = text[end:end + 90]
    for pat in _AFTER:
        if (m := pat.search(after)):
            return m.group(1)
    if (m := _BEFORE.search(text[max(0, start - 90):start])):
        return m.group(1)
    return ""


def quotes(stories: list[Story], n: int = 4) -> list[tuple[str, str, Story]]:
    """Things people said, word for word: (quote, who said it, the story it came from). Only quotes whose
    speaker is named next to them, so every one says who is talking."""
    out, seen = [], set()
    for s in stories:
        for text in (s.summary, s.body[:6000]):
            found = None
            for m in _QUOTE.finditer(text or ""):
                q = m.group(1).strip().rstrip(",")
                who = _speaker(text, m.start(), m.end()).strip(" ,.")
                if q.lower() in seen or len(q.split()) < 7 or not who or who.split()[0] in _NOT_NAMES:
                    continue
                found = (q, who, s)
                break
            if found:
                seen.add(found[0].lower())
                out.append(found)
                break
        if len(out) >= n:
            break
    return out




def _feed(outlet: str, address: str, only: str | None, n: int, league: str = "") -> list[Story]:
    try:
        stories = parse_feed(_get(address).text, outlet, "Sports", True, limit=40 if only else n)
        health.note(f"{outlet} ({league or 'sports'})", True)
    except Exception as exc:
        health.note(f"{outlet} ({league or 'sports'})", False, f"{type(exc).__name__}: {exc}")
        return []
    return [s for s in stories if not only or re.search(only, s.title, re.I)][:n]


def _guardian(tag: str, n: int) -> list[Story]:
    key = _key("GUARDIAN_API_KEY")
    try:
        if not key:          # the Guardian's free feed for the league (no key, no full text)
            return parse_feed(_get(f"https://www.theguardian.com/{tag}/rss").text, "The Guardian", "Sports", True, limit=n)
        from press.feeds import GUARDIAN, _guardian_story

        body = _get(f"{GUARDIAN}/search", tag=tag, **{"page-size": n, "order-by": "newest", "api-key": key,
                                                      "show-fields": "trailText,thumbnail,bodyText,byline"}).json()["response"]
        return [s for r in body.get("results", []) if (s := _guardian_story(r, "Sports"))]
    except Exception:
        return []


def news(league: str, n: int = 8, now: datetime | None = None) -> list[Story]:
    """The league's headlines from the last NEWS_DAYS days, newest first, one entry per story. Undated stories are
    left out: there is no telling how old they are."""
    _, _, feeds, tag = LEAGUES[league]
    now = now or datetime.now(timezone.utc)
    jobs = [lambda f=f: _feed(*f, n, league) for f in feeds] + [lambda: _guardian(tag, n)]
    with ThreadPoolExecutor(len(jobs)) as pool:
        stories = [s for batch in pool.map(lambda job: job(), jobs) for s in batch]
    return newest(stories, now, n)


def newest(stories: list[Story], now: datetime, n: int) -> list[Story]:
    """Stories from the last NEWS_DAYS days, newest first, the same story from two outlets kept once (the one with
    full text, if either has it)."""
    recent = [s for s in stories if s.published and -timedelta(hours=1) <= now - s.published <= timedelta(days=NEWS_DAYS)]
    recent.sort(key=lambda s: (bool(s.body), s.published), reverse=True)
    kept: list[tuple[set[str], Story]] = []
    for s in recent:
        w = _words(s.title)
        if not any(k.url == s.url or same_story(kw, w) for kw, k in kept):
            kept.append((w, s))
    return sorted((s for _, s in kept), key=lambda s: s.published, reverse=True)[:n]
