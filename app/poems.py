"""Finds the full text of a poem on the web, from free sources that publish
whole poems legally:

  PoetryDB    poetrydb.org, English poems in the public domain
  Wikisource  en.wikisource.org and tr.wikisource.org, free texts in English and Turkish

Searches by title, poet and/or a line remembered from the poem. Never raises:
sources that cannot be reached are listed in "unreachable"."""
from __future__ import annotations

import re
import time
from concurrent.futures import ThreadPoolExecutor
from html import unescape
from html.parser import HTMLParser
from urllib.parse import quote as urlquote

import httpx
from rapidfuzz import fuzz

from .config import USER_AGENT
from .text import ascii_fold, one_line

HEADERS = {"User-Agent": USER_AGENT}
TIMEOUT = httpx.Timeout(12.0, connect=4.0)
MAX_RESULTS = 10


# ------------------------------------------------------------------ PoetryDB

def _poetrydb(client: httpx.Client, title: str, author: str, words: str) -> list[dict]:
    fields, terms = [], []
    for name, value in (("title", title), ("author", author), ("lines", words)):
        if value:
            fields.append(name)
            terms.append(value.replace(";", " ").replace("/", " "))
    if not fields or fields == ["author"] and not author:
        return []
    url = f"https://poetrydb.org/{','.join(fields)}/{urlquote(';'.join(terms))}/title,author,lines"
    r = client.get(url)
    r.raise_for_status()
    data = r.json()
    if not isinstance(data, list):          # PoetryDB answers {"status": 404} when nothing matches
        return []
    out = []
    for p in data[:40]:
        lines = p.get("lines") or []
        out.append({
            "title": p.get("title", ""),
            "author": p.get("author", ""),
            "text": "\n".join(ln.rstrip() for ln in lines).strip(),
            "source": "PoetryDB",
            "url": f"https://poetrydb.org/title/{urlquote(p.get('title', ''))}",
        })
    return out


# ---------------------------------------------------------------- Wikisource

class _PoemPage(HTMLParser):
    """Collects the text inside <div class="poem"> blocks, and the author line if the page has one."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.stack: list[str] = []      # tags opened inside the current poem block
        self.depth = 0                  # >0 while inside a poem block
        self.skip = 0                   # >0 while inside a footnote marker
        self.poems: list[str] = []
        self.buf: list[str] = []
        self.author_depth = 0
        self.author: list[str] = []
        self.hidden = 0                 # >0 inside <style> or <script>

    def handle_starttag(self, tag, attrs):
        if tag in ("style", "script"):
            self.hidden += 1
            return
        a = dict(attrs)
        classes = (a.get("class") or "").split()
        if self.author_depth:
            self.author_depth += 1
        elif a.get("id") == "ws-author" or ("vcard" in classes and not self.author):
            self.author_depth = 1
        if self.depth:
            if tag in ("br",):
                self.buf.append("\n")
                return
            self.depth += 1
            if tag == "sup" or "reference" in classes:
                self.skip += 1
            self.stack.append(tag)
        elif tag == "div" and "poem" in classes:
            self.depth = 1
            self.stack = ["div"]
            self.buf = []

    def handle_startendtag(self, tag, attrs):
        if self.depth and tag == "br":
            self.buf.append("\n")

    def handle_endtag(self, tag):
        if tag in ("style", "script"):
            self.hidden = max(0, self.hidden - 1)
            return
        if self.author_depth:
            self.author_depth -= 1
        if not self.depth:
            return
        if tag == "p":
            self.buf.append("\n\n")
        if self.stack:
            opened = self.stack.pop()
            if opened == "sup" and self.skip:
                self.skip -= 1
        self.depth -= 1
        if self.depth == 0:
            self.poems.append("".join(self.buf))

    def handle_data(self, data):
        if self.hidden:
            return
        if self.author_depth and data.strip() and not self.author:
            self.author.append(data)          # the first piece only; the name can be repeated in hidden parts
        if self.depth and not self.skip:
            self.buf.append(data.replace("\n", "").replace(" ", " "))

    def text(self) -> str:
        parts = []
        for p in self.poems:
            lines = [ln.rstrip() for ln in p.split("\n")]
            parts.append(re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip("\n"))
        return "\n\n".join(x for x in parts if x.strip())


class _VersePage(HTMLParser):
    """For pages transcribed from scanned books, which have no poem block: keeps every paragraph
    that is set as verse (lines broken with <br>), skipping headers, page numbers and footnotes."""

    _SKIP = ("ws-noexport", "noprint", "ws-pagenum", "pagenum", "wst-header", "reference", "mw-references-wrap")
    _VOID = {"br", "img", "hr", "meta", "link", "input", "wbr", "source"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.stack: list[bool] = []       # for each open element: does it hide its content?
        self.para: list[str] | None = None
        self.breaks = 0
        self.stanzas: list[str] = []

    def _hidden(self) -> bool:
        return any(self.stack)

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        classes = a.get("class") or ""
        if tag == "br":
            if self.para is not None and not self._hidden():
                self.para.append("\n")
                self.breaks += 1
            return
        if tag in self._VOID:
            return
        hide = tag in ("style", "script", "sup") or any(k in classes for k in self._SKIP)
        self.stack.append(hide)
        if tag == "p" and not self._hidden():
            self.para, self.breaks = [], 0
        if "__gap" in classes and self.para is not None and not self._hidden():
            self.para.append("    ")        # an indented line

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag):
        if tag in self._VOID:
            return
        if tag == "p" and self.para is not None:
            text = "".join(self.para)
            lines = [ln.rstrip() for ln in text.split("\n")]
            if self.breaks >= 1 and any(ln.strip() for ln in lines):
                self.stanzas.append("\n".join(lines).strip("\n"))
            self.para = None
        if self.stack:
            self.stack.pop()

    def handle_data(self, data):
        if self.para is not None and not self._hidden():
            self.para.append(data.replace("\n", "").replace("\u00a0", " "))

    def text(self) -> str:
        return "\n\n".join(self.stanzas)


def poem_from_html(html: str) -> tuple[str, str]:
    """(poem text, author) from a Wikisource page's HTML; empty text if the page has no poem."""
    parser = _PoemPage()
    parser.feed(html)
    text = parser.text()
    if not text:                         # no poem block: try the scanned-book layout
        verse = _VersePage()
        verse.feed(html)
        text = verse.text()
    return text, one_line(unescape("".join(parser.author)))


