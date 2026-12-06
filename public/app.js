/**
 * app.js — Relay's front end. No framework, no build step: one script that
 * renders four screens and talks to /api.
 *
 * The screen that matters is Ask. Everything about it is built around the
 * fact that someone is waiting on the phone: the answer streams in token by
 * token, the question box keeps focus, and grading an answer is one click.
 */

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const kid of kids.flat()) {
    if (kid != null) node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return node;
};

const state = {
  screen: "ask",
  session: null,
  entries: [],
  customers: [],
  docs: [],
  depth: "Standard",
  useWeb: false,
  streaming: false,
};

// --- Plumbing -------------------------------------------------------------

async function api(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    headers: options.body instanceof FormData ? {} : { "Content-Type": "application/json" },
    ...options,
  });
  if (res.status === 401) {
    showGate();
    throw new Error("Signed out.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);
  return data;
}

let toastTimer;
function toast(message, bad = false) {
  const node = $("#toast");
  node.textContent = message;
  node.classList.toggle("bad", bad);
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (node.hidden = true), bad ? 6000 : 3000);
}

/**
 * The smallest markdown renderer that does justice to these answers:
 * headings, bullets, numbered lists, bold, inline code, fenced code.
 * Everything is escaped first, so a document's stray angle bracket can
 * never become markup.
 */
function md(text) {
  const esc = (s) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const blocks = [];
  let fence = null;
  let list = null;

  const closeList = () => {
    if (list) {
      blocks.push(`<${list.tag}>${list.items.join("")}</${list.tag}>`);
      list = null;
    }
  };

  const inline = (s) =>
    esc(s)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<em>$2</em>");

  for (const raw of (text || "").split("\n")) {
    const line = raw.replace(/\s+$/, "");

    if (line.trim().startsWith("```")) {
      if (fence) {
        blocks.push(`<pre><code>${esc(fence.join("\n"))}</code></pre>`);
        fence = null;
      } else {
        closeList();
        fence = [];
      }
      continue;
    }
    if (fence) { fence.push(raw); continue; }

    if (!line.trim()) { closeList(); continue; }

    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      closeList();
      blocks.push(`<h3>${inline(heading[2])}</h3>`);
      continue;
    }

    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    if (bullet) {
      if (!list || list.tag !== "ul") { closeList(); list = { tag: "ul", items: [] }; }
      list.items.push(`<li>${inline(bullet[1])}</li>`);
      continue;
    }

    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (numbered) {
      if (!list || list.tag !== "ol") { closeList(); list = { tag: "ol", items: [] }; }
      list.items.push(`<li>${inline(numbered[1])}</li>`);
      continue;
    }

    closeList();
    blocks.push(`<p>${inline(line)}</p>`);
  }

  if (fence) blocks.push(`<pre><code>${esc(fence.join("\n"))}</code></pre>`);
  closeList();
  return blocks.join("");
}

/**
 * Split an answer into the part the rep reads and the paragraph they say.
 *
 * The live prompt ends every answer with "**Say it like this:**". Pulling
 * it out of the markdown and giving it its own block with a copy button is
 * the whole point of asking for it: mid-call, the rep needs the wording in
 * one tap, not buried at the bottom of a technical answer.
 */
const BLURB_MARKER = /\*\*say it like this:?\*\*/i;

function splitBlurb(answer) {
  const text = answer || "";
  const match = text.match(BLURB_MARKER);
  if (!match) return { body: text, blurb: "" };
  return {
    body: text.slice(0, match.index),
    blurb: text.slice(match.index + match[0].length).trim(),
  };
}

function blurbBlock(text) {
  const copy = el("button", { className: "btn sm" }, "Copy");
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = "Copied";
      setTimeout(() => (copy.textContent = "Copy"), 1500);
    } catch {
      // Clipboard denied: select it so the rep can copy by hand.
      getSelection()?.selectAllChildren(copy.closest(".blurb").querySelector("p"));
      toast("Couldn't copy for you — it's selected, press Cmd+C.", true);
    }
  };
  return el("div", { className: "blurb" },
    el("div", { className: "blurb-head" },
      el("span", {}, "Say it like this"), copy),
    el("p", {}, text),
  );
}

