// Quote Vault interface. Plain JavaScript, no build step.

// ------------------------------------------------------------------ helpers

const view = document.getElementById("view");

// Replace what the page shows. Empty entries (null, false) are skipped.
function mount(...kids) {
  view.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
}

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== "list" && k !== "form") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

async function api(path, { method, body, form } = {}) {
  const opts = { method: method || (body || form ? "POST" : "GET") };
  if (body) { opts.headers = { "Content-Type": "application/json" }; opts.body = JSON.stringify(body); }
  if (form) opts.body = form;
  let res;
  try { res = await fetch(path, opts); }
  catch (e) { throw new Error("Quote Vault is not running on the Mac."); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof data.detail === "string" ? data.detail : "Something went wrong.");
  return data;
}

function toast(message, action) {
  const el = h("div", { class: "toast" }, h("span", {}, message));
  if (action) el.append(h("button", { onclick: () => { el.remove(); action.run(); } }, action.label));
  document.getElementById("toasts").append(el);
  setTimeout(() => el.remove(), action ? 12000 : 4000);
}

const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch (e) { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* private mode */ } },
};

const enc = encodeURIComponent;
const sourceHref = (kind, slug) => `#/source/${kind}/${enc(slug)}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

const STATUS = {
  "yes": "Verified",
  "likely": "Likely genuine",
  "reader-posted": "Found on reader sites",
  "suggestion": "A source words it differently",
  "candidate": "Possible English original found",
  "not found": "Not found in sources",
  "unchecked": "Not checked yet",
};

// The three kinds of file a card can live in.
const KIND = {
  book: { label: "Book", plural: "Books", folder: "books", add: "＋ New book", none: "No books yet", first: "Add a book first." },
  person: { label: "Person", plural: "People", folder: "people", add: "＋ New person", none: "No people yet", first: "Add a person first." },
  topic: { label: "Topic", plural: "Topics", folder: "topics", add: "＋ New topic", none: "No topics yet", first: "Add a topic first." },
};
const KINDS = Object.keys(KIND);
// A book card has a page; person and topic cards have a free-text "where".
const whereField = (kind) => (kind === "book" ? "page" : "source");
const whereText = (kind) => (kind === "book" ? "Page" : kind === "person" ? "Where it was said" : "Where it is from");
const wherePlaceholder = (kind) => (kind === "book" ? "142" : kind === "person" ? "a speech, an interview, a year" : "a book, a site, a lecture");

const state = { overview: null, status: { llm: false, voice: false } };

async function loadOverview() {
  state.overview = await api("/api/overview");
  return state.overview;
}

// Evidence is stored as "Source: Title — https://link | optional note".
function evidenceParts(evidence) {
  const [main, note] = (evidence || "").split(" | ");
  const cut = main.lastIndexOf(" — http");
  return cut < 0 ? { label: main, url: "", note } : { label: main.slice(0, cut), url: main.slice(cut + 3), note };
}

function evidenceNode(evidence) {
  const { label, url, note } = evidenceParts(evidence);
  if (!label && !note) return null;
  return h("span", {},
    url ? h("a", { href: url, target: "_blank", rel: "noopener" }, label) : label,
    note ? ` ${label ? "· " : ""}${note}` : "");
}

// Words of `after` that differ from `before` are wrapped in <mark>.
function markChanges(before, after) {
  const a = before.split(/\s+/), out = h("span", { class: "say" });
  after.split(/(\s+)/).forEach((tok, i) => {
    if (i % 2) out.append(tok);
    else out.append(a.includes(tok) ? tok : h("mark", {}, tok));
  });
  return out;
}

// --------------------------------------------------------- bold and italic

// Text is stored the Markdown way: **bold** and *italic*. These show it, and strip it.
const EMPHASIS = /\*\*(?=\S)(.+?)(?<=\S)\*\*|\*(?=\S)(.+?)(?<=\S)\*/g;
function rich(text) {
  const out = [];
  let last = 0;
  for (const m of (text || "").matchAll(EMPHASIS)) {
    out.push(text.slice(last, m.index));
    out.push(m[1] != null ? h("strong", {}, m[1]) : h("em", {}, m[2]));
    last = m.index + m[0].length;
  }
  out.push((text || "").slice(last));
  return out;
}
const plainText = (text) => (text || "").replace(EMPHASIS, (_, b, i) => (b != null ? b : i));

// ------------------------------------------------------------------ dialogs

function openDialog(title, build) {
  const dlg = h("dialog");
  const form = h("form", { method: "dialog" }, h("h3", {}, title));
  dlg.append(form);
  const close = (value) => { dlg.close(); dlg.remove(); done(value); };
  let done;
  const result = new Promise((resolve) => { done = resolve; });
  build(form, close);
  dlg.addEventListener("cancel", (e) => { e.preventDefault(); close(null); });
  dlg.addEventListener("click", (e) => { if (e.target === dlg) close(null); });
  document.body.append(dlg);
  dlg.showModal();
  return result;
}

function field(label, input) { return h("label", { class: "field" }, h("span", {}, label), input); }

// Like field(), for a control with buttons of its own. It must not sit inside a <label>:
// a label hands clicks on to the first button in it, so one click on a tag's cross
// would remove that tag and then the next one as well.
function group(label, control) { return h("div", { class: "field", role: "group", "aria-label": label }, h("span", {}, label), control); }

function confirmDialog(title, text, okLabel) {
  return openDialog(title, (form, close) => {
    form.append(h("p", { style: "margin:0" }, text), h("div", { class: "row end" },
      h("button", { class: "btn", type: "button", onclick: () => close(false) }, "Cancel"),
      h("button", { class: "btn primary", type: "button", onclick: () => close(true) }, okLabel)));
  });
}

const BOOK_FIELDS = [
  ["title", "Title"], ["author", "Author"], ["year", "Year"], ["publisher", "Publisher"],
  ["translator", "Translator"], ["original_title", "Original title"], ["isbn", "ISBN"], ["pages", "Pages"],
];
const PERSON_FIELDS = [["name", "Name"], ["description", "Who they are"], ["born", "Born"], ["died", "Died"]];
const TOPIC_FIELDS = [["name", "Topic"], ["description", "What it covers"]];
const SOURCE_FIELDS = { book: BOOK_FIELDS, person: PERSON_FIELDS, topic: TOPIC_FIELDS };

// Add or edit a book, person or topic. Resolves to the saved source summary, or null.
function sourceDialog(kind, existing) {
  const isBook = kind === "book";
  const meta = { ...(existing ? existing.meta : {}) };
  return openDialog(existing ? `Edit ${kind}` : `New ${kind}`, (form, close) => {
    const inputs = {};
    const fields = h("div", { class: "fields", style: "margin-top:0" });
    for (const [key, label] of SOURCE_FIELDS[kind]) {
      inputs[key] = h("input", { value: meta[key] ?? "", name: key, autocomplete: "off" });
      fields.append(field(label, inputs[key]));
    }
    const selects = {};
    if (isBook) {
      const opts = (sel) => [["", "Not sure"], ["tr", "Turkish"], ["en", "English"], ["other", "Other"]]
        .map(([v, t]) => h("option", { value: v, selected: (sel || "") === v }, t));
      selects.language = h("select", {}, opts(meta.language));
      selects.original_language = h("select", {}, opts(meta.original_language));
      fields.append(field("Language of this edition", selects.language),
                    field("Originally written in", selects.original_language));
    }
    const results = h("div", { class: "results" });
    const hint = h("div", { class: "hint" }, isBook
      ? "Type a title (and author), then look it up to fill in the rest."
      : kind === "person" ? "Type a name, then look it up to fill in the rest."
      : "A topic holds cards that are not from one book or person, such as facts about a subject.");
    const fill = (r) => {
      for (const [key] of SOURCE_FIELDS[kind]) if (r[key] != null && r[key] !== "") inputs[key].value = r[key];
      if (isBook) {
        if (["tr", "en"].includes(r.language)) selects.language.value = r.language;
        else if (r.language) selects.language.value = "other";
        meta.cover = r.cover || meta.cover;
      } else meta.image = r.image || meta.image;
      results.replaceChildren();
      hint.textContent = "Filled in. Change anything that is not right.";
    };
    const lookup = async () => {
      if (kind === "topic") return;
      const q = isBook ? `${inputs.title.value} ${inputs.author.value}`.trim() : inputs.name.value.trim();
      if (!q) return;
      hint.replaceChildren(h("span", { class: "spin" }), "Looking it up…");
      results.replaceChildren();
      try {
        const data = await api(`/api/lookup/${isBook ? "books" : "people"}?q=${enc(q)}`);
        if (!data.online) hint.textContent = "Could not reach the lookup services. You can fill the details in by hand.";
        else if (!data.results.length) hint.textContent = "Nothing found. You can fill the details in by hand.";
        else hint.textContent = "Pick the right one:";
        for (const r of data.results) {
          const pic = r.cover || r.image;
          results.append(h("button", { class: "result", type: "button", onclick: () => fill(r) },
            pic ? h("img", { src: pic, alt: "", loading: "lazy" }) : h("span", { class: "ph" }),
            h("div", {}, h("div", { class: "t" }, r.title || r.name),
              h("div", { class: "s" }, isBook
                ? [r.author, r.year, r.publisher].filter(Boolean).join(" · ")
                : [r.description, r.born && `${r.born}–${r.died ?? ""}`].filter(Boolean).join(" · ")))));
        }
      } catch (e) { hint.textContent = e.message; }
    };
    const first = inputs[isBook ? "title" : "name"];
    first.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); lookup(); } });
    const error = h("div", { class: "hint", style: "color:var(--red)" });
    const save = async () => {
      const out = { ...meta };
      for (const [key, input] of Object.entries(inputs)) out[key] = input.value.trim();
      for (const [key, sel] of Object.entries(selects)) out[key] = sel.value;
      try {
        const saved = existing
          ? await api(`/api/sources/${kind}/${enc(existing.slug)}`, { method: "PATCH", body: { meta: out } })
          : await api("/api/sources", { body: { kind, meta: out } });
        await loadOverview();
        close(saved);
      } catch (e) { error.textContent = e.message; }
    };
    form.append(fields, h("div", { class: "row" },
      kind === "topic" ? null : h("button", { class: "btn", type: "button", onclick: lookup }, "Look up details"), hint),
      results, error, h("div", { class: "row end" },
        h("button", { class: "btn", type: "button", onclick: () => close(null) }, "Cancel"),
        h("button", { class: "btn primary", type: "button", onclick: save }, existing ? "Save" : `Add ${kind}`)));
    setTimeout(() => first.focus(), 30);
  });
}

function tagEditor(initial, getSuggestions) {
  let tags = [...initial];
  const input = h("input", { placeholder: "add a tag", autocomplete: "off", autocapitalize: "off", "aria-label": "Add a tag" });
  const listId = `tags-${Math.random().toString(36).slice(2)}`;
  const datalist = h("datalist", { id: listId });
  input.setAttribute("list", listId);
  const box = h("div", { class: "tag-input", onclick: () => input.focus() });
  const draw = () => {
    box.replaceChildren(...tags.map((t) => h("span", { class: "chip" }, t,
      h("button", { class: "x", type: "button", "aria-label": `Remove ${t}`,
        onclick: (e) => { e.preventDefault(); e.stopPropagation(); tags = tags.filter((x) => x !== t); draw(); } }, "×"))), input, datalist);
    datalist.replaceChildren(...(getSuggestions ? getSuggestions() : []).filter((t) => !tags.includes(t))
      .map((t) => h("option", { value: t })));
  };
  const commit = () => {
    for (const t of input.value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) if (!tags.includes(t)) tags.push(t);
    input.value = "";
    draw();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === ",") { e.preventDefault(); commit(); }
    else if (e.key === "Backspace" && !input.value && tags.length) { tags.pop(); draw(); }
  });
  input.addEventListener("change", commit);
  input.addEventListener("blur", commit);
  draw();
  return { el: box, get: () => { commit(); return [...tags]; }, set: (t) => { tags = [...t]; draw(); },
           add: (more) => { for (const t of more) if (!tags.includes(t)) tags.push(t); draw(); } };
}

const allTags = () => (state.overview ? state.overview.tags.map((t) => t.tag) : []);

function editQuoteDialog(q) {
  return openDialog("Edit card", (form, close) => {
    const text = h("textarea", { value: q.text, dataset: { rich: "" } });
    const where = h("input", { value: q[whereField(q.kind)] });
    const poemTitle = h("input", { value: q.poem_title || "" });
    const type = h("select", {}, [["quote", "Quote"], ["fact", "Fact"], ["poem", "Poem"]].map(([v, t]) => h("option", { value: v, selected: q.type === v }, t)));
    const keyword = h("input", { class: "hand", value: q.keyword });
    const note = h("input", { value: q.note, dataset: { rich: "" } });
    const original = h("input", { value: q.original });
    const lang = h("select", {}, [["tr", "Turkish"], ["en", "English"]].map(([v, t]) => h("option", { value: v, selected: q.lang === v }, t)));
    const tags = tagEditor(q.tags, allTags);
    const error = h("div", { class: "hint", style: "color:var(--red)" });
    const save = async () => {
      const fields = { text: text.value, type: type.value, poem_title: poemTitle.value, keyword: keyword.value, note: note.value, tags: tags.get(), lang: lang.value, original: original.value };
      fields[whereField(q.kind)] = where.value;
      if (q.type !== "poem" && text.value.trim() !== q.text) Object.assign(fields, { verified: "unchecked", suggestion: "", evidence: "" });
      try { close(await api(`/api/quotes/${q.id}`, { method: "PATCH", body: { fields } })); }
      catch (e) { error.textContent = e.message; }
    };
    if (q.type === "poem") text.classList.add("poem-input");
    form.append(q.type === "poem" ? field("Poem title", poemTitle) : null, field("Text", text),
      h("div", { class: "fields", style: "margin-top:0" },
        field("Kind of card", type), field(whereText(q.kind), where), field("My keyword", keyword), field("Language", lang)),
      field("Note", note), group("Tags", tags.el),
      state.status.llm ? h("div", { class: "row" }, (() => {
        const btn = h("button", { class: "btn", type: "button", onclick: async () => {
          btn.disabled = true; btn.textContent = "Choosing tags…";
          try { tags.set((await api("/api/tags/suggest", { body: { text: [poemTitle.value, text.value].filter(Boolean).join("\n") } })).tags); }
          catch (e) { toast(e.message); }
          btn.disabled = false; btn.textContent = "Suggest tags again";
        } }, "Suggest tags again");
        return btn;
      })(), h("span", { class: "hint" }, "Replaces the tags above with fresh suggestions; you can still change them before saving.")) : null,
      q.original || q.lang === "tr" ? field("English original", original) : null, error,
      h("div", { class: "row end" },
        h("button", { class: "btn", type: "button", onclick: () => close(null) }, "Cancel"),
        h("button", { class: "btn primary", type: "button", onclick: save }, "Save")));
  });
}

function sourceOptions(kind, selected) {
  const list = state.overview.sources.filter((s) => s.kind === kind);
  return list.map((s) => h("option", { value: s.slug, selected: s.slug === selected },
    kind === "book" && s.author ? `${s.title} — ${s.author}` : s.title));
}

function moveDialog(q) {
  return openDialog("Move card", (form, close) => {
    let kind = "book";
    const select = h("select", { class: "plain" });
    const seg = h("div", { class: "seg" });
    const draw = () => {
      seg.replaceChildren(...KINDS.map((k) => h("button", { type: "button", "aria-pressed": String(k === kind),
        onclick: () => { kind = k; draw(); } }, KIND[k].label)));
      const options = sourceOptions(kind, null).filter((o) => !(kind === q.kind && o.value === q.slug));
      select.replaceChildren(...options);
    };
    draw();
    const go = async () => {
      if (!select.value) return;
      close(await api(`/api/quotes/${q.id}/move`, { body: { kind, slug: select.value } }));
    };
    form.append(h("p", { class: "hint", style: "margin:0" }, `Now in: ${q.title}`), h("div", { class: "row" }, seg, h("div", { class: "grow" }, select)),
      h("div", { class: "row end" },
        h("button", { class: "btn", type: "button", onclick: () => close(null) }, "Cancel"),
        h("button", { class: "btn primary", type: "button", onclick: go }, "Move here")));
  });
}

// What to store when the user says a match is wrong: the card goes back to "not found"
// and is not checked again automatically. An English original that came with the match goes too.
function wrongMatch(q) {
  const fields = { verified: "not found", evidence: "", suggestion: "" };
  if (["candidate", "likely"].includes(q.verified)) fields.original = "";
  return fields;
}

// "Did you mean" for a saved card, or confirmation of a cross-language match.
function resolveDialog(q) {
  const patch = (fields) => api(`/api/quotes/${q.id}`, { method: "PATCH", body: { fields } });
  const ev = evidenceNode(q.evidence);
  if (q.verified === "suggestion") {
    return openDialog("Did you mean…?", (form, close) => {
      form.append(
        h("div", { class: "note-box" }, h("div", { class: "title" }, "Your card"), h("span", { class: "say" }, rich(q.text))),
        h("div", { class: "note-box warn" }, h("div", { class: "title" }, "The source has"), markChanges(plainText(q.text), q.suggestion),
          ev ? h("div", { class: "hint" }, ev) : null),
        h("div", { class: "row end" },
          h("button", { class: "btn quiet", type: "button", title: "The source is about something else", onclick: async () => close(await patch(wrongMatch(q))) }, "Wrong match"),
          h("span", { class: "grow" }),
          h("button", { class: "btn", type: "button", onclick: async () => close(await patch({ verified: "likely", suggestion: "" })) }, "Keep mine"),
          h("button", { class: "btn primary", type: "button", onclick: async () => close(await patch({ text: q.suggestion, verified: "yes", suggestion: "" })) }, "Use the source wording")));
    });
  }
  return openDialog("Is this the original passage?", (form, close) => {
    form.append(
      h("div", { class: "note-box" }, h("div", { class: "title" }, "Your card"), h("span", { class: "say" }, rich(q.text))),
      h("div", { class: "note-box warn" }, h("div", { class: "title" }, "English passage found"), h("span", { class: "say" }, q.original),
        ev ? h("div", { class: "hint" }, ev) : null),
      h("p", { class: "hint", style: "margin:0" }, "Confirming marks the card as likely genuine and keeps the English sentence on its back. It does not check the Turkish wording."),
      h("div", { class: "row end" },
        h("button", { class: "btn", type: "button", onclick: async () => close(await patch({ verified: "not found", original: "", evidence: "" })) }, "Not the same"),
        h("button", { class: "btn primary", type: "button", onclick: async () => close(await patch({ verified: "likely" })) }, "Yes, that's it")));
  });
}

// -------------------------------------------------------------------- cards

// Checks that run after a card is saved. They update the card when they finish.
async function backgroundChecks(q, onUpdate) {
  if (q.type !== "quote") return;     // the web check compares a quote's wording; facts and poems skip it
  try {
    let current = q;
    if (current.verified === "unchecked") {
      const r = await api(`/api/quotes/${q.id}/check`, { method: "POST" });
      current = r.quote;
      onUpdate?.(current);
      if (r.outcome === "suggestion") toast("A source words that quote differently.", { label: "Compare", run: async () => { const u = await resolveDialog(current); if (u) onUpdate?.(u); } });
    }
    if (current.verified === "not found" && current.lang === "tr" && state.status.crosscheck) {
      const r = await api(`/api/quotes/${q.id}/crosscheck`, { method: "POST" });
      if (r.outcome === "candidate") {
        onUpdate?.(r.quote);
        toast("Found a possible English original.", { label: "Look", run: async () => { const u = await resolveDialog(r.quote); if (u) onUpdate?.(u); } });
      }
    }
  } catch (e) { /* stays unchecked; picked up again next time */ }
}

function quoteCard(q, { big = false, onChange, onRemove } = {}) {
  const card = h("article", { class: `card${big ? " big" : ""}` });
  card.dataset.type = q.type;
  const update = (next) => { if (!next) return; q = next; draw(); onChange?.(q); };

  function draw() {
    const flipped = card.classList.contains("flipped");
    const star = h("button", { class: `star${q.favorite ? " on" : ""}`, type: "button", title: q.favorite ? "Remove from favorites" : "Add to favorites",
      "aria-label": "Favorite", "aria-pressed": String(q.favorite),
      onclick: async (e) => { e.stopPropagation(); update(await api(`/api/quotes/${q.id}`, { method: "PATCH", body: { fields: { favorite: !q.favorite } } })); } }, "★");
    const isFact = q.type !== "quote";       // facts and poems: no verification dot or check
    const label = q.type === "poem" ? "Poem" : "Fact";
    const where = q.kind === "book" ? (q.page ? `p. ${q.page}` : "") : q.source;
    // A topic card has no author; its topic is already in the card's heading, so only
    // show where the information came from, if that was filled in.
    const by = q.kind === "topic"
      ? (where ? h("div", { class: "by" }, "— ", where) : h("div", { class: "by" }, "\u00a0"))
      : h("div", { class: "by" }, "— ", q.author || "Unknown",
          q.kind === "book" ? [", ", h("cite", {}, q.title)] : null, where ? ` · ${where}` : "");
    const front = h("section", { class: "face front paper" },
      h("div", { class: "card-head" },
        isFact ? h("span", { class: "badge" }, label) : h("span", { class: `dot ${q.verified.replace(" ", "-")}`, title: STATUS[q.verified] }),
        h("a", { class: "where", href: sourceHref(q.kind, q.slug), onclick: (e) => e.stopPropagation() }, q.title), star),
      q.type === "poem" ? h("a", { class: "poem-title", href: `#/poem/${q.id}`, onclick: (e) => e.stopPropagation() }, q.poem_title || "Untitled") : null,
      h("blockquote", { class: q.type === "poem" ? "poem-text" : null }, big ? h("span", {}, rich(q.text)) : rich(q.text)), by,
      !isFact && ["suggestion", "candidate"].includes(q.verified)
        ? h("button", { class: "flag", type: "button", onclick: async (e) => { e.stopPropagation(); update(await resolveDialog(q)); } },
            q.verified === "suggestion" ? "Did you mean…? A source words this differently." : "Possible English original found. Have a look.")
        : null);

    const ev = evidenceNode(q.evidence);
    const act = (label, fn, cls = "") => h("button", { class: `btn quiet ${cls}`, type: "button", onclick: (e) => { e.stopPropagation(); fn(e.currentTarget); } }, label);
    const back = h("section", { class: "face back paper" },
      h("div", { class: "card-head" }, h("span", { class: "where" }, q.added ? `Added ${q.added}` : ""), h("span", {}, (q.lang || "").toUpperCase())),
      h("div", { class: `keyword${q.keyword ? "" : " none"}` }, q.keyword || "no keyword"),
      h("div", { class: "chips" }, q.tags.map((t) => h("a", { class: "chip", href: `#/quotes?tag=${enc(t)}`, onclick: (e) => e.stopPropagation() }, t))),
      q.note ? [h("div", { class: "label" }, "Note"), h("p", { class: "note" }, rich(q.note))] : null,
      q.original ? [h("div", { class: "label" }, "English original"), h("p", { class: "original" }, q.original)] : null,
      h("div", { class: "spacer" }),
      isFact ? h("div", { class: "meta" }, label, q.type === "poem" && ev ? [" · from ", ev] : null) : h("div", { class: "meta" }, STATUS[q.verified], ev ? [" · ", ev] : null,
        q.evidence || ["yes", "likely", "reader-posted", "suggestion", "candidate"].includes(q.verified)
          ? [" · ", h("button", { class: "linkish", type: "button", title: "Remove this match from the card",
              onclick: async (e) => { e.stopPropagation(); update(await api(`/api/quotes/${q.id}`, { method: "PATCH", body: { fields: wrongMatch(q) } })); toast("Match removed."); } }, "Wrong match")]
          : null),
      h("div", { class: "card-actions" },
        act("Edit", async () => update(await editQuoteDialog(q))),
        act("Share", () => shareDialog(q)),
        act("Move", async () => { const moved = await moveDialog(q); if (moved) { update(moved); toast(`Moved to ${moved.title}.`); } }),
        isFact ? null : act("Check now", async (btn) => {
          btn.disabled = true; btn.textContent = "Checking…";
          try {
            const r = await api(`/api/quotes/${q.id}/check`, { method: "POST" });
            if (r.outcome === "offline") toast("The sources could not be reached. Try again later.");
            update(r.quote);
            backgroundChecks(r.quote, update);
          } catch (e) { toast(e.message); draw(); }
        }),
        act("Delete", async () => {
          if (!(await confirmDialog("Delete this card?", "It will be removed from the file. This cannot be undone.", "Delete"))) return;
          await api(`/api/quotes/${q.id}`, { method: "DELETE" });
          card.remove(); onRemove?.(q);
        }, "danger")));
    card.replaceChildren(h("div", { class: "card-inner" }, front, back));
    card.classList.toggle("flipped", flipped);
  }

  card.addEventListener("click", (e) => {
    if (e.target.closest("a, button, input, select, textarea") || window.getSelection().toString()) return;
    card.classList.toggle("flipped");
  });
  card.update = update;
  card.flip = () => card.classList.toggle("flipped");
  draw();
  return card;
}