def _wiki_get(client: httpx.Client, host: str, params: dict) -> dict:
    r = client.get(f"https://{host}/w/api.php", params={**params, "format": "json", "formatversion": 2})
    r.raise_for_status()
    return r.json()


def _wikisource(client: httpx.Client, host: str, title: str, author: str, words: str) -> list[dict]:
    queries = []
    if words:
        queries.append(f'"{words}"')
    if title:
        title = re.sub(r"[-—–]+$", "", title).strip() or title      # "If-" → "If"
        queries.append(f'intitle:"{title}" {author}'.strip())
        queries.append(f"{title} {author}".strip())
    elif author and not words:
        queries.append(author)
    pages: list[str] = []
    for q in queries:
        data = _wiki_get(client, host, {"action": "query", "list": "search", "srsearch": q,
                                        "srnamespace": 0, "srlimit": 5})
        for hit in data.get("query", {}).get("search", []):
            if hit["title"] not in pages:
                pages.append(hit["title"])
        if len(pages) >= 5:
            break
    out = []
    for page in pages[:5]:
        data = _wiki_get(client, host, {"action": "parse", "page": page, "prop": "text", "redirects": 1,
                                        "disablelimitreport": 1, "disableeditsection": 1})
        html = data.get("parse", {}).get("text", "")
        text, found_author = poem_from_html(html)
        if not text or len(text) > 20000:          # no poem on the page, or a whole book
            continue
        name = data.get("parse", {}).get("title", page)
        out.append({
            "title": name.split("/")[-1],
            "author": found_author,
            "text": text,
            "source": "Wikisource" if host.startswith("en.") else "Vikikaynak",
            "url": f"https://{host}/wiki/{urlquote(name.replace(' ', '_'))}",
        })
    return out


# -------------------------------------------------------------------- search

def _norm(s: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s]", " ", ascii_fold(s))).strip()


def _score(p: dict, title: str, author: str, words: str) -> float:
    score = 0.0
    if title:
        score += fuzz.ratio(_norm(title), _norm(p["title"])) / 100 * 2
    if author:
        score += fuzz.partial_ratio(ascii_fold(author), ascii_fold(p["author"])) / 100 if p["author"] else 0.3
    if words:
        score += 2 if ascii_fold(words) in ascii_fold(p["text"]) else \
            fuzz.partial_ratio(ascii_fold(words), ascii_fold(p["text"])) / 100
    return score


def _relevant(p: dict, title: str, words: str) -> bool:
    """Drops pages that only matched loosely: the title must be close, or the remembered words present."""
    if words and fuzz.partial_ratio(ascii_fold(words), ascii_fold(p["text"])) >= 85:
        return True
    if title:
        return fuzz.ratio(_norm(title), _norm(p["title"])) >= 75 or \
            len(_norm(title)) > 6 and fuzz.partial_ratio(_norm(title), _norm(p["title"])) >= 90
    return not words          # an author-only search keeps everything by that author


