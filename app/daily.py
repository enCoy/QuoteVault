"""Card of the day.

Each day a short list of cards is made, best first, and the same card is shown all
day; "Show another" walks down the list. The list is built from, in order:

  1. today's occasion (app/data/occasions.json): cards that match what the day is
     about, by meaning, and that the local model confirms are a fitting choice
  2. writers born or died on this day (dates looked up once on Wikidata)
  3. cards you added on this day in an earlier year
  4. random cards, favourites a little more often, recently shown ones skipped

Your settings for it, including your own days, are kept in the library
(preferences.json), so they are backed up with your cards. Everything else it
remembers (embeddings, writers' dates, what was shown) is kept outside the library,
in ~/Library/Application Support/Quote Vault/, and is not backed up."""
from __future__ import annotations

import hashlib
import json
import math
import random
import statistics
import threading
from datetime import date, timedelta
from pathlib import Path

import httpx
from rapidfuzz import fuzz

from . import llm
from .config import USER_AGENT
from .storage import Library
from .text import ascii_fold, plain

CACHE_DIR = Path.home() / "Library" / "Application Support" / "Quote Vault"
OCCASIONS = Path(__file__).parent / "data" / "occasions.json"
Z_MIN = 1.5          # how far above its usual similarity a card must score to count as a match
JUDGE_TOP = 4        # how many of the best matches the local model is asked about
RECENT_DAYS = 30     # cards shown within this many days are skipped by the random pick

_lock = threading.Lock()

DEFAULT_SETTINGS = {
    "rules": {"occasions": True, "writers": True, "anniversary": True},
    "kinds": {"international": True, "history": True, "culture": True, "season": True},
    "off": [],                       # names of single days switched off
    "personal": [],                  # your own days: {"date": "MM-DD", "name": ..., "about": ...}
    "types": {"quote": True, "fact": True, "poem": True},
    "favorites_only": False,
    "prefer_favorites": True,
    "skip_recent_days": RECENT_DAYS,
    "strict": True,                  # the local model confirms each themed match
    "open_on_start": False,          # show the card the first time the app is opened each day
}


def settings(lib: Library) -> dict:
    """The card-of-the-day settings, with defaults for anything not set."""
    try:
        saved = json.loads((lib.root / "preferences.json").read_text(encoding="utf-8")).get("card_of_the_day", {})
    except (OSError, ValueError):
        saved = {}
    out = json.loads(json.dumps(DEFAULT_SETTINGS))
    for key, value in saved.items():
        if key not in out:
            continue
        if isinstance(out[key], dict) and isinstance(value, dict):
            out[key].update({k: bool(v) for k, v in value.items() if k in out[key]})
        elif isinstance(out[key], bool):
            out[key] = bool(value)
        elif key == "skip_recent_days":
            out[key] = max(0, min(365, int(value)))
        elif key == "off":
            out[key] = [str(n) for n in value if isinstance(n, str)]
        elif key == "personal":
            out[key] = _clean_personal(value)
    return out


def _clean_personal(days) -> list[dict]:
    import re
    out = []
    for d in days if isinstance(days, list) else []:
        if not isinstance(d, dict):
            continue
        when, name = str(d.get("date", "")).strip(), " ".join(str(d.get("name", "")).split())
        if re.fullmatch(r"(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])", when) and name:
            out.append({"date": when, "name": name[:80], "about": " ".join(str(d.get("about", "")).split())[:300]})
    return out


