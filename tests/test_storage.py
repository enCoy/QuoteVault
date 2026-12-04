import pytest

from app.storage import Library, dump, parse


@pytest.fixture
def lib(tmp_path):
    return Library(tmp_path)


def test_book_round_trip(lib, tmp_path):
    book = lib.create_source("book", {"title": "Tutunamayanlar", "author": "Oğuz Atay", "year": "1972",
                                      "isbn": "9789754700114", "language": "tr"})
    q = lib.add_quote("book", book.slug, {
        "text": "Birinci satır.\nİkinci satır.", "page": "142", "keyword": "yalnızlık",
        "tags": ["Solitude", "identity", "solitude"], "note": "my own\nthought", "favorite": True, "lang": "tr",
    })
    path = tmp_path / "books" / "Tutunamayanlar.md"
    assert path.exists()
    text = path.read_text(encoding="utf-8")
    assert "author: Oğuz Atay" in text and "year: 1972" in text
    assert "isbn: '9789754700114'" in text
    assert "> Birinci satır.\n> İkinci satır." in text
    assert "- tags: solitude, identity" in text
    assert "- note: my own thought" in text

    again = Library(tmp_path)                       # fresh read from disk
    got = again.quote(q["id"])
    assert got["text"] == "Birinci satır.\nİkinci satır."
    assert got["tags"] == ["solitude", "identity"]
    assert got["favorite"] is True and got["page"] == "142" and got["verified"] == "unchecked"
    assert got["title"] == "Tutunamayanlar" and got["author"] == "Oğuz Atay" and got["year"] == 1972
    assert dump(again.source("book", "Tutunamayanlar")) == text      # stable when rewritten


def test_person_file(lib, tmp_path):
    p = lib.create_source("person", {"name": "Marcus Aurelius", "born": "121", "died": "180"})
    lib.add_quote("person", p.slug, {"text": "The soul becomes dyed with the colour of its thoughts.",
                                     "source": "Meditations, Book 5"})
    text = (tmp_path / "people" / "Marcus Aurelius.md").read_text(encoding="utf-8")
    assert text.startswith("---\ntype: person\nname: Marcus Aurelius\nborn: 121\n")
    assert "- source: Meditations, Book 5" in text


def test_hand_edited_file_is_read(tmp_path):
    (tmp_path / "books").mkdir()
    (tmp_path / "books" / "Kürk Mantolu Madonna.md").write_text(
        "---\ntitle: Kürk Mantolu Madonna\nauthor: Sabahattin Ali\n---\n\n"
        "# my notes\n\n"
        "> Quote with the marker.\n- page: 12\n- tags: love , Loss\n\n---\n\n"
        "A quote typed with no marker at all.\n\n---\n",
        encoding="utf-8")
    lib = Library(tmp_path)
    quotes = lib.quotes(kind="book", slug="Kürk Mantolu Madonna")
    assert {q["text"] for q in quotes} == {"Quote with the marker.", "A quote typed with no marker at all."}
    assert all(q["id"].startswith("q") and q["added"] for q in quotes)
    assert len({q["id"] for q in quotes}) == 2
    marked = next(q for q in quotes if q["page"] == "12")
    assert marked["tags"] == ["love", "loss"]
    # ids were written back, so they stay the same on the next start
    assert {q["id"] for q in Library(tmp_path).quotes()} == {q["id"] for q in quotes}


def test_edit_on_disk_is_picked_up(lib, tmp_path):
    book = lib.create_source("book", {"title": "Sapiens", "author": "Yuval Noah Harari"})
    q = lib.add_quote("book", book.slug, {"text": "Old wording."})
    path = tmp_path / "books" / "Sapiens.md"
    path.write_text(path.read_text(encoding="utf-8").replace("Old wording.", "New wording."), encoding="utf-8")
    import os
    os.utime(path, (path.stat().st_atime, path.stat().st_mtime + 5))
    lib.refresh()
    assert lib.quote(q["id"])["text"] == "New wording."
    path.unlink()
    lib.refresh()
    assert lib.sources() == []