/** Render an answer into a body node and, if present, a blurb after it. */
function renderAnswer(answer, bodyNode, blurbHost) {
  const { body, blurb } = splitBlurb(answer);
  bodyNode.innerHTML = md(body);
  blurbHost.replaceChildren(...(blurb ? [blurbBlock(blurb)] : []));
}

const when = (iso) => {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
};

// --- Full screen ----------------------------------------------------------
// Relay runs in an ordinary browser tab. The rail has a full-screen toggle
// for when you want the display to be nothing but the call; it is a button
// rather than automatic, because the browser requires a user gesture and
// because a tab that fullscreens itself is startling.

async function goFullScreen() {
  try {
    await document.documentElement.requestFullscreen();
  } catch {
    // Denied, or unsupported. Nothing to do: the tab works as it is.
  }
}

let fullScreenWired = false;
function wireFullScreen() {
  if (fullScreenWired || !document.documentElement.requestFullscreen) return;
  fullScreenWired = true;

  const btn = $("#fullScreen");
  btn.hidden = false;
  btn.onclick = () =>
    document.fullscreenElement ? document.exitFullscreen() : goFullScreen();

  document.addEventListener("fullscreenchange", () =>
    btn.classList.toggle("on", Boolean(document.fullscreenElement)));
}

// --- Sign in --------------------------------------------------------------

function showGate() {
  $("#gate").hidden = false;
  $("#shell").hidden = true;
}

function showApp() {
  $("#gate").hidden = true;
  $("#shell").hidden = false;
  wireFullScreen();
}

$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const error = $("#loginError");
  error.hidden = true;
  try {
    await api("/login", { method: "POST", body: JSON.stringify({ password: $("#password").value }) });
    $("#password").value = "";

    showApp();
    await boot();
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  }
});

$("#signOut").addEventListener("click", async () => {
  await fetch("/api/logout", { method: "POST" });
  showGate();
});

document.querySelectorAll("[data-nav]").forEach((btn) => {
  btn.addEventListener("click", () => go(btn.dataset.nav));
});

function go(screen) {
  state.screen = screen;
  document.querySelectorAll("[data-nav]").forEach((b) => b.classList.toggle("on", b.dataset.nav === screen));
  render();
}

// --- Screens --------------------------------------------------------------

function render() {
  const main = $("#main");
  main.innerHTML = "";
  ({ ask: renderAsk, knowledge: renderKnowledge, calls: renderCalls, gaps: renderGaps }[state.screen] ??
    renderAsk)(main);
}

// --- Ask ------------------------------------------------------------------