function cardGrid(quotes, emptyText) {
  if (!quotes.length) return h("p", { class: "empty" }, emptyText);
  return h("div", { class: "cards" }, quotes.map((q) => quoteCard(q, { onRemove: () => loadOverview() })));
}

// ------------------------------------------------------------ capture view

const MIC_ICON = () => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2"); svg.setAttribute("stroke-linecap", "round");
  svg.innerHTML = '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>';
  return svg;
};

async function viewCapture() {
  const ov = await loadOverview();
  const saved = store.get("qv-capture", {});
  let kind = KINDS.includes(saved.kind) ? saved.kind : "book";
  let cardType = saved.type === "fact" ? "fact" : "quote";
  let lang = ["tr", "en"].includes(saved.lang) ? saved.lang : "auto";
  let check = null;          // result of the web check for `checkedText`
  let checkedText = "";
  let choice = "";           // "accepted" or "kept" once a did-you-mean was answered
  let detected = "";
  let favorite = false;
  let runId = 0;

  const remember = () => store.set("qv-capture", { kind, lang, type: cardType, slug: { ...saved.slug, [kind]: select.value } });
  saved.slug = saved.slug || {};

  const select = h("select", { class: "plain", "aria-label": "Book, person or topic", onchange: () => { remember(); drawWhere(); } });
  const seg = h("div", { class: "seg" });
  const addBtn = h("button", { class: "btn", type: "button", onclick: async () => {
    const made = await sourceDialog(kind);
    if (made) { saved.slug[kind] = made.slug; drawSource(); remember(); text.focus(); }
  } });
  const where = h("input", {});
  const whereLabel = h("span", {});
  function drawWhere() { whereLabel.textContent = whereText(kind); where.placeholder = wherePlaceholder(kind); }
  function drawSource() {
    seg.replaceChildren(...KINDS.map((k) => h("button", { type: "button", "aria-pressed": String(k === kind),
      onclick: () => { kind = k; drawSource(); remember(); } }, KIND[k].label)));
    const options = sourceOptions(kind, saved.slug[kind]);
    select.replaceChildren(...(options.length ? options : [h("option", { value: "" }, KIND[kind].none)]));
    addBtn.textContent = KIND[kind].add;
    drawWhere();
  }

  // Quote (someone's words) or fact (a piece of information to remember).
  const typeSeg = h("div", { class: "seg", role: "group", "aria-label": "Kind of card" });
  const tidyBtn = h("button", { class: "btn", type: "button", title: "⌘ Enter", onclick: () => tidy() });
  const tidyHint = h("span", { class: "hint grow" });
  function drawType() {
    typeSeg.replaceChildren(...[["quote", "Quote"], ["fact", "Fact"]].map(([v, t]) => h("button", { type: "button", "aria-pressed": String(v === cardType),
      onclick: () => { cardType = v; check = null; choice = ""; drawType(); drawReview(); remember(); } }, t)));
    const fact = cardType === "fact";
    text.placeholder = fact ? "Type the fact you want to remember…" : "Type the sentence you highlighted…";
    text.setAttribute("aria-label", fact ? "Fact" : "Quote");
    tidyBtn.textContent = fact ? "Tidy" : state.status.llm ? "Tidy & check" : "Check";
    tidyHint.textContent = fact
      ? (state.status.llm ? "Tidy fixes Turkish letters and typos and suggests tags. Facts are not looked up online." : "Tidy puts Turkish letters back. Facts are not looked up online.")
      : (state.status.llm ? "Tidy fixes Turkish letters and typos, suggests tags, and checks the quote online." : "Check looks the quote up online.");
  }

  const text = h("textarea", { class: "quote", dataset: { rich: "" }, rows: 5, placeholder: "Type the sentence you highlighted…", "aria-label": "Quote" });
  text.setAttribute("spellcheck", "false");     // the app does its own tidy-up; red underlines on Turkish are noise
  const grow = () => { text.style.height = "auto"; text.style.height = `${text.scrollHeight + 2}px`; };
  text.addEventListener("input", () => { grow(); if (text.value.trim() !== checkedText) { check = null; choice = ""; drawReview(); } });
  text.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); tidy(); } });

  const langSeg = h("div", { class: "seg", role: "group", "aria-label": "Language" });
  const drawLang = () => langSeg.replaceChildren(...[["auto", "Auto"], ["tr", "TR"], ["en", "EN"]].map(([v, t]) =>
    h("button", { type: "button", "aria-pressed": String(v === lang), onclick: () => { lang = v; drawLang(); remember(); } }, t)));

  const keyword = h("input", { class: "hand", placeholder: "one word for the back" });
  const note = h("input", { placeholder: "your own thought", dataset: { rich: "" } });
  const tags = tagEditor([], allTags);

  // Tags are suggested by themselves a moment after you stop typing, as long as the tag box is empty.
  const tagHint = h("span", { class: "hint tag-hint" });
  let tagTimer = 0, tagAsked = "";
  const autoTags = async () => {
    const body = text.value.trim();
    if (!state.status.llm || body.length < 15 || tags.get().length || body === tagAsked) return;
    tagAsked = body;
    tagHint.replaceChildren(h("span", { class: "spin" }), "Suggesting tags…");
    try {
      const r = await api("/api/tags/suggest", { body: { text: body } });
      if (!tags.get().length && r.tags.length) { tags.add(r.tags); tagHint.textContent = "Suggested; change them if you like."; }
      else tagHint.textContent = "";
    } catch (e) { tagHint.textContent = ""; }
  };
  text.addEventListener("input", () => { clearTimeout(tagTimer); tagTimer = setTimeout(autoTags, 1800); });
  text.addEventListener("blur", () => { clearTimeout(tagTimer); autoTags(); });
  const star = h("button", { class: "star", type: "button", title: "Favorite", "aria-label": "Favorite", style: "font-size:1.5rem",
    onclick: () => { favorite = !favorite; star.classList.toggle("on", favorite); star.setAttribute("aria-pressed", String(favorite)); } }, "★");

  // --- voice
  const micHint = h("span", { class: "hint" });
  const mic = h("button", { class: "mic", type: "button", title: "Dictate", "aria-label": "Dictate" }, MIC_ICON());
  setupMic(mic, micHint, () => lang, (result) => {
    text.value = (text.value.trim() ? `${text.value.trim()} ` : "") + result.text;
    if (["tr", "en"].includes(result.lang)) detected = result.lang;
    grow(); check = null; drawReview(); tidy();
  });

  // --- tidy + web check
  const review = h("div", { class: "review" });
  let tidied = null;        // {original, corrected} when the model changed something
  let busy = "";
  function drawReview() {
    const boxes = [];
    if (busy) boxes.push(h("div", { class: "note-box" }, h("span", { class: "spin" }), busy));
    if (tidied) {
      boxes.push(h("div", { class: "note-box" }, h("div", { class: "row" },
        h("span", { class: "grow" }, h("span", { class: "title" }, "Tidied. "), "You typed: ", h("del", {}, tidied.original)),
        h("button", { class: "btn quiet", type: "button", onclick: () => { text.value = tidied.original; tidied = null; grow(); check = null; drawReview(); runCheck(); } }, "Undo"))));
    }
    if (check && check.status !== "pending") {
      const ev = evidenceNode([check.evidence, check.note].filter(Boolean).join(" | "));
      const wrong = h("button", { class: "linkish", type: "button", title: "Remove this match",
        onclick: () => { check = { status: "not found", removed: true }; choice = ""; drawReview(); } }, "Wrong match");
      if (check.removed) boxes.push(h("div", { class: "note-box" }, h("span", { class: "title" }, "Match removed. "), "The card will be saved without it."));
      else if (check.status === "yes") boxes.push(h("div", { class: "note-box good" }, h("span", { class: "title" }, "✓ Verified. "), ev, " · ", wrong));
      else if (check.status === "reader-posted") boxes.push(h("div", { class: "note-box" }, h("span", { class: "title" }, "Found on reader sites. "), ev, " · ", wrong));
      else if (check.status === "not found") boxes.push(h("div", { class: "note-box" }, h("span", { class: "title" }, "Not found in the sources. "),
        "That is common, especially for Turkish books. The card can still be saved."));
      else if (check.status === "offline") boxes.push(h("div", { class: "note-box" }, h("span", { class: "title" }, "Sources not reachable. "), "The card will be checked later."));
      else if (check.status === "suggestion" && !choice) boxes.push(h("div", { class: "note-box warn" },
        h("div", { class: "title" }, "Did you mean…?"), markChanges(checkedText, check.suggestion), ev ? h("div", { class: "hint", style: "margin-bottom:8px" }, ev) : null,
        h("div", { class: "row" },
          h("button", { class: "btn primary", type: "button", onclick: () => { text.value = check.suggestion; checkedText = check.suggestion; choice = "accepted"; grow(); drawReview(); } }, "Use this"),
          h("button", { class: "btn", type: "button", onclick: () => { choice = "kept"; drawReview(); } }, "Keep mine"),
          h("span", { class: "grow" }), wrong)));
      else if (check.status === "suggestion") boxes.push(h("div", { class: "note-box good" },
        h("span", { class: "title" }, choice === "accepted" ? "✓ Using the source wording. " : "Keeping your wording. "), ev));
    }
    review.replaceChildren(...boxes);
  }

  async function runCheck() {
    const mine = ++runId;
    const body = text.value.trim();
    if (!body || cardType === "fact") return;
    const src = ov.sources.find((s) => s.kind === kind && s.slug === select.value);
    busy = "Checking the sources…"; drawReview();
    try {
      const r = await api("/api/verify", { body: { text: body, lang: detected || lang, author: src ? src.author : "", title: src && kind === "book" ? src.title : "" } });
      if (mine !== runId || text.value.trim() !== body) return;
      check = r; checkedText = body; choice = "";
    } catch (e) { if (mine === runId) check = { status: "offline" }; checkedText = body; }
    if (mine === runId) { busy = ""; drawReview(); }
  }

  async function tidy() {
    const body = text.value.trim();
    if (!body) { text.focus(); return; }
    const mine = ++runId;
    tidied = null; check = null;
    busy = state.status.llm ? "Tidying the text and choosing tags…" : "Working out the language…"; drawReview();
    try {
      const p = await api("/api/process", { body: { text: body, lang } });
      if (mine !== runId) return;
      detected = p.lang;
      if (p.changed) { tidied = { original: body, corrected: p.corrected }; text.value = p.corrected; grow(); }
      if (p.tags.length && !tags.get().length) tags.add(p.tags);   // keep tags already suggested or typed
    } catch (e) { /* the web check still runs on what was typed */ }
    if (mine === runId) { busy = ""; drawReview(); await runCheck(); }
  }

  async function save() {
    const body = text.value.trim();
    if (!select.value) { toast(KIND[kind].first); addBtn.focus(); return; }
    if (!body) { text.focus(); return; }
    const fields = { text: body, type: cardType, keyword: keyword.value, note: note.value, tags: tags.get(), favorite, lang: detected || (lang === "auto" ? "" : lang) };
    fields[whereField(kind)] = where.value;
    const fresh = cardType === "quote" && check && checkedText === body;
    const evidence = fresh ? [check.evidence, check.note].filter(Boolean).join(" | ") : "";
    if (fresh && check.status === "suggestion") {
      if (choice === "accepted") Object.assign(fields, { verified: "yes", evidence });
      else if (choice === "kept") Object.assign(fields, { verified: "likely", evidence });
      else Object.assign(fields, { verified: "suggestion", suggestion: check.suggestion, evidence });
    } else if (fresh && ["yes", "reader-posted", "not found"].includes(check.status)) {
      Object.assign(fields, { verified: check.status, evidence });
    }
    try {
      const q = await api("/api/quotes", { body: { kind, slug: select.value, fields } });
      runId++;
      text.value = ""; keyword.value = ""; note.value = ""; where.value = ""; tags.set([]);
      favorite = false; star.classList.remove("on");
      check = null; tidied = null; checkedText = ""; choice = ""; detected = ""; busy = "";
      grow(); drawReview();
      tagHint.textContent = ""; tagAsked = "";
      const card = quoteCard(q);
      recent.prepend(card);
      if (!q.tags.length && state.status.llm) setTimeout(async () => {    // tags are added in the background
        try { const u = await api(`/api/quotes/${q.id}`); if (u.tags.length) card.update(u); } catch (e) { /* gone */ }
      }, 8000);
      recentTitle.hidden = false;
      toast(`Saved to ${q.title}.`);
      loadOverview();
      backgroundChecks(q, (u) => card.update(u));
      text.focus();
    } catch (e) { toast(e.message); }
  }

  const recentTitle = h("h2", { hidden: true }, "Just added");
  const recent = h("div", { class: "cards" });

  drawSource(); drawLang(); drawType();
  if (state.status.llm) api("/api/warmup", { method: "POST" }).catch(() => {});   // load the model while you type
  mount(h("div", { class: "capture" },
    h("div", { class: "paper" },
      h("div", { class: "top" }, seg, select, addBtn),
      text,
      h("div", { class: "row", style: "margin-top:12px" }, typeSeg, mic, langSeg, micHint, h("span", { class: "grow" }), star),
      review,
      h("div", { class: "fields" }, h("label", { class: "field" }, whereLabel, where), field("My keyword", keyword)),
      h("div", { class: "fields" }, field("Note", note)),
      h("div", { class: "fields" }, group("Tags", tags.el)), tagHint,
      h("div", { class: "row end", style: "margin-top:18px" },
        tidyHint, tidyBtn,
        h("button", { class: "btn primary", type: "button", onclick: save }, "Save card"))),
    recentTitle, recent));
  grow();
  if (!ov.sources.length) toast("Start by adding a book, a person or a topic.");
  else text.focus();
}