def test_filters_tags_and_names(lib):
    b = lib.create_source("book", {"title": "Tehlikeli Oyunlar", "author": "Oğuz Atay"})
    p = lib.create_source("person", {"name": "Oğuz Atay"})
    o = lib.create_source("person", {"name": "Seneca"})
    lib.add_quote("book", b.slug, {"text": "Işık yok.", "tags": "loneliness, play"})
    lib.add_quote("person", p.slug, {"text": "Ben buradayım.", "tags": "loneliness", "favorite": True})
    lib.add_quote("person", o.slug, {"text": "Life is long if you know how to use it.", "tags": "time"})

    assert len(lib.quotes(name="oguz atay")) == 2                 # book author + person merged
    assert [q["text"] for q in lib.quotes(tag="time")] == ["Life is long if you know how to use it."]
    assert [q["text"] for q in lib.quotes(favorite=True)] == ["Ben buradayım."]
    assert [q["text"] for q in lib.quotes(q="isik")] == ["Işık yok."]   # search ignores Turkish accents
    assert lib.tags()[0] == {"tag": "loneliness", "count": 2}
    names = {n["name"]: n for n in lib.names()}
    assert names["Oğuz Atay"]["count"] == 2 and names["Oğuz Atay"]["books"] == 1
    assert set(names) == {"Oğuz Atay", "Seneca"}


def test_move_update_delete(lib, tmp_path):
    p = lib.create_source("person", {"name": "Albert Camus"})
    b = lib.create_source("book", {"title": "The Myth of Sisyphus", "author": "Albert Camus"})
    q = lib.add_quote("person", p.slug, {"text": "One must imagine Sisyphus happy."})
    moved = lib.move_quote(q["id"], "book", b.slug)
    assert moved["kind"] == "book" and moved["title"] == "The Myth of Sisyphus"
    assert lib.quotes(kind="person") == []
    upd = lib.update_quote(q["id"], {"verified": "yes", "evidence": "Wikiquote", "tags": ["absurd"]})
    assert upd["verified"] == "yes" and upd["tags"] == ["absurd"]
    with pytest.raises(ValueError):
        lib.update_quote(q["id"], {"verified": "maybe"})
    with pytest.raises(ValueError):
        lib.update_quote(q["id"], {"text": "  "})
    lib.delete_quote(q["id"])
    with pytest.raises(KeyError):
        lib.quote(q["id"])


def test_rename_and_name_clashes(lib, tmp_path):
    a = lib.create_source("book", {"title": "Notes", "author": "Ann"})
    with pytest.raises(ValueError):
        lib.create_source("book", {"title": "notes", "author": "Ann"})       # same book again
    b = lib.create_source("book", {"title": "Notes", "author": "Bob"})        # same title, other author
    assert b.slug == "Notes (Bob)"
    lib.add_quote("book", a.slug, {"text": "kept"})
    renamed = lib.update_source("book", a.slug, {"title": "What is: a/b?", "year": "2001"})
    assert renamed.slug == "What is a b" and renamed.meta["year"] == 2001
    assert not (tmp_path / "books" / "Notes.md").exists()
    assert (tmp_path / "books" / "What is a b.md").exists()
    assert [q["text"] for q in lib.quotes(slug="What is a b")] == ["kept"]


def test_parse_ignores_broken_header():
    meta, quotes = parse("---\ntitle: [unclosed\n---\n> still here\n")
    assert meta == {} and quotes[0]["text"] == "still here"


def test_facts_and_topics(lib, tmp_path):
    topic = lib.create_source("topic", {"name": "World War II", "description": "1939–1945"})
    book = lib.create_source("book", {"title": "Sapiens", "author": "Yuval Noah Harari"})
    fact = lib.add_quote("topic", topic.slug, {"text": "World War II began in 1939.", "type": "fact", "tags": "history"})
    lib.add_quote("book", book.slug, {"text": "Wheat domesticated us.", "tags": "history"})
    lib.add_quote("book", book.slug, {"text": "Homo sapiens appeared about 300,000 years ago.", "type": "fact"})

    text = (tmp_path / "topics" / "World War II.md").read_text(encoding="utf-8")
    assert text.startswith("---\ntype: topic\nname: World War II\n") and "- type: fact" in text
    assert "- type:" not in (tmp_path / "books" / "Sapiens.md").read_text(encoding="utf-8").split("---")[2]  # quotes are unmarked

    again = Library(tmp_path)
    assert again.quote(fact["id"])["type"] == "fact" and again.quote(fact["id"])["author"] == ""
    assert {q["text"] for q in again.quotes(card_type="fact")} == {
        "World War II began in 1939.", "Homo sapiens appeared about 300,000 years ago."}
    assert [q["text"] for q in again.quotes(card_type="quote")] == ["Wheat domesticated us."]
    assert len(again.quotes(card_type="fact", tag="history")) == 1
    assert [n["name"] for n in again.names()] == ["Yuval Noah Harari"]          # a topic is not an author
    changed = again.update_quote(fact["id"], {"type": "quote"})
    assert changed["type"] == "quote"
    with pytest.raises(ValueError):
        again.update_quote(fact["id"], {"type": "rumour"})