function renderAsk(main) {
  const session = state.session;
  const asked = state.entries.length;

  main.append(
    el("div", { className: "spread" },
      el("div", {},
        el("h1", {}, session?.name || "New call"),
        el("p", { className: "lede" },
          asked
            ? `${asked} question${asked === 1 ? "" : "s"} asked${session?.customer ? ` · ${session.customer}` : ""}. Answers come from your own documents and knowledge notes — check anything before it reaches a customer in writing.`
            : "Ask anything mid-call. Relay searches your own Duo documents and knowledge notes, then answers from those passages with the sources named."),
      ),
      el("div", { className: "row" },
        asked ? el("button", { className: "btn", onclick: wrapUp }, "Wrap up") : null,
        el("button", { className: "btn", onclick: newCall }, "New call"),
      ),
    ),
  );

  // Question box
  const box = el("textarea", {
    id: "question",
    placeholder: "What does Trusted Endpoints need in terms of licensing?",
    rows: 2,
  });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); ask(); }
  });

  const depths = el("div", { className: "seg" },
    ...["Brief", "Standard", "Deep"].map((d) =>
      el("button", {
        className: state.depth === d ? "on" : "",
        onclick: () => { state.depth = d; render(); },
      }, d)),
  );

  const customerSelect = el("select", { id: "customer" },
    el("option", { value: "" }, "No customer"),
    ...state.customers.map((c) =>
      el("option", { value: c.name, selected: c.name === session?.customer }, c.name)),
  );
  customerSelect.addEventListener("change", async (e) => {
    await api("/live", { method: "PATCH", body: JSON.stringify({ customer: e.target.value }) });
    state.session.customer = e.target.value;
  });

  main.append(
    el("div", { className: "card" },
      el("div", { className: "ask-bar" },
        box,
        el("button", { className: "btn primary", id: "askBtn", onclick: ask }, "Ask"),
      ),
      el("div", { className: "row", style: "margin-top:12px" },
        depths,
        el("div", { style: "width:190px" }, customerSelect),
        el("button", {
          className: `btn sm ${state.useWeb ? "on" : ""}`,
          onclick: () => { state.useWeb = !state.useWeb; render(); },
          title: "Let Gemini search the web as a third-priority source",
        }, "Web search"),
        el("span", { className: "faint" }, "Enter to ask · Shift+Enter for a new line"),
      ),
    ),
    el("div", { id: "liveAnswer" }),
    renderLog(),
  );

  box.focus();
}

function renderLog() {
  if (!state.entries.length) return el("div");
  const wrap = el("div", { className: "card" }, el("h2", {}, "This call"));
  for (const entry of [...state.entries].reverse()) wrap.append(entryCard(entry));
  return wrap;
}

function entryCard(entry) {
  const body = el("div", { className: "log-a" });
  const blurbHost = el("div");
  renderAnswer(entry.answer, body, blurbHost);
  const answerWrap = el("div", {}, body, blurbHost);
  answerWrap.hidden = true;

  const question = el("div", { className: "log-q" },
    `${entry.asked_at} · ${entry.question} `,
    entry.is_gap ? el("span", { className: "pill gap" }, "gap") : null,
    entry.is_partial ? el("span", { className: "pill part" }, "partly covered") : null,
    entry.grade === "good" ? el("span", { className: "pill good" }, "good") : null,
    entry.grade === "wrong" ? el("span", { className: "pill wrong" }, "wrong") : null,
  );
  question.addEventListener("click", () => (answerWrap.hidden = !answerWrap.hidden));

  return el("div", { className: "log-item" }, question, answerWrap, gradeBar(entry));
}

function gradeBar(entry) {
  const bar = el("div", { className: "row", style: "margin-top:10px" });

  const mark = async (grade) => {
    await api(`/entries/${entry.id}/grade`, { method: "POST", body: JSON.stringify({ grade }) });
    entry.grade = grade;
    toast(grade === "good" ? "Marked good." : "Marked wrong — add the right answer.");
    if (grade === "wrong") openCorrection(entry, bar);
    else render();
  };

  bar.append(
    el("button", { className: `btn sm ${entry.grade === "good" ? "on" : ""}`, onclick: () => mark("good") }, "Good answer"),
    el("button", { className: `btn sm ${entry.grade === "wrong" ? "on" : ""}`, onclick: () => mark("wrong") }, "Wrong"),
    el("button", { className: "btn sm", onclick: () => openCorrection(entry, bar) },
      entry.correction ? "Edit correction" : "Add correction"),
    entry.sources?.length
      ? el("span", { className: "faint" }, `sources: ${entry.sources.join(", ")}`)
      : el("span", { className: "faint" }, "no document matched"),
  );
  return bar;
}