function setupMic(button, hint, getLang, onText) {
  if (!state.status.voice) { button.hidden = true; return; }
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    button.disabled = true;
    hint.textContent = "The microphone needs a secure (https) address on this device.";
    return;
  }
  let recorder = null, chunks = [], startedAt = 0, timer = 0, pressing = false;
  const stop = () => { if (recorder && recorder.state === "recording") recorder.stop(); };
  const start = async () => {
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch (e) { hint.textContent = "Microphone access was not allowed."; return; }
    const type = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm"].find((t) => MediaRecorder.isTypeSupported(t)) || "";
    recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    chunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = async () => {
      clearInterval(timer);
      stream.getTracks().forEach((t) => t.stop());
      button.classList.remove("rec");
      const blob = new Blob(chunks, { type: recorder.mimeType });
      recorder = null;
      if (Date.now() - startedAt < 600 || blob.size < 1000) { hint.textContent = "Too short. Hold the button while you speak, or click to start and stop."; return; }
      button.classList.add("busy"); button.disabled = true;
      hint.replaceChildren(h("span", { class: "spin" }), "Writing down what you said…");
      const form = new FormData();
      form.append("audio", blob, `speech.${blob.type.includes("mp4") ? "mp4" : "webm"}`);
      form.append("lang", getLang());
      try {
        const r = await api("/api/transcribe", { form });
        hint.textContent = "";
        if (r.text) onText(r); else hint.textContent = "Nothing was heard.";
      } catch (e) { hint.textContent = e.message; }
      button.classList.remove("busy"); button.disabled = false;
    };
    recorder.start();
    startedAt = Date.now();
    button.classList.add("rec");
    timer = setInterval(() => { hint.textContent = `Listening… ${Math.round((Date.now() - startedAt) / 1000)}s`; }, 250);
    if (!pressing && Date.now() - pressStart > 500) stop();   // released while the permission prompt was open
  };
  let pressStart = 0;
  // Hold to talk, or click once to start and once more to stop.
  button.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    if (recorder) { stop(); return; }
    pressing = true; pressStart = Date.now(); start();
  });
  const release = () => {
    if (!pressing) return;
    pressing = false;
    if (recorder && Date.now() - pressStart > 500) stop();
  };
  button.addEventListener("pointerup", release);
  button.addEventListener("pointercancel", release);
  button.addEventListener("keydown", (e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); if (recorder) stop(); else { pressing = false; pressStart = Date.now(); start(); } } });
}