def test_poem_keeps_stanzas_and_indentation(lib, tmp_path):
    poet = lib.create_source("person", {"name": "Emily Dickinson"})
    text = "Hope is the thing with feathers\n  That perches in the soul,\n\nAnd sings the tune without the words,\n  And never stops at all."
    q = lib.add_quote("person", poet.slug, {"text": text, "type": "poem", "poem_title": "Hope",
                                            "evidence": "PoetryDB — https://poetrydb.org/title/Hope"})
    raw = (tmp_path / "people" / "Emily Dickinson.md").read_text(encoding="utf-8")
    assert "- poem_title: Hope" in raw and "- verified:" not in raw
    again = Library(tmp_path).quote(q["id"])
    assert again["text"] == text and again["type"] == "poem" and again["poem_title"] == "Hope"
    assert [x["id"] for x in Library(tmp_path).quotes(q="hope", card_type="poem")] == [q["id"]]


def test_poem_text_from_wikisource_html():
    from app.poems import poem_from_html
    html = ('<style>.x{}</style><span id="ws-author">Robert Frost</span><span>Robert Frost</span>'
            '<div class="poem"><p>Two roads diverged<sup class="reference">[1]</sup> in a yellow wood,<br />\n'
            'And sorry I could not travel both<br />\n<br />\nThen took the other<br />\n</p></div>')
    text, author = poem_from_html(html)
    assert author == "Robert Frost"
    assert text == "Two roads diverged in a yellow wood,\nAnd sorry I could not travel both\n\nThen took the other"


def test_poem_text_from_scanned_book_layout():
    from app.poems import poem_from_html
    html = ('<div class="ws-header ws-noexport"><p>Rewards and Fairies<br/>Kipling</p></div>'
            '<div class="wst-center"><p><span>IF—</span></p></div>'
            '<div class="wst-block-center"><p><span class="smallcaps">If</span> you can keep your head<br />\n'
            '<span class="wst-gap __gap"></span>Are losing theirs<span class="pagenum ws-pagenum">181</span><br />\n'
            'If you can trust yourself<sup class="reference">[1]</sup>\n</p>'
            '<p>If you can dream<br />Second line</p></div>')
    text, _ = poem_from_html(html)
    assert text == "If you can keep your head\n    Are losing theirs\nIf you can trust yourself\n\nIf you can dream\nSecond line"


def test_backup_commits_and_pushes(tmp_path, monkeypatch):
    import subprocess
    from app import backup
    remote, lib_dir = tmp_path / "remote.git", tmp_path / "lib"
    run = lambda *a, cwd=None: subprocess.run(["git", *a], cwd=cwd, check=True, capture_output=True)
    run("init", "-q", "--bare", str(remote))
    run("init", "-q", "-b", "main", str(lib_dir))
    for k, v in (("user.name", "t"), ("user.email", "t@example.com")):
        run("config", k, v, cwd=lib_dir)
    run("remote", "add", "origin", str(remote), cwd=lib_dir)
    (lib_dir / "README.md").write_text("x")
    run("add", "-A", cwd=lib_dir); run("commit", "-qm", "init", cwd=lib_dir); run("push", "-q", "-u", "origin", "main", cwd=lib_dir)
    monkeypatch.setattr(backup, "LIBRARY", lib_dir)
    lib = Library(lib_dir)
    lib.add_quote("person", lib.create_source("person", {"name": "Nâzım Hikmet"}).slug,
                  {"text": "Yaşamak bir ağaç gibi", "type": "poem", "poem_title": "Davet"})
    assert backup.run()["error"] == ""
    log = subprocess.run(["git", "-C", str(remote), "log", "-1", "--format=%s"], capture_output=True, text=True).stdout
    assert log.strip() == "Update Nâzım Hikmet"
    assert backup.run()["error"] == ""                       # nothing new: no empty commit
    count = subprocess.run(["git", "-C", str(remote), "rev-list", "--count", "HEAD"], capture_output=True, text=True).stdout
    assert count.strip() == "2"