function openCorrection(entry, after) {
  if (after.nextSibling?.classList?.contains("correction")) {
    after.nextSibling.remove();
    return;
  }
  const field = el("textarea", { value: entry.correction || "", placeholder: "What the right answer is. This is what the knowledge base learns from." });
  const panel = el("div", { className: "correction", style: "margin-top:10px" },
    field,
    el("div", { className: "row", style: "margin-top:8px" },
      el("button", {
        className: "btn primary sm",
        onclick: async () => {
          await api(`/entries/${entry.id}/grade`, {
            method: "POST",
            body: JSON.stringify({ correction: field.value }),
          });
          entry.correction = field.value;
          toast("Correction saved.");
          panel.remove();
        },
      }, "Save correction"),
      el("button", { className: "btn sm", onclick: () => panel.remove() }, "Cancel"),
    ),
  );
  after.after(panel);
  field.focus();
}

/** Ask a question and stream the answer in as it's written. */
async function ask() {
  if (state.streaming) return;
  const box = $("#question");
  const question = box.value.trim();
  if (!question) return;

  const target = $("#liveAnswer");
  const bodyNode = el("div", { className: "answer-body caret" });
  const blurbHost = el("div");
  const sourcesNode = el("div", { className: "answer-foot" }, el("span", { className: "faint" }, "searching your documents…"));
  const card = el("div", { className: "answer" },
    el("div", { className: "faint", style: "margin-bottom:8px" }, question),
    bodyNode,
    blurbHost,
    sourcesNode,
  );
  target.replaceChildren(card);

  state.streaming = true;
  $("#askBtn").disabled = true;
  box.value = "";

  let answer = "";
  try {
    const res = await fetch("/api/live/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question,
        customer: $("#customer")?.value || "",
        depth: state.depth,
        use_web: state.useWeb,
        stream: true,
      }),
    });
    if (res.status === 401) { showGate(); return; }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Request failed (${res.status}).`);
    }

    for await (const [event, data] of sse(res)) {
      if (event === "sources") {
        sourcesNode.replaceChildren(
          data.sources.length
            ? el("span", { className: "faint" }, `from ${data.sources.join(", ")}`)
            : el("span", { className: "pill gap" }, "nothing in your documents matched"),
        );
      } else if (event === "delta") {
        answer += data.text;
        // Split as it streams, so the blurb lands in its own block the
        // moment the heading arrives rather than after the whole answer.
        renderAnswer(answer, bodyNode, blurbHost);
        bodyNode.classList.add("caret");
      } else if (event === "done") {
        bodyNode.classList.remove("caret");
        renderAnswer(data.entry.answer, bodyNode, blurbHost);
        card.classList.toggle("is-gap", Boolean(data.is_gap));
        card.classList.toggle("is-partial", Boolean(data.entry.is_partial));
        sourcesNode.replaceChildren();
        sourcesNode.append(gradeBar(data.entry));
        state.entries.push(data.entry);
        await refreshSession({ keepAnswer: card });
      } else if (event === "failed") {
        throw new Error(data.error);
      }
    }
  } catch (err) {
    bodyNode.classList.remove("caret");
    card.replaceChildren(el("div", { className: "error" }, err.message));
    // Put the question back so it isn't lost while a customer waits.
    box.value = question;
  } finally {
    state.streaming = false;
    const btn = $("#askBtn");
    if (btn) btn.disabled = false;
    $("#question")?.focus();
  }
}

/** Read an SSE response body as [event, data] pairs. */
async function* sse(res) {
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";

  const parse = (frame) => {
    let event = "message";
    let data = "";
    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (!data) return null;
    try { return [event, JSON.parse(data)]; } catch { return null; }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    // Normalise CRLF before looking for the blank line between frames.
    buffer = (buffer + value).replace(/\r\n/g, "\n");
    let cut;
    while ((cut = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const parsed = parse(frame);
      if (parsed) yield parsed;
    }
  }

  const tail = parse(buffer);
  if (tail) yield tail;
}

async function refreshSession({ keepAnswer } = {}) {
  const { session, entries } = await api("/live");
  state.session = session;
  state.entries = entries;
  if (!keepAnswer) render();
  else {
    // Re-render the log without throwing away the answer being read.
    const main = $("#main");
    const old = main.lastElementChild;
    if (old) old.replaceWith(renderLog());
  }
}

async function newCall() {
  if (state.entries.length && !confirm("Start a new call? The current one hasn't been saved.")) return;
  const { session, entries } = await api("/live/new", { method: "POST", body: JSON.stringify({}) });
  state.session = session;
  state.entries = entries;
  render();
}

// --- Wrap up --------------------------------------------------------------

function wrapUp() {
  const main = $("#main");
  main.innerHTML = "";

  const session = state.session;
  const transcript = el("textarea", {
    value: session.transcript || "",
    placeholder: "Paste the call notes or transcript here. Everything below is written from this plus the questions you asked.",
  });
  const sfdcOut = el("div", { className: "answer-body", style: "margin-top:12px" });
  const emailOut = el("div", { className: "answer-body", style: "margin-top:12px" });

  if (session.sfdc) sfdcOut.innerHTML = md(session.sfdc);
  if (session.email) emailOut.innerHTML = md(session.email);

  const saveTranscript = () =>
    api("/live/transcript", { method: "POST", body: JSON.stringify({ transcript: transcript.value }) });

  const run = async (what, out, button) => {
    button.disabled = true;
    const original = button.textContent;
    button.textContent = "Writing…";
    try {
      await saveTranscript();
      const data = await api(`/live/${what}`, { method: "POST", body: JSON.stringify({}) });
      out.innerHTML = md(data.sfdc || data.email);
      state.session[what === "salesforce" ? "sfdc" : "email"] = data.sfdc || data.email;
    } catch (err) {
      out.replaceChildren(el("div", { className: "error" }, err.message));
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  };

  const sfdcBtn = el("button", { className: "btn" }, "Draft Salesforce entry");
  sfdcBtn.onclick = () => run("salesforce", sfdcOut, sfdcBtn);
  const emailBtn = el("button", { className: "btn" }, "Draft follow-up email");
  emailBtn.onclick = () => run("email", emailOut, emailBtn);

  main.append(
    el("div", { className: "spread" },
      el("div", {},
        el("h1", {}, "Wrap up"),
        el("p", { className: "lede" },
          `${state.entries.length} question${state.entries.length === 1 ? "" : "s"} from "${session.name}". Both drafts below are drafts — nothing is logged or sent anywhere.`),
      ),
      el("button", { className: "btn", onclick: () => go("ask") }, "Back to the call"),
    ),
    el("div", { className: "card" },
      el("h2", {}, "Call notes"),
      transcript,
      el("div", { className: "row", style: "margin-top:10px" },
        el("button", { className: "btn", onclick: async () => { await saveTranscript(); toast("Notes saved."); } }, "Save notes"),
      ),
    ),
    el("div", { className: "card" },
      el("div", { className: "spread" }, el("h2", {}, "Salesforce entry"), sfdcBtn),
      sfdcOut,
    ),
    el("div", { className: "card" },
      el("div", { className: "spread" }, el("h2", {}, "Follow-up email"), emailBtn),
      emailOut,
    ),
    el("div", { className: "card" },
      el("h2", {}, "Save the call"),
      el("p", { className: "faint" },
        "Saving files the call and its teaching record, then starts a fresh one. Corrections you wrote can be folded into the knowledge base afterwards, from Calls."),
      el("div", { className: "row", style: "margin-top:12px" },
        el("button", { className: "btn primary", onclick: saveCall }, "Save call"),
      ),
    ),
  );
}

async function saveCall() {
  try {
    const data = await api("/live/save", { method: "POST", body: JSON.stringify({}) });
    toast(`Saved — ${data.questions} questions, ${data.gaps} gap${data.gaps === 1 ? "" : "s"}.`);
    state.session = data.next_session;
    state.entries = [];
    go("calls");
  } catch (err) {
    toast(err.message, true);
  }
}

// --- Knowledge ------------------------------------------------------------

async function renderKnowledge(main) {
  main.append(
    el("h1", {}, "Knowledge"),
    el("p", { className: "lede" },
      "Everything Relay can answer from. Documents are your own Duo material; notes are what you write yourself, including corrections folded back in from calls. Both are searched on every question — documents first."),
    el("div", { id: "docStats", className: "stats" }),
    uploadCard(),
    noteCard(),
    el("div", { id: "docList", className: "card" }, el("h2", {}, "In the knowledge base"), el("div", { className: "empty" }, "Loading…")),
  );
  await loadDocs();
}

function uploadCard() {
  const input = el("input", { type: "file", multiple: true, hidden: true, accept: ".md,.txt,.pdf" });
  const drop = el("div", { className: "drop" },
    "Drop .md, .txt or .pdf files here, or click to choose. A scanned PDF with no text layer can't be read — paste it in as a note instead.");

  const upload = async (files) => {
    for (const file of files) {
      toast(`Reading ${file.name}…`);
      const form = new FormData();
      form.append("file", file);
      form.append("kind", "doc");
      try {
        const data = await api("/docs/upload", { method: "POST", body: form });
        toast(`${data.doc.name} — ${data.chunks} passages indexed.`);
      } catch (err) {
        toast(`${file.name}: ${err.message}`, true);
      }
    }
    await loadDocs();
  };

  drop.onclick = () => input.click();
  input.onchange = () => upload([...input.files]);
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("over");
    upload([...e.dataTransfer.files]);
  });

  return el("div", { className: "card" }, el("h2", {}, "Add documents"), drop, input);
}

function noteCard() {
  const name = el("input", { type: "text", placeholder: "duo-pricing-notes.md" });
  const body = el("textarea", { placeholder: "Write what you know. A battle card, an objection and its answer, a correction from a call." });
  const save = el("button", { className: "btn primary" }, "Save note");

  save.onclick = async () => {
    try {
      const data = await api("/docs", {
        method: "POST",
        body: JSON.stringify({ name: name.value, body: body.value, kind: "kb" }),
      });
      toast(`${data.doc.name} — ${data.chunks} passages indexed.`);
      name.value = "";
      body.value = "";
      await loadDocs();
    } catch (err) {
      toast(err.message, true);
    }
  };

  return el("div", { className: "card" },
    el("h2", {}, "Write a knowledge note"),
    el("div", { style: "max-width:340px;margin-bottom:10px" }, name),
    body,
    el("div", { className: "row", style: "margin-top:10px" }, save),
  );
}

async function loadDocs() {
  const [docs, stats] = await Promise.all([api("/docs"), api("/stats")]);
  state.docs = docs;

  const statsNode = $("#docStats");
  if (statsNode) {
    statsNode.replaceChildren(
      ...[
        ["Documents", stats.documents],
        ["Passages", stats.chunks],
        ["Calls", stats.calls],
        ["Questions", stats.questions],
        ["Gaps", stats.gaps],
        ["Partly covered", stats.partial],
      ].map(([label, n]) => el("div", { className: "stat" }, el("b", {}, n), el("span", {}, label))),
    );
  }

  const list = $("#docList");
  if (!list) return;
  list.replaceChildren(
    el("div", { className: "spread" },
      el("h2", {}, "In the knowledge base"),
      el("button", {
        className: "btn sm",
        onclick: async () => {
          toast("Reindexing…");
          const r = await api("/docs/reindex", { method: "POST" });
          toast(`Reindexed ${r.documents} documents, ${r.chunks} passages.`);
          await loadDocs();
        },
      }, "Reindex everything"),
    ),
  );

  if (!docs.length) {
    list.append(el("div", { className: "empty" }, "Nothing yet. Relay can't answer anything until you add a document or a note."));
    return;
  }

  for (const doc of docs) {
    list.append(
      el("div", { className: "list-row" },
        el("div", { className: "list-main" },
          el("div", { className: "list-title" },
            doc.name, " ",
            doc.kind === "kb" ? el("span", { className: "pill kb" }, "note") : null),
          el("div", { className: "list-sub" },
            `${doc.chunk_count} passages · ${Math.max(1, Math.round(doc.bytes / 1024))} KB · updated ${when(doc.updated_at)}`),
        ),
        el("button", {
          className: "btn sm danger",
          onclick: async () => {
            if (!confirm(`Remove ${doc.name} from the knowledge base?`)) return;
            await api(`/docs/${doc.id}`, { method: "DELETE" });
            toast(`${doc.name} removed.`);
            await loadDocs();
          },
        }, "Remove"),
      ),
    );
  }
}

// --- Saved calls ----------------------------------------------------------

async function renderCalls(main) {
  main.append(
    el("h1", {}, "Calls"),
    el("p", { className: "lede" }, "Every saved call, with its questions, its drafts, and the corrections you wrote on it."),
    el("div", { id: "callList", className: "card" }, el("div", { className: "empty" }, "Loading…")),
  );

  const calls = await api("/calls");
  const list = $("#callList");
  list.replaceChildren();

  if (!calls.length) {
    list.append(el("div", { className: "empty" }, "No saved calls yet. Ask a question, then wrap up."));
    return;
  }

  for (const call of calls) {
    list.append(
      el("div", { className: "list-row" },
        el("div", { className: "list-main" },
          el("div", { className: "list-title" },
            call.name, " ",
            call.gaps ? el("span", { className: "pill gap" }, `${call.gaps} gap${call.gaps === 1 ? "" : "s"}`) : null),
          el("div", { className: "list-sub" },
            `${call.customer || "unassigned"} · ${call.questions} question${call.questions === 1 ? "" : "s"} · ${when(call.saved_at)}`),
        ),
        el("div", { className: "row" },
          el("a", { className: "btn sm", href: `/api/calls/${call.id}/export`, target: "_blank" }, "Export"),
          el("button", { className: "btn sm", onclick: () => openCall(call.id) }, "Open"),
        ),
      ),
    );
  }
}

async function openCall(id) {
  const { session, entries } = await api(`/calls/${id}`);
  const main = $("#main");
  main.innerHTML = "";

  const sfdcOut = el("div", { className: "answer-body", style: "margin-top:12px" });
  const emailOut = el("div", { className: "answer-body", style: "margin-top:12px" });
  if (session.sfdc) sfdcOut.innerHTML = md(session.sfdc);
  if (session.email) emailOut.innerHTML = md(session.email);

  const run = async (what, out, button) => {
    button.disabled = true;
    const original = button.textContent;
    button.textContent = "Writing…";
    try {
      const data = await api(`/calls/${id}/${what}`, { method: "POST" });
      out.innerHTML = md(data.sfdc || data.email);
    } catch (err) {
      out.replaceChildren(el("div", { className: "error" }, err.message));
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  };

  const sfdcBtn = el("button", { className: "btn sm" }, session.sfdc ? "Rewrite" : "Draft");
  sfdcBtn.onclick = () => run("salesforce", sfdcOut, sfdcBtn);
  const emailBtn = el("button", { className: "btn sm" }, session.email ? "Rewrite" : "Draft");
  emailBtn.onclick = () => run("email", emailOut, emailBtn);

  const withCorrections = entries.filter((e) => e.correction).length;

  main.append(
    el("div", { className: "spread" },
      el("div", {},
        el("h1", {}, session.name),
        el("p", { className: "lede" },
          `${session.customer || "unassigned"} · ${entries.length} question${entries.length === 1 ? "" : "s"} · saved ${when(session.saved_at)}`),
      ),
      el("button", { className: "btn", onclick: () => go("calls") }, "Back"),
    ),
    el("div", { className: "card" },
      el("h2", {}, "Teach the knowledge base"),
      el("p", { className: "faint" },
        withCorrections
          ? `${withCorrections} answer${withCorrections === 1 ? " has" : "s have"} a correction written on it. Folding them in writes a knowledge note that the next call's search can find.`
          : "No corrections on this call. Mark an answer wrong and write the right one, and it can be folded back in here."),
      el("div", { className: "row", style: "margin-top:12px" },
        el("button", {
          className: "btn primary",
          disabled: !withCorrections,
          onclick: async (e) => {
            e.target.disabled = true;
            try {
              const r = await api(`/calls/${id}/teach`, { method: "POST" });
              toast(`${r.doc.name} added — ${r.taught} correction${r.taught === 1 ? "" : "s"}, ${r.chunks} passages.`);
            } catch (err) {
              toast(err.message, true);
              e.target.disabled = false;
            }
          },
        }, "Fold corrections into knowledge"),
        el("a", { className: "btn", href: `/api/calls/${id}/export?kind=teaching`, target: "_blank" }, "Teaching record"),
      ),
    ),
    el("div", { className: "card" },
      el("div", { className: "spread" }, el("h2", {}, "Salesforce entry"), sfdcBtn), sfdcOut),
    el("div", { className: "card" },
      el("div", { className: "spread" }, el("h2", {}, "Follow-up email"), emailBtn), emailOut),
    el("div", { className: "card" },
      el("h2", {}, "Questions asked"),
      ...entries.map((entry) => entryCard(entry)),
    ),
  );
}