def search(title: str = "", author: str = "", words: str = "") -> dict:
    title, author, words = one_line(title), one_line(author), one_line(words)
    if not (title or author or words):
        return {"results": [], "unreachable": []}

    def run(name, fn, *args):
        with httpx.Client(headers=HEADERS, timeout=TIMEOUT, follow_redirects=True) as client:
            return fn(client, *args)

    jobs = {
        "PoetryDB": (_poetrydb, title, author, words),
        "Wikisource": (_wikisource, "en.wikisource.org", title, author, words),
        "Vikikaynak": (_wikisource, "tr.wikisource.org", title, author, words),
    }
    results, unreachable = [], []
    with ThreadPoolExecutor(max_workers=len(jobs)) as pool:
        futures = {name: pool.submit(run, name, *job) for name, job in jobs.items()}
        for name, fut in futures.items():
            try:
                results += fut.result(timeout=20)
            except Exception:                       # a source that fails is reported, never fatal
                unreachable.append(name)
    for p in results:
        if not p["author"] and author:
            p["author"] = author
        p["score"] = _score(p, title, author, words)
    results = [p for p in results if _relevant(p, title, words)]
    results.sort(key=lambda p: p["score"], reverse=True)
    seen, unique = set(), []
    for p in results:
        key = (ascii_fold(p["title"]), ascii_fold(p["text"][:80]))
        if key not in seen:
            seen.add(key)
            unique.append(p)
    return {"results": unique[:MAX_RESULTS], "unreachable": unreachable}


# ------------------------------------------------- links to other poetry sites

# Sites that show whole poems but do not allow copying them: the app only links to them,
# and you paste the poem yourself. Analysis and encyclopedia sites are left out.
LINK_SITES = {
    "poetryfoundation.org": "Poetry Foundation",
    "poets.org": "Poets.org",
    "allpoetry.com": "All Poetry",
    "poemhunter.com": "PoemHunter",
    "americanliterature.com": "American Literature",
    "bartleby.com": "Bartleby",
    "gutenberg.org": "Project Gutenberg",
    "poetrysociety.org.uk": "The Poetry Society",
    "antoloji.com": "Antoloji",
    "siir.gen.tr": "Şiir Gen",
    "siirtutkusu.com": "Şiir Tutkusu",
    "siirhane.com": "Şiirhane",
    "siir.ihya.org": "İhya Şiir",
    "siirantolojim.com": "Şiir Antolojim",
    "siir.sitesi.web.tr": "Şiir Sitesi",
    "edebiyatdefteri.com": "Edebiyat Defteri",
    "siirperisi.net": "Şiir Perisi",
}


def _site_of(url: str) -> str | None:
    from urllib.parse import urlparse
    host = urlparse(url).netloc.lower().removeprefix("www.")
    for domain in LINK_SITES:
        if host == domain or host.endswith("." + domain):
            return domain
    return None


def links(title: str = "", author: str = "", words: str = "") -> dict:
    """Pages on known poetry sites that seem to have the poem, found with a web search.
    Returns links and the search engine's short excerpt only; nothing is copied from the sites."""
    from .textfix import detect_lang
    title, author, words = one_line(title), one_line(author), one_line(words)
    if not (title or words):
        return {"results": [], "online": True}
    base = " ".join(x for x in (f'"{title}"' if title else "", author, f'"{words}"' if words else "") if x)
    turkish = detect_lang(f"{title} {author} {words}") == "tr"
    queries = [f"{base} şiir", f"{base} poem"] if turkish else [f"{base} poem", f"{base} şiir"]
    try:
        from ddgs import DDGS
    except ImportError:
        return {"results": [], "online": False}
    found: dict[str, dict] = {}
    failures = 0
    for q in queries:
        hits = None
        for attempt in range(2):          # the search is unofficial and sometimes refuses for a moment
            try:
                hits = DDGS(timeout=8).text(q, region="tr-tr" if "şiir" in q else "us-en", max_results=25) or []
                break
            except Exception:
                time.sleep(1.5)
        if hits is None:
            failures += 1
            continue
        for h in hits:
            url = h.get("href", "")
            domain = _site_of(url)
            if not domain or url in found:
                continue
            text = f"{h.get('title', '')} {h.get('body', '')}"
            if title and fuzz.partial_ratio(_norm(title), _norm(text)) < 80:
                continue                  # a page about something else on the same site
            found[url] = {"site": LINK_SITES[domain], "title": one_line(h.get("title", ""))[:120],
                          "excerpt": one_line(h.get("body", ""))[:200], "url": url}
        if len(found) >= 4:
            break
    return {"results": list(found.values())[:8], "online": failures < len(queries)}