def test_card_of_the_day(tmp_path, monkeypatch):
    from datetime import date
    from app import daily
    monkeypatch.setattr(daily, "CACHE_DIR", tmp_path / "cache")
    monkeypatch.setattr(daily, "writer_dates", lambda names, **k: {"orhan veli kanik": {"born": "1914-04-13"}})
    monkeypatch.setattr(daily, "occasion_matches", lambda occ, cards, strict=True: [c for c in cards if "book" in c["tags"]])
    lib = Library(tmp_path / "lib")
    p = lib.create_source("person", {"name": "Orhan Veli Kanık"})
    b = lib.create_source("book", {"title": "Sapiens", "author": "Yuval Noah Harari"})
    poem = lib.add_quote("person", p.slug, {"text": "Bedava yaşıyoruz, bedava", "type": "poem", "poem_title": "Bedava"})
    booky = lib.add_quote("book", b.slug, {"text": "Reading opens worlds.", "tags": "book"})
    other = lib.add_quote("book", b.slug, {"text": "Wheat domesticated us."})

    assert [o["name"] for o in daily.occasions_on(date(2026, 4, 23))] == ["World Book Day"]
    assert [o["name"] for o in daily.occasions_on(date(2026, 11, 19))] == ["World Philosophy Day"]  # third Thursday
    assert daily.occasions_on(date(2026, 10, 29)) == []                                          # no national days

    items = daily.build_list(lib, date(2026, 4, 23))
    assert items[0] == {"id": booky["id"], "reason": "Today is World Book Day.", "kind": "occasion"}
    assert {i["id"] for i in items} == {booky["id"], poem["id"], other["id"]}
    items = daily.build_list(lib, date(2026, 4, 13))
    assert items[0]["id"] == poem["id"] and items[0]["reason"] == "Orhan Veli Kanık was born on this day in 1914."

    first = daily.today(lib)
    assert daily.today(lib)["card"]["id"] == first["card"]["id"]          # the same card all day
    second = daily.today(lib, step=1)
    assert second["card"]["id"] != first["card"]["id"] and second["position"] == 2
    lib.delete_quote(second["card"]["id"])
    assert daily.today(lib)["card"]["id"] != second["card"]["id"]          # a deleted card is skipped


def test_card_of_the_day_settings(tmp_path, monkeypatch):
    from datetime import date
    from app import daily
    monkeypatch.setattr(daily, "CACHE_DIR", tmp_path / "cache")
    monkeypatch.setattr(daily, "writer_dates", lambda names, **k: {})
    monkeypatch.setattr(daily, "occasion_matches", lambda occ, cards, strict=True:
                        [c for c in cards if occ["name"].split()[0].lower() in c["text"].lower()])
    lib = Library(tmp_path / "lib")
    b = lib.create_source("book", {"title": "Sapiens", "author": "Yuval Noah Harari"})
    fact = lib.add_quote("book", b.slug, {"text": "World book fact.", "type": "fact"})
    quote = lib.add_quote("book", b.slug, {"text": "Anniversary of us.", "favorite": True})

    assert daily.settings(lib)["rules"]["occasions"] is True                 # defaults when nothing is saved
    saved = daily.save_settings(lib, {"types": {"fact": False}, "skip_recent_days": 999, "bogus": 1,
                                      "personal": [{"date": "06-02", "name": "Anniversary", "about": "us"},
                                                   {"date": "13-40", "name": "bad date"}]})
    assert saved["types"] == {"quote": True, "fact": False, "poem": True} and saved["skip_recent_days"] == 365
    assert saved["personal"] == [{"date": "06-02", "name": "Anniversary", "about": "us"}]
    assert "card_of_the_day" in (tmp_path / "lib" / "preferences.json").read_text()

    items = daily.build_list(lib, date(2027, 4, 23))                        # World Book Day, but facts are off
    assert [i["id"] for i in items] == [quote["id"]]
    items = daily.build_list(lib, date(2027, 6, 2))                         # your own day
    assert items[0] == {"id": quote["id"], "reason": "Today: Anniversary.", "kind": "occasion"}

    daily.save_settings(lib, {"kinds": {"culture": False}})
    assert daily.occasions_on(date(2027, 4, 23), daily.settings(lib)) == []   # World Book Day is in "culture"
    daily.save_settings(lib, {"off": ["International Day of Peace"]})
    assert daily.occasions_on(date(2027, 9, 21), daily.settings(lib)) == []
    daily.save_settings(lib, {"favorites_only": True})
    assert {i["id"] for i in daily.build_list(lib, date(2027, 1, 5))} == {quote["id"]}
    assert fact["id"]