// ------------------------------------------------------------ library views

function tile(s) {
  const pic = s.meta.cover || s.meta.image;
  const sub = s.kind === "book" ? [s.author, s.meta.year].filter(Boolean).join(" · ") : (s.meta.description || "");
  // (people and topics show their one-line description)
  return h("a", { class: `tile ${s.kind}`, href: sourceHref(s.kind, s.slug) },
    pic ? h("img", { src: pic, alt: "", loading: "lazy" }) : h("span", { class: "ph" }, s.title.slice(0, 1).toUpperCase()),
    h("div", {}, h("div", { class: "t" }, s.title), h("div", { class: "s" }, sub), h("div", { class: "n" }, plural(s.count, "card"))));
}

// Where the library is backed up, and when it last was.
function backupBox() {
  const line = h("span", { class: "hint" });
  const btn = h("button", { class: "btn", type: "button", onclick: async () => {
    btn.disabled = true; line.textContent = "Backing up…";
    try { draw(await api("/api/backup", { method: "POST" })); } catch (e) { line.textContent = e.message; }
    btn.disabled = false;
  } }, "Back up now");
  const draw = (b) => {
    if (!b.enabled) { line.textContent = "Not backed up: the library folder is not connected to a GitHub repository."; btn.hidden = true; return; }
    if (b.error) line.textContent = `Last backup failed: ${b.error}. Your cards are safe on this Mac and will be sent with the next backup.`;
    else if (b.pending) line.textContent = "Changes will be backed up in a few seconds.";
    else line.textContent = b.last_ok_text ? `Backed up to your private GitHub repository at ${b.last_ok_text}. New cards and poems are backed up automatically.` : "New cards and poems are backed up to your private GitHub repository automatically.";
  };
  api("/api/backup").then(draw).catch(() => {});
  return [h("h2", {}, "Backup"), h("div", { class: "row" }, line, btn)];
}

async function viewLibrary() {
  const ov = await loadOverview();
  const books = ov.sources.filter((s) => s.kind === "book");
  const people = ov.sources.filter((s) => s.kind === "person");
  const topics = ov.sources.filter((s) => s.kind === "topic");
  const add = (kind) => h("button", { class: "btn", type: "button", onclick: async () => { const made = await sourceDialog(kind); if (made) location.hash = sourceHref(kind, made.slug); } },
    KIND[kind].add);
  mount(
    h("div", { class: "row" }, h("div", { class: "grow" }, h("h1", {}, "Library"),
      h("p", { class: "lede" }, `${plural(ov.total, "card")} (${plural(ov.facts, "fact")}) in ${plural(books.length, "book")}, ${plural(people.length, "person").replace("persons", "people")} and ${plural(topics.length, "topic")}. Each has its own file.`)),
      add("book"), add("person"), add("topic")),
    h("h2", {}, "Books"), books.length ? h("div", { class: "shelf" }, books.map(tile)) : h("p", { class: "empty" }, "No books yet."),
    h("h2", {}, "People"), people.length ? h("div", { class: "shelf" }, people.map(tile)) : h("p", { class: "empty" }, "No people yet. Use these for quotes that are not from a book."),
    h("h2", {}, "Topics"), topics.length ? h("div", { class: "shelf" }, topics.map(tile)) : h("p", { class: "empty" }, "No topics yet. Use these for facts that are not from one book or person."),
    backupBox(),
    (state.status.phone || []).length ? [h("h2", {}, "On your phone"),
      h("p", { class: "hint" }, "While Quote Vault is open on the Mac, open this address on a phone that is on the same Wi-Fi: ",
        h("strong", {}, state.status.phone[0]),
        state.status.phone[0].startsWith("https") ? "" : ". Typing works; the phone's microphone needs the one-time setup in scripts/setup-phone-https.sh.")] : null);
}

async function viewSource(parts) {
  const [kind, slug] = [parts[0], decodeURIComponent(parts[1] || "")];
  await loadOverview();
  let src;
  try { src = await api(`/api/sources/${kind}/${enc(slug)}`); }
  catch (e) { mount(h("p", { class: "empty" }, e.message)); return; }
  const m = src.meta;
  const facts = kind === "book"
    ? [m.author, m.year, m.publisher, m.translator && `translated by ${m.translator}`, m.original_title && `original title: ${m.original_title}`, m.pages && `${m.pages} pages`, m.isbn && `ISBN ${m.isbn}`]
    : kind === "person" ? [m.description, (m.born || m.died) && `${m.born ?? "?"}–${m.died ?? ""}`] : [m.description];
  const pic = m.cover || m.image;
  const others = kind === "person" ? state.overview.sources.filter((s) => s.kind === "book" && s.author.toLowerCase() === src.title.toLowerCase()) : [];
  mount(
    h("div", { class: "source-head" },
      pic ? h("img", { src: pic, alt: "" }) : null,
      h("div", { class: "grow" }, h("h1", {}, src.title), h("p", { class: "facts" }, facts.filter(Boolean).join(" · ")),
        h("div", { class: "row" },
          h("a", { class: "btn", href: `#/shuffle?from=${enc(`${kind}:${src.slug}`)}` }, "Shuffle these"),
          h("button", { class: "btn", type: "button", onclick: async () => { const saved = await sourceDialog(kind, src); if (saved) { if (saved.slug !== src.slug) location.hash = sourceHref(kind, saved.slug); else viewSource(parts); } } }, "Edit details"),
          h("button", { class: "btn danger", type: "button", onclick: async () => {
            const ok = await confirmDialog(`Delete ${src.title}?`, src.count ? `This deletes the file and its ${plural(src.count, "card")}. This cannot be undone.` : "This deletes the empty file.", "Delete");
            if (ok) { await api(`/api/sources/${kind}/${enc(src.slug)}`, { method: "DELETE" }); location.hash = "#/library"; }
          } }, "Delete"),
          h("span", { class: "hint" }, `File: ${KIND[kind].folder}/${src.slug}.md`)))),
    kind === "book" || kind === "person" ? summaryBox(kind, src, () => viewSource(parts)) : null,
    cardGrid(src.quotes, "No cards here yet."),
    others.length ? [h("h2", {}, `Books by ${src.title}`), h("div", { class: "shelf" }, others.map(tile))] : null);
}

// "What this book meant to you": written by the local model from your cards, kept in the book's file.
function summaryBox(kind, src, refresh) {
  const m = src.meta;
  const box = h("section", { class: "summary paper" });
  const what = kind === "book" ? "this book" : src.title;
  const busy = (text) => box.replaceChildren(h("h2", {}, `What ${what} meant to you`), h("p", { class: "hint" }, h("span", { class: "spin" }), text));
  const write = async (lang) => {
    busy("The local model is reading your cards and writing… this takes up to a minute.");
    try { await api(`/api/sources/${kind}/${enc(src.slug)}/summary`, { body: { lang: lang || "" } }); refresh(); }
    catch (e) { toast(e.message); refresh(); }
  };
  const langPick = (label) => {
    const sel = h("select", { class: "plain", "aria-label": "Language of the summary" },
      [["", "Language: as the cards"], ["en", "In English"], ["tr", "Türkçe"]].map(([v, t]) => h("option", { value: v, selected: v === "" }, t)));
    return [sel, h("button", { class: "btn", type: "button", onclick: () => write(sel.value) }, label)];
  };

  if (!m.summary) {
    const enough = src.count >= 3;
    box.append(h("h2", {}, `What ${what} meant to you`),
      h("p", { class: "hint" }, enough
        ? `The local model can write a short reflection from your ${src.count} cards and notes: what drew you, the themes that return. It uses only what you highlighted, not the book's plot.`
        : `Once there are at least 3 cards here, the local model can write a short reflection on what ${what} meant to you.`),
      enough && state.status.llm ? h("div", { class: "row" }, ...langPick("Write it")) : null,
      enough && !state.status.llm ? h("p", { class: "hint" }, "The local model is not running right now.") : null);
    return box;
  }

  const byId = Object.fromEntries(src.quotes.map((q) => [q.id, q]));
  const passages = (m.summary_passages || []).map((id) => byId[id]).filter(Boolean);
  const newer = src.count - (m.summary_cards || 0);
  const edit = async () => {
    const text = await openDialog("Edit the summary", (form, close) => {
      const area = h("textarea", { value: m.summary, rows: 12, dataset: { rich: "" } });
      form.append(field("Summary", area), h("p", { class: "hint", style: "margin:0" }, "Leave an empty line between paragraphs."),
        h("div", { class: "row end" }, h("button", { class: "btn", type: "button", onclick: () => close(null) }, "Cancel"),
          h("button", { class: "btn primary", type: "button", onclick: () => close(area.value) }, "Save")));
    });
    if (text == null) return;
    await api(`/api/sources/${kind}/${enc(src.slug)}`, { method: "PATCH", body: { meta: { summary: text } } });
    refresh();
  };
  const remove = async () => {
    if (!(await confirmDialog("Remove the summary?", "Your cards stay. You can have a new summary written at any time.", "Remove"))) return;
    await api(`/api/sources/${kind}/${enc(src.slug)}/summary`, { method: "DELETE" });
    refresh();
  };
  box.append(
    h("h2", {}, `What ${what} meant to you`),
    h("div", { class: "summary-text" }, m.summary.split(/\n\s*\n/).map((para) => h("p", {}, rich(para)))),
    (m.summary_themes || []).length ? h("div", { class: "chips" }, m.summary_themes.map((t) => h("span", { class: "chip" }, t))) : null,
    passages.length ? h("div", { class: "summary-passages" }, h("div", { class: "label" }, "Passages that capture it"),
      passages.map((q) => h("blockquote", {}, q.type === "poem" ? q.poem_title : q.text.length > 220 ? `${q.text.slice(0, 220)}…` : q.text))) : null,
    h("div", { class: "row summary-foot" },
      h("span", { class: "hint grow" }, `Written by the local model from ${plural(m.summary_cards || 0, "card")}${m.summary_date ? ` on ${new Date(`${m.summary_date}T12:00`).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}` : ""}`,
        newer > 0 ? h("strong", {}, ` · ${plural(newer, "card")} added since`) : "", "."),
      h("button", { class: "btn quiet", type: "button", onclick: edit }, "Edit"),
      h("button", { class: "btn quiet danger", type: "button", onclick: remove }, "Remove"),
      state.status.llm ? langPick(newer > 0 ? "Rewrite with new cards" : "Rewrite") : null));
  return box;
}