def save_settings(lib: Library, new: dict) -> dict:
    path = lib.root / "preferences.json"
    try:
        prefs = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        prefs = {}
    prefs["card_of_the_day"] = new
    path.write_text(json.dumps(prefs, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    current = settings(lib)
    prefs["card_of_the_day"] = current          # stored cleaned
    path.write_text(json.dumps(prefs, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    with _lock:
        (CACHE_DIR / "daily.json").unlink(missing_ok=True)      # rebuild today's list with the new settings
    return current


# --------------------------------------------------------------------- cache

def _load(name: str, default):
    try:
        return json.loads((CACHE_DIR / name).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def _save(name: str, data) -> None:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    tmp = CACHE_DIR / f"{name}.tmp"
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    tmp.replace(CACHE_DIR / name)


# ----------------------------------------------------------------- occasions

def occasions_on(day: date, prefs: dict | None = None) -> list[dict]:
    """The occasions that fall on this day: built-in ones that are switched on, and your own."""
    data = all_occasions(prefs)
    out = []
    for o in data:
        if "date" in o and o["date"] == day.strftime("%m-%d"):
            out.append(o)
        elif "rule" in o:
            month, weekday, nth = o["rule"]
            if day.month == month and day.weekday() == weekday:
                index = (day.day - 1) // 7 + 1
                last = (day + timedelta(days=7)).month != month
                if index == nth or (nth == -1 and last):
                    out.append(o)
    return out


def all_occasions(prefs: dict | None = None) -> list[dict]:
    """Every occasion; with settings, only the switched-on built-in ones plus your own days."""
    built_in = json.loads(OCCASIONS.read_text(encoding="utf-8"))["occasions"]
    if prefs is None:
        return built_in
    on = [o for o in built_in if prefs["kinds"].get(o.get("kind", "international"), True) and o["name"] not in prefs["off"]]
    mine = [{**d, "about": d["about"] or d["name"], "kind": "personal"} for d in prefs["personal"]]
    return on + mine


def occasion_kinds() -> dict:
    return json.loads(OCCASIONS.read_text(encoding="utf-8")).get("kinds", {})


# ---------------------------------------------------------- matching by meaning

def _card_text(q: dict) -> str:
    parts = [q.get("poem_title") or "", plain(q["text"])[:1500], ", ".join(q.get("tags") or []), q.get("keyword") or ""]
    return "\n".join(p for p in parts if p)


def _digest(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:16]


def _vectors(items: dict[str, str], cache_name: str) -> dict[str, list[float]] | None:
    """Embeddings for {key: text}, reusing cached ones whose text has not changed."""
    cache = _load(cache_name, {})
    missing = [k for k, t in items.items() if cache.get(k, {}).get("h") != _digest(t)]
    for start in range(0, len(missing), 32):
        batch = missing[start:start + 32]
        vecs = llm.embed([items[k] for k in batch])
        if vecs is None:
            return None
        for k, v in zip(batch, vecs):
            cache[k] = {"h": _digest(items[k]), "v": [round(x, 5) for x in v]}
    for k in [k for k in cache if k not in items]:
        del cache[k]                                   # cards that were deleted
    if missing:
        _save(cache_name, cache)
    return {k: cache[k]["v"] for k in items}


def _cos(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    return dot / (math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b)) or 1)


_JUDGE = {"type": "object", "properties": {"fits": {"type": "boolean"}}, "required": ["fits"]}


def _fits(occasion: dict, q: dict) -> bool:
    answer = llm.chat_json(
        "Today is a special day. Decide whether the card below is a fitting thing to show someone today "
        "because its subject clearly relates to what the day is about. A loose word overlap is not enough, and "
        "a card whose tone would be inappropriate for the day does not fit. "
        'Answer with JSON: {"fits": true or false}.',
        f"Today: {occasion['name']} ({occasion['about']}).\n\nCard: {_card_text(q)[:1200]}", _JUDGE)
    return bool(answer and answer.get("fits") is True)


def _stem(word: str) -> str:
    w = ascii_fold(word)
    return w[:-1] if len(w) > 4 and w.endswith("s") else w


def _tag_matches(occasion: dict, cards: list[dict]) -> list[dict]:
    """Cards with a tag that is one of the words describing the occasion (books, peace, love…)."""
    words = {_stem(w) for w in occasion["about"].replace(",", " ").split() if len(w) > 3}
    hits = [q for q in cards if any(_stem(t) in words for t in q.get("tags") or [])]
    return sorted(hits, key=lambda q: not q["favorite"])


def occasion_matches(occasion: dict, cards: list[dict], strict: bool = True) -> list[dict]:
    """Cards that fit an occasion, best first. Each card's similarity to this occasion is compared with
    its similarity to all the other occasions, so a card that is close to everything does not win.
    With strict, the local model must also confirm each match."""
    if not cards:
        return []
    if not llm.embed_available():
        return _tag_matches(occasion, cards)       # the local model is off: match tags against the day's words
    occ = all_occasions()
    if occasion["name"] not in {o["name"] for o in occ}:
        occ = occ + [occasion]                       # one of your own days
    occ_vecs = _vectors({o["name"]: o["about"] for o in occ}, "occasion-vectors.json")
    card_vecs = _vectors({q["id"]: _card_text(q) for q in cards}, "card-vectors.json")
    if not occ_vecs or not card_vecs:
        return []
    target = occ_vecs[occasion["name"]]
    scored = []
    for q in cards:
        v = card_vecs[q["id"]]
        sims = [_cos(occ_vecs[o["name"]], v) for o in occ]
        mean, spread = statistics.mean(sims), statistics.pstdev(sims) or 1
        z = (_cos(target, v) - mean) / spread
        if z >= (Z_MIN if strict else Z_MIN - 0.3):
            scored.append((z, q))
    scored.sort(key=lambda t: t[0], reverse=True)
    confirmed = []
    for z, q in scored[:JUDGE_TOP]:
        if not strict or not llm.available() or _fits(occasion, q):
            confirmed.append(q)
    return confirmed


# ------------------------------------------------------------ writers' dates

def _wikidata_dates(name: str) -> dict:
    """{'born': 'YYYY-MM-DD' or '', 'died': ...} for a writer, from Wikidata. Only exact dates are kept."""
    out = {"born": "", "died": ""}
    with httpx.Client(headers={"User-Agent": USER_AGENT}, timeout=10, follow_redirects=True) as c:
        r = c.get("https://www.wikidata.org/w/api.php", params={
            "action": "wbsearchentities", "search": name, "language": "en", "uselang": "en",
            "type": "item", "limit": 5, "format": "json"})
        r.raise_for_status()
        ids = [h["id"] for h in r.json().get("search", [])
               if fuzz.ratio(ascii_fold(h.get("label", "")), ascii_fold(name)) >= 85]
        if not ids:
            return out
        r = c.get("https://www.wikidata.org/w/api.php", params={
            "action": "wbgetentities", "ids": "|".join(ids), "props": "claims", "format": "json"})
        r.raise_for_status()
        for qid in ids:
            claims = r.json().get("entities", {}).get(qid, {}).get("claims", {})
            human = any(c.get("mainsnak", {}).get("datavalue", {}).get("value", {}).get("id") == "Q5"
                        for c in claims.get("P31", []))
            if not human:
                continue
            for key, prop in (("born", "P569"), ("died", "P570")):
                try:
                    value = claims[prop][0]["mainsnak"]["datavalue"]["value"]
                    if value["precision"] >= 11 and value["time"].startswith("+"):
                        out[key] = value["time"][1:11]
                except (KeyError, IndexError):
                    pass
            return out
    return out


def writer_dates(names: list[str], refresh_days: int = 180) -> dict[str, dict]:
    """Birth and death dates for these writers, looked up once and remembered."""
    cache = _load("writer-dates.json", {})
    today = date.today().isoformat()
    changed = False
    for name in names:
        key = ascii_fold(name)
        entry = cache.get(key)
        if entry and entry.get("checked", "") >= (date.today() - timedelta(days=refresh_days)).isoformat():
            continue
        try:
            cache[key] = {**_wikidata_dates(name), "name": name, "checked": today}
            changed = True
        except (httpx.HTTPError, ValueError):
            continue                                   # offline: try again another day
    if changed:
        _save("writer-dates.json", cache)
    return {ascii_fold(n): cache.get(ascii_fold(n), {}) for n in names}


# ------------------------------------------------------------------ the pick

def _reason_year(iso: str) -> str:
    return iso[:4].lstrip("0") or iso[:4]


def build_list(lib: Library, day: date, prefs: dict | None = None) -> list[dict]:
    """Today's cards in order, each {"id", "reason", "kind"}."""
    prefs = prefs or settings(lib)
    every = lib.quotes()
    cards = [q for q in every if prefs["types"].get(q["type"], True)]
    if prefs["favorites_only"]:
        cards = [q for q in cards if q["favorite"]]
    if not cards:
        return []
    picked: list[dict] = []
    seen: set[str] = set()

    def add(q: dict, reason: str, kind: str):
        if q["id"] not in seen:
            seen.add(q["id"])
            picked.append({"id": q["id"], "reason": reason, "kind": kind})

    if prefs["rules"]["occasions"]:
        for occ in occasions_on(day, prefs):
            for q in occasion_matches(occ, cards, prefs["strict"])[:2]:
                add(q, f"Today is {occ['name']}." if occ["kind"] != "personal" else f"Today: {occ['name']}.", "occasion")

    mmdd = day.strftime("%m-%d")
    names = sorted({q["author"] for q in cards if q["author"]}) if prefs["rules"]["writers"] else []
    dates = writer_dates(names) if names else {}
    for name in names:
        d = dates.get(ascii_fold(name), {})
        for key, verb in (("born", "was born"), ("died", "died")):
            if d.get(key, "")[5:] == mmdd:
                theirs = [q for q in cards if q["author"] == name]
                theirs.sort(key=lambda q: (not q["favorite"], random.random()))
                for q in theirs[:2]:
                    add(q, f"{name} {verb} on this day in {_reason_year(d[key])}.", "writer")

    for q in cards if prefs["rules"]["anniversary"] else []:
        added = q.get("added") or ""
        if added[5:] == mmdd and added[:4] < str(day.year):
            add(q, f"You added this on this day in {added[:4]}.", "anniversary")

    history = _load("daily-history.json", {})
    skip = prefs["skip_recent_days"]
    recent = {i for d, ids in history.items() if skip and d >= (day - timedelta(days=skip)).isoformat() for i in ids}
    pool = [q for q in cards if q["id"] not in seen and q["id"] not in recent] or \
           [q for q in cards if q["id"] not in seen]
    rng = random.Random(day.isoformat())                # the same order all day
    weights = [2.0 if q["favorite"] and prefs["prefer_favorites"] else 1.0 for q in pool]
    while pool and len(picked) < 25:
        q = rng.choices(pool, weights=weights)[0]
        i = pool.index(q)
        pool.pop(i), weights.pop(i)
        add(q, "", "random")
    return picked


def today(lib: Library, step: int = 0) -> dict:
    """Today's card, or with step=1 the next one on today's list. {"card", "reason", "kind", "position", "total"}."""
    with _lock:
        day = date.today()
        state = _load("daily.json", {})
        if state.get("date") != day.isoformat() or not state.get("list") or state.get("library") != str(lib.root):
            state = {"date": day.isoformat(), "library": str(lib.root), "list": build_list(lib, day), "index": 0}
        items = state["list"]
        if not items:
            return {"card": None, "reason": "", "kind": "", "position": 0, "total": 0}
        index = (state.get("index", 0) + step) % len(items)
        # skip cards deleted since the list was made
        for _ in range(len(items)):
            try:
                card = lib.quote(items[index]["id"])
                break
            except KeyError:
                index = (index + 1) % len(items)
        else:
            state = {"date": day.isoformat(), "library": str(lib.root), "list": build_list(lib, day), "index": 0}
            _save("daily.json", state)
            return today(lib)
        state["index"] = index
        _save("daily.json", state)
        history = _load("daily-history.json", {})
        shown = history.setdefault(day.isoformat(), [])
        if card["id"] not in shown:
            shown.append(card["id"])
        cutoff = (day - timedelta(days=400)).isoformat()
        _save("daily-history.json", {d: ids for d, ids in history.items() if d >= cutoff})
        item = items[index]
        return {"card": card, "reason": item["reason"], "kind": item["kind"],
                "position": index + 1, "total": len(items)}