def test_book_summary(tmp_path, monkeypatch):
    from app import llm, summary
    lib = Library(tmp_path)
    b = lib.create_source("book", {"title": "Tutunamayanlar", "author": "Oğuz Atay"})
    ids = [lib.add_quote("book", b.slug, {"text": t, "lang": "tr", "note": n})["id"] for t, n in
           [("Bir.", ""), ("İki.", "beni çok etkiledi"), ("Üç.", "")]]
    with pytest.raises(ValueError):
        summary.write(lib, "topic", "x")
    seen = {}

    def fake(system, user, schema, **kw):
        seen.update(system=system, user=user, options=kw.get("options"))
        return {"summary": "Birinci paragraf, yeterince uzun bir yansıma.\n\nİkinci paragraf.",
                "themes": ["Yalnızlık", "yalnızlık", "kimlik"], "passages": [2, 9, "x"]}

    monkeypatch.setattr(llm, "available", lambda: True)
    monkeypatch.setattr(llm, "chat_json", fake)
    fields = summary.write(lib, "book", b.slug)
    assert "Write in Turkish" in seen["system"] and "Your note: beni çok etkiledi" in seen["user"]
    assert seen["options"] == {"num_ctx": 8192}
    assert fields["summary_themes"] == ["yalnızlık", "kimlik"] and fields["summary_passages"] == [ids[1]]
    raw = (tmp_path / "books" / "Tutunamayanlar.md").read_text(encoding="utf-8")
    assert "summary: |" in raw                                       # readable block in the file
    again = Library(tmp_path).source("book", b.slug)
    assert again.meta["summary"] == "Birinci paragraf, yeterince uzun bir yansıma.\n\nİkinci paragraf."
    assert again.meta["summary_cards"] == 3 and len(again.quotes) == 3
    summary.remove(lib, "book", b.slug)
    assert not any(k.startswith("summary") for k in Library(tmp_path).source("book", b.slug).meta)
    lib.delete_quote(ids[0])
    with pytest.raises(ValueError):
        summary.write(lib, "book", b.slug)                            # fewer than three cards


def test_share_save_only_from_this_mac(tmp_path, monkeypatch):
    import base64
    from fastapi.testclient import TestClient
    from app import main
    monkeypatch.setitem(main.SETTINGS, "share_dir", str(tmp_path / "shared"))
    png = "data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"0" * 20).decode()
    far = TestClient(main.app, client=("192.168.1.20", 5000))           # another device on the Wi-Fi
    assert far.post("/api/share/save", json={"name": "x", "data": png}).status_code == 403
    near = TestClient(main.app, client=("127.0.0.1", 5000))
    r = near.post("/api/share/save", json={"name": "Ben: ölmek/istemiyorum", "data": png}).json()
    assert r["name"] == "Ben  ölmek istemiyorum.png" and (tmp_path / "shared" / r["name"]).exists()
    assert near.post("/api/share/save", json={"name": "x", "data": "data:image/png;base64,aGVsbG8="}).status_code == 400
    assert near.post("/api/share/reveal", json={"path": "/etc/hosts"}).status_code == 404