async function viewQuotes(_parts, params) {
  await loadOverview();
  const query = new URLSearchParams();
  const bits = [];
  for (const key of ["tag", "name", "q", "favorite", "verified", "type"]) if (params.get(key)) query.set(key, params.get(key));
  const only = params.get("type");
  if (params.get("tag")) bits.push(`tagged “${params.get("tag")}”`);
  if (params.get("name")) bits.push(`by ${params.get("name")}`);
  if (params.get("q")) bits.push(`matching “${params.get("q")}”`);
  if (params.get("favorite")) bits.push("favorites");
  const quotes = await api(`/api/quotes?${query}`);
  mount(
    h("div", { class: "row" }, h("div", { class: "grow" }, h("h1", {}, `${{ fact: "Facts", quote: "Quotes", poem: "Poems" }[only] || "Cards"} ${bits.join(", ")}`), h("p", { class: "lede" }, plural(quotes.length, "card"))),
      only && !params.get("tag") && !params.get("name") ? h("a", { class: "btn", href: `#/shuffle?type=${only}` }, "Shuffle these") : null,
      params.get("tag") ? h("a", { class: "btn", href: `#/shuffle?from=${enc(`tag:${params.get("tag")}`)}` }, "Shuffle these") : null,
      params.get("name") ? h("a", { class: "btn", href: `#/shuffle?from=${enc(`name:${params.get("name")}`)}` }, "Shuffle these") : null),
    cardGrid(quotes, "Nothing matches."));
}

async function viewTags() {
  const ov = await loadOverview();
  const fav = await api("/api/quotes?favorite=true");
  mount(
    h("h1", {}, "Tags"), h("p", { class: "lede" }, "What your cards are about. Tags are suggested automatically and are always in English."),
    ov.tags.length ? h("div", { class: "cloud" }, ov.tags.map((t) => h("a", { class: "chip", href: `#/quotes?tag=${enc(t.tag)}` }, t.tag, h("small", {}, t.count))))
      : h("p", { class: "empty" }, "No tags yet."),
    h("h2", {}, "Authors and people"),
    ov.names.length ? h("div", { class: "cloud" }, ov.names.map((n) => h("a", { class: "chip", href: `#/quotes?name=${enc(n.name)}` }, n.name, h("small", {}, n.count))))
      : h("p", { class: "empty" }, "Nobody yet."),
    h("h2", {}, "Collections"),
    h("div", { class: "cloud" },
      h("a", { class: "chip", href: "#/quotes?favorite=true" }, "★ Favorites", h("small", {}, fav.length)),
      h("a", { class: "chip", href: "#/quotes?type=fact" }, "Facts", h("small", {}, ov.facts)),
      h("a", { class: "chip", href: "#/quotes?type=quote" }, "Quotes", h("small", {}, ov.total - ov.facts - ov.poems)),
      h("a", { class: "chip", href: "#/poems" }, "Poems", h("small", {}, ov.poems))));
}

// -------------------------------------------------------------- poem views

const firstLine = (text) => (text || "").split("\n").find((l) => l.trim()) || "";

async function viewPoems(_parts, params) {
  const ov = await loadOverview();
  const all = await api("/api/quotes?type=poem");
  const sortBy = params.get("by") === "poet" ? "poet" : "title";
  const key = (q) => (sortBy === "poet" ? `${q.author} ${q.poem_title}` : q.poem_title || "").toLocaleLowerCase("tr");
  all.sort((a, b) => key(a).localeCompare(key(b), "tr"));
  const tile = (q) => h("a", { class: "poem-tile", href: `#/poem/${q.id}` },
    h("div", { class: "t" }, q.poem_title || "Untitled", q.favorite ? h("span", { class: "fav" }, " ★") : null),
    h("div", { class: "s" }, q.author),
    h("div", { class: "l" }, plainText(firstLine(q.text))));
  const sortSeg = h("div", { class: "seg", role: "group", "aria-label": "Sort" },
    [["title", "By title"], ["poet", "By poet"]].map(([v, t]) => h("button", { type: "button", "aria-pressed": String(v === sortBy),
      onclick: () => { location.hash = v === "poet" ? "#/poems?by=poet" : "#/poems"; } }, t)));
  mount(
    h("div", { class: "row" },
      h("div", { class: "grow" }, h("h1", {}, "Poems"),
        h("p", { class: "lede" }, all.length ? `${plural(all.length, "poem")}. Each is kept in its poet's file.` : "Find a poem on the web by its title, its poet or a line you remember, or type it in yourself.")),
      all.length > 1 ? sortSeg : null,
      all.length ? h("a", { class: "btn", href: "#/shuffle?type=poem" }, "Shuffle poems") : null,
      h("a", { class: "btn primary", href: "#/add-poem" }, "＋ Add a poem")),
    all.length ? h("div", { class: "poem-grid" }, all.map(tile)) : h("p", { class: "empty" }, "No poems yet."));
}

async function viewPoem(parts) {
  await loadOverview();
  let q;
  try { q = await api(`/api/quotes/${encodeURIComponent(parts[0] || "")}`); }
  catch (e) { mount(h("p", { class: "empty" }, e.message)); return; }
  const draw = () => {
    const ev = evidenceNode(q.evidence);
    mount(
      h("div", { class: "row" }, h("a", { class: "btn quiet", href: "#/poems" }, "‹ All poems")),
      h("article", { class: "reader paper" },
        h("header", {},
          h("h1", {}, q.poem_title || "Untitled"),
          h("a", { class: "poet", href: sourceHref(q.kind, q.slug) }, q.author || q.title),
          h("button", { class: `star${q.favorite ? " on" : ""}`, type: "button", "aria-label": "Favorite", "aria-pressed": String(q.favorite),
            onclick: async () => { q = await api(`/api/quotes/${q.id}`, { method: "PATCH", body: { fields: { favorite: !q.favorite } } }); draw(); } }, "★")),
        h("div", { class: "poem-body" }, rich(q.text)),
        h("footer", {},
          q.tags.length ? h("div", { class: "chips" }, q.tags.map((t) => h("a", { class: "chip", href: `#/quotes?tag=${enc(t)}` }, t))) : null,
          q.keyword ? h("div", { class: "keyword" }, q.keyword) : null,
          q.note ? h("p", { class: "note" }, rich(q.note)) : null,
          h("div", { class: "meta" }, ev ? ["From ", ev] : (q.source ? `From ${q.source}` : "Typed in by hand"), q.added ? ` · added ${q.added}` : ""),
          h("p", { class: "hint", style: "margin:0" }, "Your copy is backed up to your private GitHub repository with the rest of your library."),
          h("div", { class: "card-actions" },
            h("button", { class: "btn quiet", type: "button", onclick: async () => { const u = await editQuoteDialog(q); if (u) { q = u; draw(); } } }, "Edit"),
            h("button", { class: "btn quiet", type: "button", onclick: () => shareDialog(q) }, "Share"),
            h("button", { class: "btn quiet danger", type: "button", onclick: async () => {
              if (!(await confirmDialog("Delete this poem?", "It will be removed from its poet's file. This cannot be undone.", "Delete"))) return;
              await api(`/api/quotes/${q.id}`, { method: "DELETE" }); location.hash = "#/poems";
            } }, "Delete")))));
  };
  draw();
}

async function viewAddPoem() {
  const ov = await loadOverview();
  const people = ov.sources.filter((s) => s.kind === "person").map((s) => s.title);

  // --- search the web
  const sTitle = h("input", { placeholder: "e.g. The Road Not Taken", autocomplete: "off" });
  const sPoet = h("input", { placeholder: "e.g. Robert Frost", autocomplete: "off" });
  const sWords = h("input", { placeholder: "a few words in a row from the poem", autocomplete: "off" });
  const status = h("div", { class: "hint" });
  const results = h("div", { class: "poem-results" });
  const others = h("div", { class: "poem-links" });

  // Other poetry sites: shown as links only. You read the poem there and paste it below.
  const findLinks = async (q) => {
    if (!q.get("title") && !q.get("words")) { others.replaceChildren(); return; }
    others.replaceChildren(h("div", { class: "hint" }, h("span", { class: "spin" }), "Looking on other poetry sites…"));
    let r;
    try { r = await api(`/api/poems/links?${q}`); } catch (e) { others.replaceChildren(); return; }
    if (!r.results.length) {
      others.replaceChildren(h("div", { class: "hint" }, r.online ? "Not found on other poetry sites either." : "The web search could not be reached; try again in a minute."));
      return;
    }
    others.replaceChildren(
      h("h3", {}, "Read it on other sites"),
      h("p", { class: "hint", style: "margin:0 0 8px" }, "These sites do not allow copying by apps. Open the poem, copy it there, and paste it into the box below; the link is kept with the poem."),
      ...r.results.map((l) => h("div", { class: "poem-link" },
        h("div", { class: "grow" }, h("div", { class: "t" }, l.title), h("div", { class: "s" }, l.site, l.excerpt ? ` · ${l.excerpt}` : "")),
        h("a", { class: "btn", href: l.url, target: "_blank", rel: "noopener", onclick: () => pickLink(l) }, "Open ↗"))));
  };

  const search = async () => {
    const q = new URLSearchParams({ title: sTitle.value.trim(), author: sPoet.value.trim(), words: sWords.value.trim() });
    if (![...q.values()].some(Boolean)) { sTitle.focus(); return; }
    findLinks(q);
    status.replaceChildren(h("span", { class: "spin" }), "Searching PoetryDB and Wikisource…");
    results.replaceChildren();
    try {
      const r = await api(`/api/poems/search?${q}`);
      const down = r.unreachable.length ? ` (${r.unreachable.join(", ")} could not be reached.)` : "";
      if (!r.results.length) {
        status.textContent = `Not found.${down} Newer poems are usually under copyright and are not published freely, so type it in below.`;
        if (!pTitle.value) pTitle.value = sTitle.value.trim();
        if (!pPoet.value) pPoet.value = sPoet.value.trim();
        return;
      }
      status.textContent = `Found ${plural(r.results.length, "poem")}. Pick the right one; you can still change it before saving.${down}`;
      for (const p of r.results) {
        const lines = p.text.split("\n");
        results.append(h("div", { class: "poem-result" },
          h("div", { class: "row" },
            h("div", { class: "grow" }, h("div", { class: "t" }, p.title), h("div", { class: "s" }, [p.author, `${lines.length} lines`, p.source].filter(Boolean).join(" · "))),
            h("button", { class: "btn", type: "button", onclick: () => use(p) }, "Use this")),
          h("div", { class: "preview" }, lines.slice(0, 4).join("\n") + (lines.length > 4 ? "\n…" : ""))));
      }
    } catch (e) { status.textContent = e.message; }
  };
  for (const el of [sTitle, sPoet, sWords]) el.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); search(); } });

  // --- the poem itself (filled from a result, or typed)
  let fromWeb = null;           // {source, url} when the text came from a search result
  let fromLink = null;          // {site, url} when the poem was opened on another site to be pasted
  const pTitle = h("input", { autocomplete: "off" });
  const datalistId = "poets-list";
  const pPoet = h("input", { autocomplete: "off", list: datalistId });
  const poets = h("datalist", { id: datalistId }, people.map((n) => h("option", { value: n })));
  const pText = h("textarea", { class: "poem-input", dataset: { rich: "" }, rows: 14, placeholder: "Paste or type the poem. Leave an empty line between stanzas." });
  pText.setAttribute("spellcheck", "false");
  pText.addEventListener("input", () => { if (fromWeb && pText.value.trim() !== fromWeb.text) { fromWeb = null; drawOrigin(); } });
  const origin = h("div", { class: "hint" });
  const drawOrigin = () => {
    if (fromWeb) origin.replaceChildren(`Text from ${fromWeb.source}.`);
    else if (fromLink) origin.replaceChildren(`Pasted from ${fromLink.site}; the link is kept with the poem. `,
      h("button", { class: "linkish", type: "button", onclick: () => { fromLink = null; drawOrigin(); } }, "Not from there"));
    else origin.replaceChildren("Typed in by hand.");
  };
  function pickLink(l) {
    fromLink = { site: l.site, url: l.url };
    if (fromWeb) fromWeb = null;
    if (!pTitle.value) pTitle.value = sTitle.value.trim();
    if (!pPoet.value) pPoet.value = sPoet.value.trim();
    drawOrigin();
    setTimeout(() => pText.focus(), 300);
  }
  const keyword = h("input", { class: "hand", placeholder: "one word for it" });
  const note = h("input", { placeholder: "your own thought", dataset: { rich: "" } });
  const tags = tagEditor([], allTags);
  let favorite = false;
  const star = h("button", { class: "star", type: "button", "aria-label": "Favorite", style: "font-size:1.5rem",
    onclick: () => { favorite = !favorite; star.classList.toggle("on", favorite); } }, "★");
  const tagBtn = h("button", { class: "btn", type: "button", hidden: !state.status.llm, onclick: async () => {
    if (!pText.value.trim()) { pText.focus(); return; }
    tagBtn.disabled = true; tagBtn.textContent = "Choosing tags…";
    try { tags.add((await api("/api/tags/suggest", { body: { text: pText.value } })).tags); } catch (e) { toast(e.message); }
    tagBtn.disabled = false; tagBtn.textContent = "Suggest tags";
  } }, "Suggest tags");

  function use(p) {
    pTitle.value = p.title; pPoet.value = p.author || sPoet.value.trim(); pText.value = p.text;
    fromWeb = { source: p.source, url: p.url, text: p.text.trim() };
    fromLink = null;
    drawOrigin();
    editor.scrollIntoView({ behavior: "smooth", block: "start" });
    if (state.status.llm && !tags.get().length) tagBtn.click();
  }

  const save = async () => {
    if (!pText.value.trim()) { toast("The poem is empty."); pText.focus(); return; }
    if (!pTitle.value.trim()) { toast("Give the poem a title."); pTitle.focus(); return; }
    const fields = { text: pText.value, poem_title: pTitle.value.trim(), keyword: keyword.value, note: note.value, tags: tags.get(), favorite };
    if (fromWeb) Object.assign(fields, { source: fromWeb.source, evidence: `${fromWeb.source}: ${pTitle.value.trim()} — ${fromWeb.url}` });
    else if (fromLink) Object.assign(fields, { source: fromLink.site, evidence: `${fromLink.site}: ${pTitle.value.trim()} — ${fromLink.url}` });
    try {
      const q = await api("/api/poems", { body: { poet: pPoet.value.trim(), fields } });
      toast(`Saved to ${q.title}.`);
      location.hash = `#/poem/${q.id}`;
    } catch (e) { toast(e.message); }
  };

  const editor = h("section", { class: "paper add-poem" },
    h("h2", { style: "margin-top:0" }, "The poem"),
    h("div", { class: "fields", style: "margin-top:0" }, field("Title", pTitle), field("Poet", pPoet), poets),
    h("div", { class: "fields" }, field("Text", pText)), origin,
    h("div", { class: "fields" }, field("My keyword", keyword), field("Note", note)),
    h("div", { class: "fields" }, group("Tags", tags.el)),
    h("div", { class: "row end", style: "margin-top:16px" }, star, h("span", { class: "grow" }), tagBtn,
      h("button", { class: "btn primary", type: "button", onclick: save }, "Save poem")));
  drawOrigin();

  mount(
    h("div", { class: "row" }, h("a", { class: "btn quiet", href: "#/poems" }, "‹ All poems")),
    h("h1", {}, "Add a poem"),
    h("section", { class: "paper add-poem" },
      h("h2", { style: "margin-top:0" }, "Find it on the web"),
      h("div", { class: "fields", style: "margin-top:0" }, field("Title", sTitle), field("Poet", sPoet)),
      h("div", { class: "fields" }, field("A line you remember", sWords)),
      h("div", { class: "row", style: "margin-top:14px" }, h("button", { class: "btn primary", type: "button", onclick: search }, "Search"), status),
      results, others),
    h("p", { class: "hint", style: "margin:18px 0 10px" }, "Not on the web? Type or paste it below."),
    editor);
  sTitle.focus();
}