// --- Gaps -----------------------------------------------------------------

async function renderGaps(main) {
  main.append(
    el("h1", {}, "Knowledge gaps"),
    el("p", { className: "lede" },
      "Questions your documents couldn't answer, and answers you marked wrong. This is the list of what to go and find out — each one you fix is a question Relay gets right next time."),
    el("div", { id: "gapList", className: "card" }, el("div", { className: "empty" }, "Loading…")),
  );

  const gaps = await api("/gaps");
  const list = $("#gapList");
  list.replaceChildren();

  if (!gaps.length) {
    list.append(el("div", { className: "empty" }, "No gaps recorded. Either the documents are covering everything, or there haven't been many calls yet."));
    return;
  }

  for (const gap of gaps) {
    const answer = el("div", { className: "log-a", hidden: true });
    answer.innerHTML = md(splitBlurb(gap.answer).body);

    const title = el("div", { className: "log-q" },
      `${gap.question} `,
      gap.grade === "wrong" ? el("span", { className: "pill wrong" }, "answered wrong") : el("span", { className: "pill gap" }, "not in docs"),
    );
    title.onclick = () => (answer.hidden = !answer.hidden);

    list.append(
      el("div", { className: "log-item" },
        title,
        el("div", { className: "list-sub" },
          `${gap.customer || "unassigned"} · ${gap.call_name} · ${when(gap.started_at)}`),
        answer,
        gap.correction
          ? el("div", { className: "log-a" }, el("strong", {}, "Correction on file: "), gap.correction)
          : null,
      ),
    );
  }
}

// --- Boot -----------------------------------------------------------------

async function boot() {
  try {
    const [live, customers] = await Promise.all([api("/live"), api("/customers")]);
    state.session = live.session;
    state.entries = live.entries;
    state.customers = customers;
  } catch {
    return;
  }
  go("ask");
}

(async function start() {
  const me = await fetch("/api/me").then((r) => r.json()).catch(() => ({}));
  if (!me.configured) {
    $("#loginError").textContent =
      "Relay has no passphrase set yet. Set RELAY_PASSWORD and SESSION_SECRET, then reload.";
    $("#loginError").hidden = false;
    showGate();
    return;
  }
  if (!me.signed_in) {
    showGate();
    return;
  }

  showApp();
  await boot();
  if (!me.has_gemini_key) toast("No Gemini API key is set — answers will fail until you add one.", true);
})();
