"""Small text helpers shared by storage, correction and verification."""
from __future__ import annotations

import re
import unicodedata

_TR_MAP = str.maketrans({
    "ı": "i", "İ": "i", "I": "i",
    "ş": "s", "Ş": "s",
    "ğ": "g", "Ğ": "g",
    "ü": "u", "Ü": "u",
    "ö": "o", "Ö": "o",
    "ç": "c", "Ç": "c",
    "â": "a", "Â": "a", "î": "i", "Î": "i", "û": "u", "Û": "u",
    "’": "'", "‘": "'", "“": '"', "”": '"',
})


def ascii_fold(s: str) -> str:
    """Lowercase and map Turkish letters to their ASCII base, so that
    'Işık', 'ışık' and 'isik' all compare equal."""
    s = unicodedata.normalize("NFC", s).translate(_TR_MAP).lower()
    s = unicodedata.normalize("NFKD", s)
    return "".join(c for c in s if not unicodedata.combining(c))


_WORD_RE = re.compile(r"[^\W_]+(?:['’][^\W_]+)*", re.UNICODE)


def words(s: str) -> list[str]:
    """Words of s with punctuation dropped, original spelling kept."""
    return _WORD_RE.findall(s)


def fold_words(s: str) -> list[str]:
    return [ascii_fold(w) for w in words(s)]


def one_line(s: str) -> str:
    return re.sub(r"\s+", " ", s or "").strip()


# Bold and italic are written the Markdown way: **bold** and *italic*.
_EMPHASIS = re.compile(r"\*\*(?=\S)(.+?)(?<=\S)\*\*|\*(?=\S)(.+?)(?<=\S)\*")


def plain(s: str) -> str:
    """The text without its bold and italic marks."""
    return _EMPHASIS.sub(lambda m: m.group(1) if m.group(1) is not None else m.group(2), s or "")


def split_marks(s: str) -> tuple[str, list[tuple[int, str]]]:
    """The text without its marks, and each mark with the position in that plain text where it stood."""
    out, marks, pos = [], [], 0
    for m in _EMPHASIS.finditer(s):
        out.append(s[pos:m.start()])
        mark = "**" if m.group(1) is not None else "*"
        inner = m.group(1) if m.group(1) is not None else m.group(2)
        start = sum(len(x) for x in out)
        marks.append((start, mark))
        out.append(inner)
        marks.append((start + len(inner), mark))
        pos = m.end()
    out.append(s[pos:])
    return "".join(out), marks


def restore_marks(plain_before: str, plain_after: str, marks: list[tuple[int, str]]) -> str:
    """Put bold and italic marks back into a corrected version of the plain text.
    Corrections are letter-level, so each mark keeps its place between the same words."""
    if not marks:
        return plain_after
    from difflib import SequenceMatcher
    mapping = [0] * (len(plain_before) + 1)          # position in the old text -> position in the new
    for op, i1, i2, j1, j2 in SequenceMatcher(None, plain_before, plain_after, autojunk=False).get_opcodes():
        for k in range(i1, i2 + 1):
            mapping[k] = j1 + (k - i1 if op == "equal" else (0 if k == i1 else j2 - j1))
    out, last = [], 0
    for at, mark in sorted(marks, key=lambda m: m[0]):
        to = mapping[min(at, len(plain_before))]
        out.append(plain_after[last:to])
        out.append(mark)
        last = to
    out.append(plain_after[last:])
    return "".join(out)