// ------------------------------------------------------------- shuffle view

let shuffleCleanup = null;

async function viewShuffle(_parts, params) {
  const ov = await loadOverview();
  let from = params.get("from") || store.get("qv-shuffle-from", "all");
  let seconds = store.get("qv-shuffle-seconds", 12);
  let only = ["quote", "fact", "poem"].includes(params.get("type")) ? params.get("type") : store.get("qv-shuffle-type", "");
  if (params.get("type") && !params.get("from")) from = "all";
  let deck = [], index = 0, playing = false, timer = 0;

  const onlySeg = h("div", { class: "seg", role: "group", "aria-label": "Quotes or facts" });
  const drawOnly = () => onlySeg.replaceChildren(...[["", "All"], ["quote", "Quotes"], ["fact", "Facts"], ["poem", "Poems"]].map(([v, t]) =>
    h("button", { type: "button", "aria-pressed": String(v === only), onclick: () => { only = v; store.set("qv-shuffle-type", only); drawOnly(); load(); } }, t)));
  drawOnly();

  const select = h("select", { class: "plain", "aria-label": "Which cards" },
    h("option", { value: "all" }, "All cards"), h("option", { value: "fav" }, "★ Favorites"),
    h("optgroup", { label: "Books" }, ov.sources.filter((s) => s.kind === "book").map((s) => h("option", { value: `book:${s.slug}` }, s.title))),
    h("optgroup", { label: "Authors and people" }, ov.names.map((n) => h("option", { value: `name:${n.name}` }, n.name))),
    h("optgroup", { label: "Topics" }, ov.sources.filter((s) => s.kind === "topic").map((s) => h("option", { value: `topic:${s.slug}` }, s.title))),
    h("optgroup", { label: "Tags" }, ov.tags.map((t) => h("option", { value: `tag:${t.tag}` }, t.tag))));
  select.value = from;
  if (select.value !== from) { from = "all"; select.value = "all"; }
  select.addEventListener("change", () => { from = select.value; store.set("qv-shuffle-from", from); load(); });

  const stageCard = h("div", {});
  const counter = h("div", { class: "counter" });
  const bar = h("i");
  const progress = h("div", { class: "progress" }, bar);
  const playBtn = h("button", { class: "btn", type: "button", onclick: () => setPlaying(!playing) });
  const speed = h("select", { class: "plain", "aria-label": "Seconds per card", onchange: () => { seconds = Number(speed.value); store.set("qv-shuffle-seconds", seconds); if (playing) schedule(); } },
    [6, 12, 20, 30, 60].map((s) => h("option", { value: s, selected: s === seconds }, `${s} s`)));
  let current = null;

  function show() {
    if (!deck.length) { stageCard.replaceChildren(h("p", { class: "empty" }, only === "fact" ? "No facts here yet." : only === "quote" ? "No quotes here yet." : "No cards here yet.")); counter.textContent = ""; current = null; return; }
    current = quoteCard(deck[index], { big: true, onChange: (q) => { deck[index] = q; }, onRemove: () => { deck.splice(index, 1); index = Math.min(index, deck.length - 1); show(); } });
    stageCard.replaceChildren(current);
    counter.textContent = `${index + 1} of ${deck.length}`;
    if (playing) schedule();
  }
  function step(by) {
    if (!deck.length) return;
    index += by;
    if (index >= deck.length) { mix(); index = 0; }
    if (index < 0) index = deck.length - 1;
    show();
  }
  function mix() { for (let i = deck.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [deck[i], deck[j]] = [deck[j], deck[i]]; } }
  function schedule() {
    clearTimeout(timer);
    progress.classList.remove("run"); bar.style.transitionDuration = "0s";
    void bar.offsetWidth;
    bar.style.transitionDuration = `${seconds}s`; progress.classList.add("run");
    timer = setTimeout(() => step(1), seconds * 1000);
  }
  function setPlaying(on) {
    playing = on && deck.length > 1;
    playBtn.textContent = playing ? "❚❚ Pause" : "▶ Play";
    clearTimeout(timer);
    progress.classList.remove("run"); bar.style.transitionDuration = "0s";
    progress.style.visibility = playing ? "visible" : "hidden";
    if (playing) schedule();
  }
  async function load() {
    const q = new URLSearchParams();
    const [scope, ...rest] = from.split(":");
    const value = rest.join(":");
    if (scope === "fav") q.set("favorite", "true");
    else if (KINDS.includes(scope)) { q.set("kind", scope); q.set("slug", value); }
    else if (scope === "name") q.set("name", value);
    else if (scope === "tag") q.set("tag", value);
    if (only) q.set("type", only);          // quotes only, or facts only
    deck = await api(`/api/quotes?${q}`);
    mix(); index = 0;
    setPlaying(playing);
    show();
  }

  const onKey = (e) => {
    if (e.target.closest("input, textarea, select, dialog") || e.metaKey || e.ctrlKey) return;
    if (e.key === "ArrowRight" || e.key === " ") { e.preventDefault(); step(1); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); step(-1); }
    else if (e.key === "f" || e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); current?.flip(); }
    else if (e.key === "p") setPlaying(!playing);
    else if (e.key === "Escape") document.body.classList.remove("focus");
  };
  let touchX = null;
  const onTouchStart = (e) => { touchX = e.touches[0].clientX; };
  const onTouchEnd = (e) => {
    if (touchX == null) return;
    const dx = e.changedTouches[0].clientX - touchX; touchX = null;
    if (Math.abs(dx) > 60) step(dx < 0 ? 1 : -1);
  };
  document.addEventListener("keydown", onKey);
  stageCard.addEventListener("touchstart", onTouchStart, { passive: true });
  stageCard.addEventListener("touchend", onTouchEnd);
  shuffleCleanup = () => { clearTimeout(timer); document.removeEventListener("keydown", onKey); document.body.classList.remove("focus"); };

  mount(
    h("div", { class: "shuffle-bar" }, onlySeg, select, playBtn, speed,
      h("button", { class: "btn", type: "button", title: "Hide everything but the card (Esc to leave)", onclick: () => {
        const on = document.body.classList.toggle("focus");
        if (on) document.documentElement.requestFullscreen?.().catch(() => {}); else if (document.fullscreenElement) document.exitFullscreen();
      } }, "Full screen")),
    h("div", { class: "stage" },
      h("button", { class: "nav-arrow", type: "button", "aria-label": "Previous card", onclick: () => step(-1) }, "‹"),
      stageCard,
      h("button", { class: "nav-arrow", type: "button", "aria-label": "Next card", onclick: () => step(1) }, "›")),
    progress, counter,
    h("p", { class: "hint", style: "text-align:center;margin-top:14px" }, "Click a card to turn it over. Arrow keys or swipe to move, P to play."));
  setPlaying(false);
  await load();
}

// ------------------------------------------------------------------ routing

const routes = { new: viewCapture, library: viewLibrary, source: viewSource, quotes: viewQuotes, tags: viewTags, shuffle: viewShuffle,
                 poems: viewPoems, poem: viewPoem, "add-poem": viewAddPoem };

