"""What a book (or a writer) meant to you: a short reflection written by the local
model from your own highlights, notes and keywords, saved in the book's file.

The model is told to use only what you highlighted and noted: no plot summary
and no facts about the book from its own memory."""
from __future__ import annotations

import re
from datetime import date

from . import llm
from .storage import Library
from .text import one_line, plain

MIN_CARDS = 3
MAX_CARDS = 60          # more than this and the favourites plus an even spread of the rest are used
MAX_CHARS = 14000       # keeps the prompt inside what the local model reads at once

_SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {"type": "string"},
        "themes": {"type": "array", "items": {"type": "string"}},
        "passages": {"type": "array", "items": {"type": "integer"}},
    },
    "required": ["summary", "themes", "passages"],
}

_SYSTEM = {
    "en": "Write in English.",
    "tr": "Write in Turkish (Türkçe), with correct Turkish letters.",
}


def _pick(cards: list[dict]) -> list[dict]:
    """At most MAX_CARDS cards: all favourites, then an even spread of the rest, in the order added."""
    if len(cards) <= MAX_CARDS:
        return cards
    favs = [q for q in cards if q["favorite"]][:MAX_CARDS]
    rest = [q for q in cards if not q["favorite"]]
    room = MAX_CARDS - len(favs)
    step = len(rest) / room if room else 0
    spread = [rest[int(i * step)] for i in range(room)] if room else []
    chosen = {q["id"] for q in favs + spread}
    return [q for q in cards if q["id"] in chosen]


def _lines(cards: list[dict]) -> str:
    parts, used = [], 0
    for i, q in enumerate(cards, 1):
        kind = {"fact": " (a fact you noted)", "poem": f" (the poem \"{q.get('poem_title')}\")"}.get(q["type"], "")
        block = f"[{i}]{kind} {plain(q['text'])[:600]}"
        if q.get("note"):
            block += f"\n    Your note: {q['note']}"
        if q.get("keyword"):
            block += f"\n    Your keyword: {q['keyword']}"
        if q.get("favorite"):
            block += "\n    (marked as a favourite)"
        if used + len(block) > MAX_CHARS:
            break
        parts.append(block)
        used += len(block)
    return "\n\n".join(parts)


def write(lib: Library, kind: str, slug: str, lang: str = "") -> dict:
    """Write the reflection and save it in the file. Returns the source's new summary fields."""
    if kind not in ("book", "person"):
        raise ValueError("Summaries are written for books and people.")
    src = lib.source(kind, slug)
    cards = list(reversed(lib.quotes(kind=kind, slug=src.slug)))      # oldest first, in the order added
    if len(cards) < MIN_CARDS:
        raise ValueError(f"A summary needs at least {MIN_CARDS} cards; this one has {len(cards)}.")
    if not llm.available():
        raise ValueError("The local model is not running, so the summary cannot be written now.")
    if lang not in ("tr", "en"):
        tr = sum(q.get("lang") == "tr" for q in cards)
        lang = "tr" if tr > len(cards) / 2 else "en"
    chosen = _pick(cards)
    what = (f"the book \"{src.title}\"" + (f" by {src.author}" if src.author else "")) if kind == "book" \
        else f"the writer {src.title}"
    system = (
        f"You help a reader remember what {what} meant to them. You are given only the passages they "
        "highlighted, with their own notes and keywords. Write a short reflection of 120 to 180 words, "
        "addressed to the reader as \"you\": what they were drawn to, the themes that keep returning, any "
        "tension or change between passages, and what their notes and favourites suggest mattered most. "
        "Use only what is in the passages and notes. Do not retell the plot, do not describe the author's "
        "life, and do not add facts about the book from your own knowledge. Plain, warm and precise; no "
        "flattery, no headings, two short paragraphs at most. "
        f"{_SYSTEM[lang]} "
        "Also give 3 to 5 themes, one or two words each, in the same language as the reflection, and the "
        "numbers of the 2 or 3 passages that best capture it. "
        'Answer with JSON: {"summary": "...", "themes": ["..."], "passages": [1, 2]}.')
    answer = llm.chat_json(system, _lines(chosen), _SCHEMA, timeout=240, options={"num_ctx": 8192})
    text = (answer or {}).get("summary", "")
    text = "\n\n".join(one_line(p) for p in re.split(r"\n\s*\n", str(text)) if p.strip())
    if len(text) < 40:
        raise ValueError("The local model did not write a usable summary. Try again.")
    themes = []
    for t in (answer.get("themes") or [])[:5]:
        t = one_line(str(t)).strip(".,;:#")
        t = (t.replace("İ", "i").replace("I", "ı") if lang == "tr" else t).lower()     # Turkish İ/ı lower-case properly
        if t and len(t) <= 30 and t not in themes:
            themes.append(t)
    passages = []
    for n in answer.get("passages") or []:
        if isinstance(n, int) and 1 <= n <= len(chosen) and chosen[n - 1]["id"] not in passages:
            passages.append(chosen[n - 1]["id"])
    fields = {"summary": text, "summary_themes": themes, "summary_passages": passages[:3],
              "summary_date": date.today().isoformat(), "summary_cards": len(cards), "summary_lang": lang}
    lib.update_source(kind, src.slug, fields)
    return fields


def remove(lib: Library, kind: str, slug: str) -> None:
    src = lib.source(kind, slug)
    lib.update_source(kind, src.slug, {k: None for k in src.meta if k.startswith("summary")})   # None removes a field
