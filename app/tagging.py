"""Tag suggestions: instructions for the model and clean-up of what it returns.

The model is not shown your existing tags: when it was, it kept choosing the
broadest ones ("life", "existence") for almost every card. It names the themes
freely, and a suggested tag is then replaced by one of yours only when the two
mean nearly the same thing ("loneliness" becomes your "solitude"), so the tag
list stays consistent without everything drifting to a few general words."""
from __future__ import annotations

import math

from .text import ascii_fold, one_line, plain

MAX_TAGS = 3
SAME_MEANING = 0.80     # similarity at or above which a new tag is merged into an existing one

INSTRUCTIONS = (
    "Also choose the 1 to 3 topic tags that clearly say what the text is about; fewer is better. "
    "Tags are always English, lowercase, one or two words, even when the text is Turkish. "
    "Name its specific themes (for example: courage, solitude, agriculture, shame), not things it only "
    "mentions in passing, and not names of people or books. Avoid very broad tags such as life, existence, "
    "humanity or time unless the text is specifically about that."
)

_vectors: dict[str, list[float]] = {}     # tag -> meaning vector, kept while the app runs


def _cos(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    return dot / (math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b)) or 1)


def _merge_by_meaning(tags: list[str], existing: list[str]) -> list[str]:
    """Replace each new tag by an existing tag that means nearly the same, when there is one."""
    from . import llm
    new = [t for t in tags if t not in existing]
    if not new or not existing or not llm.embed_available():
        return tags
    missing = [t for t in set(new) | set(existing) if t not in _vectors]
    if missing:
        vecs = llm.embed(missing)
        if vecs is None:
            return tags
        _vectors.update(zip(missing, vecs))
    out = []
    for t in tags:
        if t in existing:
            out.append(t)
            continue
        best = max(existing, key=lambda e: _cos(_vectors[t], _vectors[e]))
        out.append(best if _cos(_vectors[t], _vectors[best]) >= SAME_MEANING else t)
    return out


def clean(suggested, existing: list[str], by_meaning: bool = True) -> list[str]:
    """Lowercase, drop junk, merge near-duplicates into existing tags, keep at most three."""
    by_fold = {ascii_fold(t): t for t in existing}
    for t in list(existing):                      # plural of an existing tag counts as that tag
        by_fold.setdefault(ascii_fold(t) + "s", t)
        if t.endswith("s"):
            by_fold.setdefault(ascii_fold(t[:-1]), t)
    tags: list[str] = []
    for raw in suggested if isinstance(suggested, list) else []:
        t = one_line(str(raw)).strip("#.,;:\"'").lower()
        if not t or len(t) > 30 or len(t.split()) > 3:
            continue
        tags.append(by_fold.get(ascii_fold(t), t))
    if by_meaning:
        tags = _merge_by_meaning(tags, existing)
    out: list[str] = []
    for t in tags:
        if t not in out:
            out.append(t)
    return out[:MAX_TAGS]


_SCHEMA = {"type": "object", "properties": {"tags": {"type": "array", "items": {"type": "string"}}}, "required": ["tags"]}


def suggest(text: str, existing: list[str]) -> list[str]:
    """Tags for a long text such as a poem, without touching the text itself."""
    from . import llm
    answer = llm.chat_json(
        "You are given a poem or passage. " + INSTRUCTIONS + ' Answer with JSON: {"tags": ["<tag>", ...]}.',
        f"Text:\n{plain(text)[:2500]}", _SCHEMA)
    return clean((answer or {}).get("tags"), existing)