async function route() {
  shuffleCleanup?.(); shuffleCleanup = null;
  const [path, queryString] = (location.hash.replace(/^#\/?/, "") || "new").split("?");
  const [name, ...parts] = path.split("/");
  const handler = routes[name] || viewCapture;
  for (const a of document.querySelectorAll("[data-nav]")) {
    const on = a.dataset.nav === name || (a.dataset.nav === "library" && name === "source") || (a.dataset.nav === "tags" && name === "quotes") ||
      (a.dataset.nav === "poems" && (name === "poem" || name === "add-poem"));
    a.classList.toggle("on", on);
    if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  }
  try { await handler(parts, new URLSearchParams(queryString || "")); }
  catch (e) { mount(h("p", { class: "empty" }, e.message)); }
  window.scrollTo(0, 0);
}

document.getElementById("search").addEventListener("submit", (e) => {
  e.preventDefault();
  const q = new FormData(e.currentTarget).get("q").trim();
  if (q) location.hash = `#/quotes?q=${enc(q)}`;
});

// ---------------------------------------------------------- Turkish letters

// A small bar of Turkish letters under whichever text box has the cursor. Clicking a letter
// types it at the cursor without taking the focus away, so undo (⌘Z) keeps working.
// In boxes whose text is shown formatted (quote, note, poem, summary) it also has B and I,
// which make the selected words bold or italic; ⌘B and ⌘I do the same.
(() => {
  const LETTERS = ["ç", "ğ", "ı", "ö", "ş", "ü", "Ç", "Ğ", "İ", "Ö", "Ş", "Ü"];
  const TEXT_TYPES = new Set(["text", "search", ""]);
  const styles = h("span", { class: "styles" },
    h("button", { type: "button", tabindex: -1, class: "fmt", dataset: { mark: "**" }, "aria-label": "Bold (⌘B)", title: "Bold (⌘B)" }, h("strong", {}, "B")),
    h("button", { type: "button", tabindex: -1, class: "fmt", dataset: { mark: "*" }, "aria-label": "Italic (⌘I)", title: "Italic (⌘I)" }, h("em", {}, "I")),
    h("span", { class: "gap" }));
  const bar = h("div", { class: "tr-keys", role: "toolbar", "aria-label": "Turkish letters", hidden: true }, styles,
    LETTERS.map((ch, i) => [i === 6 ? h("span", { class: "gap" }) : null,
      h("button", { type: "button", tabindex: -1, "aria-label": `Type ${ch}` }, ch)]));
  document.body.append(bar);
  let target = null;

  const isText = (el) => el && !el.readOnly && !el.disabled &&
    (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && TEXT_TYPES.has((el.getAttribute("type") || "").toLowerCase())));

  const place = () => {
    if (!target || !document.contains(target)) { hide(); return; }
    // inside an open dialog the bar must live in it, or the dialog's backdrop covers it
    const host = target.closest("dialog") || document.body;
    if (bar.parentElement !== host) host.append(bar);
    const r = target.getBoundingClientRect();
    styles.hidden = !("rich" in target.dataset);
    bar.hidden = false;
    const w = bar.offsetWidth, hgt = bar.offsetHeight;
    const below = r.bottom + 6 + hgt <= window.innerHeight;
    bar.style.top = `${below ? r.bottom + 6 : Math.max(6, r.top - hgt - 6)}px`;
    bar.style.left = `${Math.min(Math.max(6, r.right - w), window.innerWidth - w - 6)}px`;
  };
  const hide = () => { bar.hidden = true; target = null; };

  document.addEventListener("focusin", (e) => { if (isText(e.target)) { target = e.target; place(); } else hide(); });
  document.addEventListener("focusout", (e) => {
    setTimeout(() => { if (!isText(document.activeElement)) hide(); }, 0);
  });
  for (const ev of ["input", "scroll", "resize"]) window.addEventListener(ev, () => { if (target) place(); }, true);
  document.addEventListener("close", (e) => { if (e.target.contains(bar)) { document.body.append(bar); hide(); } }, true);
  document.addEventListener("keydown", (e) => {
    const el = e.target;
    if (!(e.metaKey || e.ctrlKey) || e.altKey || !isText(el) || !("rich" in el.dataset)) return;
    const key = e.key.toLowerCase();
    if (key === "b" || key === "i") { e.preventDefault(); emphasize(el, key === "b" ? "**" : "*"); }
  });

  // Wrap the selection in ** or *, or take the marks away if it already has them.
  function emphasize(el, mark) {
    el.focus();
    let a = el.selectionStart, b = el.selectionEnd;
    const v = el.value;
    while (a < b && /\s/.test(v[a])) a++;                    // a double-clicked word can include a space
    while (b > a && /\s/.test(v[b - 1])) b--;
    const before = v.slice(Math.max(0, a - mark.length), a), after = v.slice(b, b + mark.length);
    // "*" next to "**" is bold, not italic
    const has = before === mark && after === mark && !(mark === "*" && (v[a - 2] === "*" || v[b + 1] === "*"));
    const type = (text, from, to) => {
      el.setSelectionRange(from, to);
      if (!document.execCommand("insertText", false, text)) {
        el.setRangeText(text, from, to, "end");
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    };
    if (has) {
      type(v.slice(a, b), a - mark.length, b + mark.length);
      el.setSelectionRange(a - mark.length, b - mark.length);
    } else if (a === b) {
      type(mark + mark, a, a);                                 // nothing selected: type inside the marks
      el.setSelectionRange(a + mark.length, a + mark.length);
    } else {
      type(mark + v.slice(a, b) + mark, a, b);
      el.setSelectionRange(a + mark.length, b + mark.length);
    }
  }

  // pointerdown + preventDefault: the text box keeps the cursor and the selection
  bar.addEventListener("pointerdown", (e) => {
    const key = e.target.closest("button");
    e.preventDefault();
    if (!key || !target) return;
    if (key.dataset.mark) { emphasize(target, key.dataset.mark); return; }
    const ch = key.textContent;
    target.focus();
    if (!document.execCommand("insertText", false, ch)) {
      const { selectionStart: a, selectionEnd: b } = target;
      target.setRangeText(ch, a, b, "end");
      target.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
})();

// ------------------------------------------------------- share as an image

// The card is drawn on a canvas in the page itself: nothing is sent anywhere to make the image.
const SHARE_SIZES = { square: [1080, 1080, "Square"], portrait: [1080, 1350, "Portrait"], story: [1080, 1920, "Story"], wide: [1600, 900, "Wide"] };
const SHARE_LOOKS = {
  paper: { label: "Paper", bg: "#eadfc8", bg2: "#e2d5ba", sheet: "#f7f0de", ink: "#1b1916", soft: "#6b5f4d", accent: "#b4553d", line: "rgba(110,82,40,.13)" },
  night: { label: "Night", bg: "#191612", bg2: "#13110d", sheet: "#25211a", ink: "#ede5d3", soft: "#a2957d", accent: "#d6aa6e", line: "rgba(232,208,162,.08)" },
  white: { label: "White", bg: "#ffffff", bg2: "#ffffff", sheet: "#ffffff", ink: "#111111", soft: "#666666", accent: "#b4553d", line: "rgba(0,0,0,0)" },
};
const SERIF = `"Iowan Old Style", "New York", "Palatino Linotype", Palatino, Georgia, serif`;
const SANS = `-apple-system, system-ui, "Segoe UI", sans-serif`;

// Words of the text, each with its style, and hard line breaks.
function shareTokens(text) {
  const runs = [];
  let last = 0;
  for (const m of text.matchAll(EMPHASIS)) {
    runs.push({ t: text.slice(last, m.index), b: false, i: false });
    runs.push(m[1] != null ? { t: m[1], b: true, i: false } : { t: m[2], b: false, i: true });
    last = m.index + m[0].length;
  }
  runs.push({ t: text.slice(last), b: false, i: false });
  const lines = [[]];
  for (const run of runs) {
    run.t.split("\n").forEach((part, n) => {
      if (n > 0) lines.push([]);
      const line = lines[lines.length - 1];
      for (const piece of part.split(/(\s+)/)) if (piece) line.push({ t: piece, b: run.b, i: run.i, space: /^\s+$/.test(piece) });
    });
  }
  return lines;
}

// Wrap the text at one font size: rows of styled words, or null if it is wider than allowed.
function shareLayout(ctx, lines, size, width) {
  const rows = [];
  const font = (tk) => `${tk.i ? "italic " : ""}${tk.b ? 700 : 400} ${size}px ${SERIF}`;
  for (const line of lines) {
    let row = [], x = 0, first = true;
    for (const tk of line) {
      ctx.font = font(tk);
      const w = ctx.measureText(tk.t).width;
      if (tk.space) {
        if (first) { x += w; continue; }                       // a poem's indentation
        row.push({ ...tk, w, font: font(tk) }); x += w; continue;
      }
      first = false;
      if (x + w > width && row.some((r) => !r.space)) {
        while (row.length && row[row.length - 1].space) x -= row.pop().w;
        rows.push(row);
        row = []; x = 0;
      }
      if (w > width) return null;
      row.push({ ...tk, w, font: font(tk), x0: row.length ? undefined : x });
      x += w;
    }
    while (row.length && row[row.length - 1].space) row.pop();
    rows.push(row);
  }
  return rows;
}

function drawShareImage(canvas, q, opts) {
  const [W, H] = SHARE_SIZES[opts.size];
  const look = SHARE_LOOKS[opts.look];
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  const u = Math.min(W, H) / 1080;                               // 1 unit = 1px on a 1080 square
  // background and the sheet of paper
  const g = ctx.createLinearGradient(0, 0, 0, H); g.addColorStop(0, look.bg); g.addColorStop(1, look.bg2);
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  const m = opts.look === "white" ? 0 : 54 * u;
  ctx.fillStyle = look.sheet;
  ctx.shadowColor = opts.look === "white" ? "transparent" : "rgba(40,25,10,.28)"; ctx.shadowBlur = 40 * u; ctx.shadowOffsetY = 12 * u;
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(m, m, W - 2 * m, H - 2 * m, 26 * u); else ctx.rect(m, m, W - 2 * m, H - 2 * m);
  ctx.fill();
  ctx.shadowColor = "transparent";
  const pad = m + 84 * u, cw = W - 2 * pad;

  // heading: the source in small capitals, and a poem's title
  let top = m + 70 * u;
  const heading = q.kind === "topic" || q.type === "fact" ? q.title : (q.kind === "book" ? q.title : "");
  if (heading && opts.source) {
    ctx.fillStyle = look.soft; ctx.font = `600 ${22 * u}px ${SANS}`;
    ctx.letterSpacing = `${3 * u}px`;
    ctx.fillText((q.type === "fact" ? `FACT · ${heading}` : heading).toUpperCase().slice(0, 48), pad, top + 22 * u);
    ctx.letterSpacing = "0px";
    top += 56 * u;
  }
  if (q.type === "poem" && q.poem_title) {
    ctx.fillStyle = look.ink; ctx.font = `700 ${46 * u}px ${SERIF}`;
    ctx.fillText(plainText(q.poem_title).slice(0, 60), pad, top + 46 * u);
    top += 84 * u;
  } else if (q.type !== "fact") {
    ctx.fillStyle = look.accent; ctx.globalAlpha = .55; ctx.font = `700 ${150 * u}px ${SERIF}`;
    ctx.fillText("“", pad - 10 * u, top + 112 * u);
    ctx.globalAlpha = 1;
    top += 96 * u;
  }

  // the attribution at the bottom
  const by = q.kind === "topic" ? (q.source || "") : [q.author || "", q.kind === "book" ? q.title : ""].filter(Boolean).join(", ");
  const bottom = H - m - 70 * u - (opts.attribution && by ? 60 * u : 0);

  // the text: the largest size that fits between the heading and the attribution
  const lines = shareTokens(q.text);
  const lh = q.type === "poem" ? 1.5 : 1.42;
  let size = (q.type === "poem" ? 44 : 64) * u, rows = null;
  for (; size >= 15 * u; size -= 2 * u) {
    rows = shareLayout(ctx, lines, size, cw);
    if (rows && rows.length * size * lh <= bottom - top) break;
  }
  let cut = false;
  if (!rows || rows.length * size * lh > bottom - top) {        // a very long poem: show what fits
    size = 15 * u; rows = shareLayout(ctx, lines, size, cw) || [];
    const fit = Math.max(1, Math.floor((bottom - top) / (size * lh)) - 1);
    cut = rows.length > fit; rows = rows.slice(0, fit);
  }
  const blockH = rows.length * size * lh;
  let y = q.type === "poem" ? top : top + Math.max(0, (bottom - top - blockH) / 2.4);
  ctx.textBaseline = "alphabetic"; ctx.fillStyle = look.ink;
  for (const row of rows) {
    let x = pad + (row[0]?.x0 || 0);
    for (const tk of row) { ctx.font = tk.font; ctx.fillText(tk.t, x, y + size); x += tk.w; }
    y += size * lh;
  }
  if (cut) { ctx.fillStyle = look.soft; ctx.font = `italic ${size}px ${SERIF}`; ctx.fillText("…", pad, y + size); }

  if (opts.attribution && by) {
    ctx.fillStyle = look.soft; ctx.font = `italic ${30 * u}px ${SERIF}`; ctx.textAlign = "right";
    let text = `— ${by}`;
    while (ctx.measureText(text).width > cw && text.length > 4) text = `${text.slice(0, -2)}…`;
    ctx.fillText(text, W - pad, H - m - 74 * u);
    ctx.textAlign = "left";
  }
  if (opts.mark) {
    ctx.fillStyle = look.soft; ctx.globalAlpha = .7; ctx.font = `600 ${18 * u}px ${SANS}`; ctx.textAlign = "center";
    ctx.fillText("QUOTE VAULT", W / 2, H - m / 2 - (m ? 0 : 24 * u) + 6 * u); ctx.textAlign = "left"; ctx.globalAlpha = 1;
  }
  return canvas;
}

function shareName(q) {
  const words = plainText(q.type === "poem" && q.poem_title ? q.poem_title : q.text).split(/\s+/).slice(0, 6).join(" ");
  return `${words}${q.author ? ` — ${q.author}` : ""}`.replace(/[\\/:*?"<>|]/g, " ").slice(0, 80);
}

function shareDialog(q) {
  const opts = { size: "square", look: "paper", attribution: true, source: true, mark: false, ...store.get("qv-share", {}) };
  const onMac = ["127.0.0.1", "localhost"].includes(location.hostname);
  return openDialog("Share as an image", (form, close) => {
    form.parentElement.classList.add("share-dialog");
    const canvas = h("canvas", { class: "share-preview", "aria-label": "Preview of the image" });
    const status = h("div", { class: "hint" });
    const redraw = () => { store.set("qv-share", opts); drawShareImage(canvas, q, opts); };
    const seg = (key, choices) => {
      const el = h("div", { class: "seg", role: "group" });
      const draw = () => el.replaceChildren(...Object.entries(choices).map(([v, label]) =>
        h("button", { type: "button", "aria-pressed": String(opts[key] === v), onclick: () => { opts[key] = v; draw(); redraw(); } }, label)));
      draw();
      return el;
    };
    const toggle = (key, label) => {
      const box = h("input", { type: "checkbox", checked: opts[key], onchange: () => { opts[key] = box.checked; redraw(); } });
      return h("label", { class: "check" }, box, h("span", {}, label));
    };
    const blob = () => new Promise((res) => canvas.toBlob(res, "image/png"));
    const copy = async () => {
      try {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob() })]);
        status.textContent = "Copied. Paste it into a message or a note.";
      } catch (e) { status.textContent = "Copying is not possible here. Use Save image instead."; }
    };
    const save = async () => {
      const name = shareName(q);
      if (onMac) {
        try {
          const r = await api("/api/share/save", { body: { name, data: canvas.toDataURL("image/png") } });
          status.replaceChildren(`Saved as “${r.name}” in Downloads › Quote Vault. `,
            h("button", { class: "linkish", type: "button", onclick: () => api("/api/share/reveal", { body: { path: r.path } }) }, "Show in Finder"));
        } catch (e) { status.textContent = e.message; }
        return;
      }
      const a = h("a", { href: canvas.toDataURL("image/png"), download: `${name}.png` });
      document.body.append(a); a.click(); a.remove();
      status.textContent = "Saved to this device's downloads.";
    };
    const share = async () => {
      const file = new File([await blob()], `${shareName(q)}.png`, { type: "image/png" });
      try { await navigator.share({ files: [file] }); } catch (e) { if (e.name !== "AbortError") status.textContent = "Sharing is not possible here."; }
    };
    const canShareFiles = !!(navigator.canShare && navigator.canShare({ files: [new File([""], "x.png", { type: "image/png" })] }));
    form.append(
      h("div", { class: "share-body" },
        h("div", { class: "share-stage" }, canvas),
        h("div", { class: "share-options" },
          h("div", { class: "label" }, "Shape"), seg("size", Object.fromEntries(Object.entries(SHARE_SIZES).map(([k, v]) => [k, v[2]]))),
          h("div", { class: "label" }, "Look"), seg("look", Object.fromEntries(Object.entries(SHARE_LOOKS).map(([k, v]) => [k, v.label]))),
          h("div", { class: "label" }, "Show"),
          toggle("attribution", "Who said it"), toggle("source", "Book or topic name"), toggle("mark", "“Quote Vault” at the bottom"))),
      status,
      h("div", { class: "row end" },
        h("button", { class: "btn", type: "button", onclick: () => close(null) }, "Close"),
        canShareFiles ? h("button", { class: "btn", type: "button", onclick: share }, "Share…") : null,
        h("button", { class: "btn", type: "button", onclick: copy }, "Copy image"),
        h("button", { class: "btn primary", type: "button", onclick: save }, "Save image")));
    redraw();
    if (document.fonts) document.fonts.ready.then(redraw);
  });
}

// ------------------------------------------------------------ card of the day

const KIND_NOTE = { occasion: "✦", writer: "✎", anniversary: "↺" };

function showDailyCard() {
  return openDialog("Card of the day", (form, close) => {
    form.parentElement.classList.add("daily-dialog");
    const date = new Date().toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
    const reason = h("p", { class: "daily-reason" });
    const stage = h("div", { class: "daily-stage" }, h("p", { class: "hint" }, h("span", { class: "spin" }), "Choosing today's card…"));
    const another = h("button", { class: "btn", type: "button" }, "Show another");
    const draw = (r) => {
      if (!r.card) {
        reason.textContent = "";
        stage.replaceChildren(h("p", { class: "empty" }, "No cards yet. Add a quote, fact or poem first."));
        another.hidden = true;
        return;
      }
      reason.replaceChildren(r.reason ? [h("span", { class: "mark" }, KIND_NOTE[r.kind] || ""), " ", r.reason] : "Chosen at random from your cards.");
      const card = quoteCard(r.card, { big: true, onRemove: () => load(1) });
      card.addEventListener("click", (e) => { if (e.target.closest("a")) close(null); });   // links leave the pop-up
      stage.replaceChildren(card);
      another.hidden = r.total < 2;
    };
    const load = async (step = 0) => {
      another.disabled = true;
      try { draw(await api(step ? "/api/daily/next" : "/api/daily", step ? { method: "POST" } : {})); }
      catch (e) { stage.replaceChildren(h("p", { class: "empty" }, e.message)); }
      another.disabled = false;
    };
    another.addEventListener("click", () => load(1));
    const title = h("h3", {}, "Card of the day");
    form.querySelector("h3").replaceWith(h("div", { class: "daily-head" }, title, h("span", { class: "hint" }, date)));
    const cardView = h("div", { class: "daily-view" }, reason, stage, h("div", { class: "row" },
      h("button", { class: "btn quiet", type: "button", onclick: () => openSettings() }, "Settings"),
      h("span", { class: "grow" }), another,
      h("button", { class: "btn primary", type: "button", onclick: () => close(null) }, "Close")));
    const settingsView = h("div", { class: "daily-view", hidden: true });
    form.append(cardView, settingsView);
    const back = () => { title.textContent = "Card of the day"; settingsView.hidden = true; cardView.hidden = false; };
    const openSettings = async () => {
      title.textContent = "Card of the day: settings";
      cardView.hidden = true; settingsView.hidden = false;
      settingsView.replaceChildren(h("p", { class: "hint" }, h("span", { class: "spin" }), "Loading…"));
      try {
        settingsView.replaceChildren(dailySettingsForm(await api("/api/daily/settings"), {
          cancel: back,
          saved: () => { back(); toast("Settings saved."); load(); },
        }));
      } catch (e) { settingsView.replaceChildren(h("p", { class: "empty" }, e.message)); }
    };
    load();
  });
}
document.getElementById("daily").addEventListener("click", showDailyCard);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const niceDate = (mmdd) => (/^\d\d-\d\d$/.test(mmdd) ? `${Number(mmdd.slice(3))} ${MONTHS[Number(mmdd.slice(0, 2)) - 1]}` : mmdd);

// The settings form inside the pop-up. data = GET /api/daily/settings.
function dailySettingsForm(data, { cancel, saved }) {
  const st = JSON.parse(JSON.stringify(data.settings));
  const check = (label, get, set, hint) => {
    const box = h("input", { type: "checkbox", checked: get(), onchange: () => set(box.checked) });
    return h("label", { class: "check" }, box, h("span", {}, label, hint ? h("small", {}, hint) : null));
  };
  const section = (title, ...kids) => h("section", { class: "set" }, h("h4", {}, title), ...kids.flat());

  // single days, grouped by kind
  const singleDays = h("details", { class: "days" }, h("summary", {}, "Switch off single days"),
    ...Object.entries(data.kinds).map(([kind, label]) => h("div", { class: "day-group" }, h("div", { class: "label" }, label),
      data.occasions.filter((o) => o.kind === kind).map((o) => check(o.name, () => !st.off.includes(o.name),
        (on) => { st.off = on ? st.off.filter((n) => n !== o.name) : [...st.off, o.name]; }, niceDate(o.date))))));

  // your own days
  const mine = h("div", { class: "mine" });
  const drawMine = () => {
    mine.replaceChildren(...st.personal.map((d, i) => {
      // day and month only: the day comes back every year
      const [mm, dd] = d.date ? d.date.split("-") : ["", ""];
      const setDate = () => { d.date = month.value && dayNo.value ? `${month.value}-${dayNo.value}` : ""; };
      const dayNo = h("select", { "aria-label": "Day", onchange: setDate },
        h("option", { value: "" }, "Day"), Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, "0"))
          .map((v) => h("option", { value: v, selected: v === dd }, Number(v))));
      const month = h("select", { "aria-label": "Month", onchange: setDate },
        h("option", { value: "" }, "Month"), MONTHS.map((m, i) => { const v = String(i + 1).padStart(2, "0"); return h("option", { value: v, selected: v === mm }, m); }));
      const date = h("div", { class: "mine-date" }, dayNo, month);
      const name = h("input", { value: d.name, placeholder: "Name, e.g. Our anniversary", "aria-label": "Name", oninput: () => { d.name = name.value; } });
      const about = h("input", { value: d.about, placeholder: "What it is about, e.g. love, us, the sea", "aria-label": "What it is about", oninput: () => { d.about = about.value; } });
      return h("div", { class: "mine-row" }, date, name, about,
        h("button", { class: "btn quiet", type: "button", "aria-label": "Remove", onclick: () => { st.personal.splice(i, 1); drawMine(); } }, "×"));
    }), h("button", { class: "btn", type: "button", onclick: () => { st.personal.push({ date: "", name: "", about: "" }); drawMine(); } }, "＋ Add a day"));
  };
  drawMine();

  const choices = [[0, "can come back any day"], [7, "a week"], [30, "a month"], [90, "three months"], [180, "six months"], [365, "a year"]];
  const recent = h("select", { class: "plain", "aria-label": "Repeat after", onchange: () => { st.skip_recent_days = Number(recent.value); } },
    choices.map(([v, t]) => h("option", { value: v, selected: v === st.skip_recent_days }, t)));
  if (!choices.some(([v]) => v === st.skip_recent_days)) recent.append(h("option", { value: st.skip_recent_days, selected: true }, `${st.skip_recent_days} days`));

  const strictness = h("div", { class: "radios" }, [[true, "Strict", "The local model checks that each themed card really fits the day. Recommended."],
    [false, "Relaxed", "More themed cards, sometimes only loosely related."]].map(([v, t, hint]) => {
    const r = h("input", { type: "radio", name: "strict", checked: st.strict === v, onchange: () => { st.strict = v; } });
    return h("label", { class: "check" }, r, h("span", {}, t, h("small", {}, hint)));
  }));

  const error = h("div", { class: "hint error" });
  const save = async () => {
    const bad = st.personal.find((d) => !d.date || !d.name.trim());
    if (bad) { error.textContent = "Each of your own days needs a date and a name."; return; }
    if (!Object.values(st.types).some(Boolean)) { error.textContent = "Choose at least one kind of card."; return; }
    try { await api("/api/daily/settings", { body: { settings: st } }); saved(); }
    catch (e) { error.textContent = e.message; }
  };

  return h("div", { class: "daily-settings" },
    section("Look for",
      check("Special days", () => st.rules.occasions, (v) => { st.rules.occasions = v; }, "A card that fits the day, such as World Poetry Day."),
      check("Writers' birthdays and death anniversaries", () => st.rules.writers, (v) => { st.rules.writers = v; }),
      check("Cards you added on this day in an earlier year", () => st.rules.anniversary, (v) => { st.rules.anniversary = v; }),
      h("p", { class: "hint" }, "When none of these finds a card, one is chosen at random.")),
    section("Which special days",
      Object.entries(data.kinds).map(([kind, label]) => check(label, () => st.kinds[kind], (v) => { st.kinds[kind] = v; },
        `${data.occasions.filter((o) => o.kind === kind).length} days`)),
      singleDays),
    section("Your own days", h("p", { class: "hint" }, "Dates that matter to you. On the day, a card about it is chosen if you have one."), mine),
    section("Which cards",
      h("div", { class: "inline" },
        check("Quotes", () => st.types.quote, (v) => { st.types.quote = v; }),
        check("Facts", () => st.types.fact, (v) => { st.types.fact = v; }),
        check("Poems", () => st.types.poem, (v) => { st.types.poem = v; })),
      check("Only favourites", () => st.favorites_only, (v) => { st.favorites_only = v; }),
      check("Show favourites more often", () => st.prefer_favorites, (v) => { st.prefer_favorites = v; }),
      h("div", { class: "inline-field" }, "A card shown at random is not shown again for", recent)),
    section("Matching", strictness),
    section("Opening",
      check("Open the card of the day the first time I open Quote Vault each day", () => st.open_on_start, (v) => { st.open_on_start = v; })),
    error,
    h("div", { class: "row end" }, h("button", { class: "btn", type: "button", onclick: cancel }, "Cancel"),
      h("button", { class: "btn primary", type: "button", onclick: save }, "Save")));
}

// Open the card of the day by itself once a day, if that is switched on.
async function maybeOpenDailyCard() {
  const today = new Date().toLocaleDateString("en-CA");
  if (store.get("qv-daily-opened", "") === today) return;
  try {
    const data = await api("/api/daily/settings");
    if (!data.settings.open_on_start) return;
    store.set("qv-daily-opened", today);
    if (!document.querySelector("dialog[open]")) showDailyCard();
  } catch (e) { /* not important */ }
}

document.getElementById("theme").addEventListener("click", () => {
  const root = document.documentElement;
  const dark = root.dataset.theme === "dark";
  root.dataset.theme = dark ? "light" : "dark";
  try { localStorage.setItem("qv-theme", root.dataset.theme); } catch (e) { /* private mode */ }
});

document.addEventListener("fullscreenchange", () => { if (!document.fullscreenElement) document.body.classList.remove("focus"); });
window.addEventListener("hashchange", route);

(async () => {
  try { state.status = await api("/api/status"); } catch (e) { /* shown by the first view */ }
  await route();
  maybeOpenDailyCard();
  // Cards saved while offline get their web check now.
  api("/api/recheck", { body: { limit: 8 } }).catch(() => {});
})();
