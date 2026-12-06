/**
 * index.ts — Relay's HTTP surface.
 *
 * Relay is the one piece of the Duo Sales Assistant that needs nothing from
 * the company: a rep asks a question mid-call, Relay searches their own
 * documents and knowledge notes, and Gemini answers from those passages
 * with the sources named. Everything else in the local app (pipeline,
 * calendar, Salesforce reads) needed permissions a rep doesn't have, so it
 * isn't here.
 */
import { Hono } from "hono";
import type { Env } from "./env";
import { nowISO, slug, uid } from "./env";
import { clearCookie, isSignedIn, mintCookie, sameSecret } from "./auth";
import { formatForPrompt } from "./chunk";
import * as docs from "./docs";
import * as calls from "./calls";
import { search } from "./retrieve";
import { generate, generateStream, MissingAPIKey, activeModel } from "./gemini";
import {
  FOLLOWUP_EMAIL_INSTRUCTIONS,
  SALESFORCE_INSTRUCTIONS,
  liveInstructions,
} from "./prompts";
import {
  formatProfile,
  formatSessionMarkdown,
  formatTeachingMarkdown,
  looksLikeAGap,
  looksPartlyCovered,
  nameFromQuestion,
  shortProfile,
} from "./markdown";

const app = new Hono<{ Bindings: Env }>();

const fail = (message: string, status = 400) => ({ error: message, status });

// --- Authentication -------------------------------------------------------
// Everything under /api except the login handshake requires the cookie.

app.use("/api/*", async (c, next) => {
  const open = ["/api/login", "/api/me"];
  if (open.includes(new URL(c.req.url).pathname)) return next();
  if (!(await isSignedIn(c.req.raw, c.env))) {
    return c.json({ error: "Not signed in." }, 401);
  }
  return next();
});

app.get("/api/me", async (c) => {
  const configured = Boolean(c.env.RELAY_PASSWORD && c.env.SESSION_SECRET);
  return c.json({
    signed_in: configured ? await isSignedIn(c.req.raw, c.env) : false,
    configured,
    has_gemini_key: Boolean((c.env.GEMINI_API_KEY || "").trim()),
    model: activeModel(c.env),
  });
});

app.post("/api/login", async (c) => {
  const { password } = await c.req.json<{ password?: string }>().catch(() => ({ password: "" }));
  if (!c.env.RELAY_PASSWORD || !c.env.SESSION_SECRET) {
    return c.json(
      fail("Relay has no passphrase set. Run: wrangler secret put RELAY_PASSWORD (and SESSION_SECRET).", 503),
      503,
    );
  }
  if (!password || !sameSecret(password, c.env.RELAY_PASSWORD)) {
    return c.json(fail("Wrong passphrase.", 401), 401);
  }
  c.header("Set-Cookie", await mintCookie(c.env));
  return c.json({ ok: true });
});

app.post("/api/logout", (c) => {
  c.header("Set-Cookie", clearCookie());
  return c.json({ ok: true });
});

// --- Knowledge ------------------------------------------------------------

app.get("/api/docs", async (c) => c.json(await docs.listDocuments(c.env)));

app.get("/api/docs/:id", async (c) => {
  const doc = await docs.getDocument(c.env, c.req.param("id"));
  if (!doc) return c.json(fail("Document not found.", 404), 404);
  return c.json(doc);
});

app.post("/api/docs", async (c) => {
  const body = await c.req.json<{ name?: string; body?: string; kind?: "doc" | "kb" }>();
  if (!body.name?.trim()) return c.json(fail("A name is required."), 400);
  if (!body.body?.trim()) return c.json(fail("There's no text to save."), 400);

  let name = body.name.trim();
  if (!/\.(md|txt)$/i.test(name)) name += ".md";

  const saved = await docs.saveDocument(c.env, {
    name,
    body: body.body,
    kind: body.kind ?? "kb",
    mime: "text/markdown",
  });
  return c.json(saved);
});

app.post("/api/docs/upload", async (c) => {
  const form = await c.req.formData();
  const file = form.get("file");
  const kind = (form.get("kind") as string) === "kb" ? "kb" : "doc";

  if (!(file instanceof File)) return c.json(fail("No file in the upload."), 400);

  const data = await file.arrayBuffer();
  const size = data.byteLength;

  let text: string;
  try {
    // A copy, because pdf.js takes ownership of the buffer it is handed and
    // detaches it — passing `data` itself would leave us with zero bytes to
    // store in R2 and a size of 0 on the document.
    text = await docs.extractText(file.name, file.type || "", data.slice(0));
  } catch (e) {
    return c.json(fail((e as Error).message), 400);
  }

  if (!text.trim()) {
    return c.json(
      fail(
        `"${file.name}" has no text layer Relay can read — it's probably a scan. ` +
          "Run it through OCR, or paste the text in as a knowledge note.",
      ),
      400,
    );
  }

  // Keep the original bytes: the extracted text is what gets searched, but a
  // better extractor later should be able to re-read the real file.
  let r2Key: string | null = null;
  if (c.env.FILES) {
    r2Key = `sources/${slug(file.name)}-${uid()}`;
    try {
      await c.env.FILES.put(r2Key, data, {
        httpMetadata: { contentType: file.type || "application/octet-stream" },
      });
    } catch {
      // The extracted text is what gets searched, so a failed archive of the
      // original is not a failed upload.
      r2Key = null;
    }
  }

  const saved = await docs.saveDocument(c.env, {
    name: file.name,
    body: text,
    kind,
    mime: file.type || "application/octet-stream",
    r2Key,
    bytes: size,
  });
  return c.json(saved);
});

app.delete("/api/docs/:id", async (c) => {
  const gone = await docs.deleteDocument(c.env, c.req.param("id"));
  if (!gone) return c.json(fail("Document not found.", 404), 404);
  return c.json({ ok: true });
});

app.post("/api/docs/reindex", async (c) => c.json(await docs.reindexAll(c.env)));

/** Search the knowledge base directly — no model, just the passages. */
app.get("/api/search", async (c) => {
  const q = c.req.query("q") ?? "";
  if (!q.trim()) return c.json([]);
  return c.json(await search(c.env, q, { topN: 12 }));
});

// --- The live call --------------------------------------------------------

app.get("/api/live", async (c) => {
  const session = await calls.currentSession(c.env);
  return c.json({ session, entries: await calls.getEntries(c.env, session.id) });
});

app.post("/api/live/new", async (c) => {
  const body = await c.req.json<{ customer?: string }>().catch(() => ({}) as { customer?: string });
  const session = await calls.createSession(c.env, body.customer ?? "");
  return c.json({ session, entries: [] });
});

app.patch("/api/live", async (c) => {
  const session = await calls.currentSession(c.env);
  const body = await c.req.json<{ customer?: string; name?: string; transcript?: string }>();
  return c.json({ session: await calls.patchSession(c.env, session.id, body) });
});

/**
 * Gather the passages and build the prompt for one live question.
 *
 * Documents and knowledge notes are searched separately and given to the
 * model as separate labelled blocks, because the prompt ranks the rep's own
 * documents above the knowledge base — merging them would lose that.
 */
async function buildAsk(env: Env, question: string, customer: string, depth: string) {
  const nDocs = { Brief: 4, Standard: 7, Deep: 10 }[depth] ?? 7;
  const nKb = { Brief: 2, Standard: 4, Deep: 6 }[depth] ?? 4;

  const [docHits, kbHits, profile] = await Promise.all([
    search(env, question, { kind: "doc", topN: nDocs }),
    search(env, question, { kind: "kb", topN: nKb }),
    calls.getCustomer(env, customer),
  ]);

  const parts = [
    `### QUESTION FROM THE CALL\n${question}`,
    `### CUSTOMER\n${shortProfile(profile ? { ...profile } : null)}`,
  ];
  if (docHits.length) {
    parts.push(`### PASSAGES FROM THE REP'S OWN DUO DOCUMENTS\n${formatForPrompt(docHits)}`);
  }
  if (kbHits.length) {
    parts.push(`### RELEVANT KNOWLEDGE BASE NOTES\n${formatForPrompt(kbHits)}`);
  }

  const sources = [...new Set([...docHits, ...kbHits].map((h) => h.source))].sort();
  return { prompt: parts.join("\n\n"), sources, docCount: docHits.length, kbCount: kbHits.length };
}

app.post("/api/live/ask", async (c) => {
  const body = await c.req.json<{
    question?: string;
    customer?: string;
    depth?: string;
    use_web?: boolean;
    stream?: boolean;
  }>();

  const question = (body.question ?? "").trim();
  if (!question) return c.json(fail("There's no question to answer."), 400);

  const depth = body.depth ?? "Standard";
  const customer = body.customer ?? "";
  const session = await calls.currentSession(c.env);

  // Name the call after its first question, as the local app did.
  const existing = await calls.getEntries(c.env, session.id);
  if (!existing.length) {
    await calls.patchSession(c.env, session.id, {
      name: nameFromQuestion(question),
      customer,
    });
  } else if (customer && customer !== session.customer) {
    await calls.patchSession(c.env, session.id, { customer });
  }

  let ask;
  try {
    ask = await buildAsk(c.env, question, customer, depth);
  } catch (e) {
    return c.json(fail(`Couldn't search your documents: ${(e as Error).message}`, 500), 500);
  }

  const options = {
    system: liveInstructions(depth),
    prompt: ask.prompt,
    temperature: 0.2,
    useWeb: Boolean(body.use_web),
  };

  // Non-streaming path: used by anything that wants one JSON answer.
  if (!body.stream) {
    let answer: string;
    try {
      answer = await generate(c.env, options);
    } catch (e) {
      const status = e instanceof MissingAPIKey ? 400 : 500;
      return c.json(fail((e as Error).message, status), status);
    }
    if (!answer) answer = "No answer came back — try rephrasing the question.";

    const isGap = looksLikeAGap(answer);
    const entry = await calls.addEntry(c.env, session.id, {
      question, answer, sources: ask.sources, isGap,
      isPartial: looksPartlyCovered(answer),
    });
    return c.json({
      entry,
      session: await calls.getSession(c.env, session.id),
      sources: ask.sources,
      is_gap: isGap,
      web_used: Boolean(body.use_web),
    });
  }

  // Streaming path. Mid-call the first sentence is worth more than the whole
  // answer six seconds later, so the answer is sent as it's written and the
  // finished entry is saved and sent as the last event.
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) =>
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));

      let collected = "";
      try {
        send("sources", { sources: ask.sources, docs: ask.docCount, kb: ask.kbCount });
        for await (const piece of generateStream(c.env, options)) {
          collected += piece;
          send("delta", { text: piece });
        }
        const answer = collected.trim() || "No answer came back — try rephrasing the question.";
        const isGap = looksLikeAGap(answer);
        const entry = await calls.addEntry(c.env, session.id, {
          question, answer, sources: ask.sources, isGap,
          isPartial: looksPartlyCovered(answer),
        });
        send("done", { entry, is_gap: isGap, sources: ask.sources });
      } catch (e) {
        send("failed", { error: (e as Error).message });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
});

app.post("/api/entries/:id/grade", async (c) => {
  const body = await c.req.json<{ grade?: string | null; correction?: string }>();
  const entry = await calls.gradeEntry(c.env, c.req.param("id"), body);
  if (!entry) return c.json(fail("Answer not found.", 404), 404);
  return c.json(entry);
});

// --- Wrapping up ----------------------------------------------------------

/** Material the Salesforce and email prompts are written from. */
async function callMaterial(env: Env, sessionId: string) {
  const session = await calls.getSession(env, sessionId);
  if (!session) throw new Error("Call not found.");
  const entries = await calls.getEntries(env, sessionId);
  const profile = await calls.getCustomer(env, session.customer);
  const history = await calls.priorCalls(env, session.customer, sessionId);
  return {
    session,
    entries,
    markdown: formatSessionMarkdown(session, entries, session.customer),
    profileText: formatProfile(profile ? { ...profile } : null, history),
  };
}

async function writeSalesforce(env: Env, sessionId: string) {
  const { markdown, profileText } = await callMaterial(env, sessionId);
  const text = await generate(env, {
    system: SALESFORCE_INSTRUCTIONS,
    prompt: `### CUSTOMER\n${profileText}\n\n### CALL MATERIAL\n${markdown}`,
    temperature: 0.2,
  });
  const sfdc = text || "Nothing came back — try again.";
  await calls.patchSession(env, sessionId, { sfdc });
  return sfdc;
}

async function writeEmail(env: Env, sessionId: string) {
  const { markdown, profileText } = await callMaterial(env, sessionId);
  const text = await generate(env, {
    system: FOLLOWUP_EMAIL_INSTRUCTIONS,
    prompt: `### CUSTOMER\n${profileText}\n\n### THE CALL\n${markdown}`,
    temperature: 0.4,
  });
  const email = text || "Nothing came back — try again.";
  await calls.patchSession(env, sessionId, { email });
  return email;
}

const wrapError = (e: unknown) =>
  e instanceof MissingAPIKey ? 400 : 500;

app.post("/api/live/transcript", async (c) => {
  const session = await calls.currentSession(c.env);
  const body = await c.req.json<{ transcript?: string }>();
  await calls.patchSession(c.env, session.id, { transcript: body.transcript ?? "" });
  return c.json({ ok: true });
});

app.post("/api/live/salesforce", async (c) => {
  const session = await calls.currentSession(c.env);
  try {
    return c.json({ sfdc: await writeSalesforce(c.env, session.id) });
  } catch (e) {
    return c.json(fail((e as Error).message, wrapError(e)), wrapError(e));
  }
});

app.post("/api/live/email", async (c) => {
  const session = await calls.currentSession(c.env);
  try {
    return c.json({ email: await writeEmail(c.env, session.id) });
  } catch (e) {
    return c.json(fail((e as Error).message, wrapError(e)), wrapError(e));
  }
});

/**
 * Save the call: it stops being the live call, and both write-ups are
 * stored in R2 so a call still produces real markdown files.
 */
app.post("/api/live/save", async (c) => {
  const session = await calls.currentSession(c.env);
  const entries = await calls.getEntries(c.env, session.id);
  if (!entries.length) return c.json(fail("Nothing to save — no questions were asked."), 400);

  const body = await c.req.json<{ customer?: string }>().catch(() => ({}) as { customer?: string });
  const customer = (body.customer || session.customer || "").trim();
  if (customer && customer !== session.customer) {
    await calls.patchSession(c.env, session.id, { customer });
  }

  const saved = (await calls.patchSession(c.env, session.id, {
    status: "saved",
    customer: customer || session.customer,
  }))!;
  await c.env.DB
    .prepare(`UPDATE sessions SET saved_at = ?2 WHERE id = ?1`)
    .bind(saved.id, nowISO())
    .run();

  const priorCount = (await calls.listSavedCalls(c.env, { customer })).length;
  const callMd = formatSessionMarkdown(saved, entries, customer);
  const teachMd = formatTeachingMarkdown(saved, entries, customer, priorCount || 1);

  const stamp = new Date().toISOString().slice(0, 10);
  const base = `${stamp}-${slug(customer) || "unassigned"}-${slug(saved.name)}`;
  const keys = { call: `calls/${base}.md`, teaching: `teaching/${base}.md` };
  if (c.env.FILES) {
    try {
      await c.env.FILES.put(keys.call, callMd, { httpMetadata: { contentType: "text/markdown" } });
      await c.env.FILES.put(keys.teaching, teachMd, { httpMetadata: { contentType: "text/markdown" } });
    } catch {
      // No archive written. The call is still in D1 and still exportable
      // from /api/calls/:id/export.
    }
  }

  const gaps = entries.filter((e) => e.is_gap).length;
  const corrections = entries.filter((e) => e.grade === "wrong" && e.correction).length;

  return c.json({
    session: saved,
    questions: entries.length,
    gaps,
    corrections,
    files: keys,
    next_session: await calls.createSession(c.env, customer),
  });
});

// --- Saved calls ----------------------------------------------------------

app.get("/api/calls", async (c) =>
  c.json(
    await calls.listSavedCalls(c.env, {
      customer: c.req.query("customer") || undefined,
      limit: Number(c.req.query("limit") ?? 50),
    }),
  ),
);

app.get("/api/calls/:id", async (c) => {
  const session = await calls.getSession(c.env, c.req.param("id"));
  if (!session) return c.json(fail("Call not found.", 404), 404);
  const entries = await calls.getEntries(c.env, session.id);
  return c.json({
    session,
    entries,
    markdown: formatSessionMarkdown(session, entries, session.customer),
  });
});

app.get("/api/calls/:id/export", async (c) => {
  const session = await calls.getSession(c.env, c.req.param("id"));
  if (!session) return c.json(fail("Call not found.", 404), 404);
  const entries = await calls.getEntries(c.env, session.id);
  const which = c.req.query("kind") === "teaching" ? "teaching" : "call";
  const text =
    which === "teaching"
      ? formatTeachingMarkdown(session, entries, session.customer, 1)
      : formatSessionMarkdown(session, entries, session.customer);
  return new Response(text, {
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="${slug(session.name)}-${which}.md"`,
    },
  });
});

app.post("/api/calls/:id/salesforce", async (c) => {
  try {
    return c.json({ sfdc: await writeSalesforce(c.env, c.req.param("id")) });
  } catch (e) {
    return c.json(fail((e as Error).message, wrapError(e)), wrapError(e));
  }
});

app.post("/api/calls/:id/email", async (c) => {
  try {
    return c.json({ email: await writeEmail(c.env, c.req.param("id")) });
  } catch (e) {
    return c.json(fail((e as Error).message, wrapError(e)), wrapError(e));
  }
});

/**
 * Turn this call's corrections into a knowledge note.
 *
 * This is the loop that makes Relay get better: an answer the rep marked
 * wrong, plus what the right answer was, becomes a searchable note that the
 * next call's retrieval can find. It's deliberately an explicit action —
 * auto-feeding every call back in would fill the corpus with unreviewed
 * text and quietly degrade the answers.
 */
app.post("/api/calls/:id/teach", async (c) => {
  const session = await calls.getSession(c.env, c.req.param("id"));
  if (!session) return c.json(fail("Call not found.", 404), 404);

  const entries = await calls.getEntries(c.env, session.id);
  const teachable = entries.filter((e) => e.correction.trim());
  if (!teachable.length) {
    return c.json(
      fail("Nothing to teach from this call — no answer has a correction written on it."),
      400,
    );
  }

  const lines = [
    `# Corrections from ${session.customer || "a call"} — ${session.name}`,
    "",
    `Written from a call on ${(session.saved_at || session.started_at).slice(0, 10)}. ` +
      "Each entry is what Relay said, and what the rep corrected it to.",
    "",
  ];
  for (const e of teachable) {
    lines.push(
      `## ${e.question}`,
      "",
      `**Correct answer:** ${e.correction}`,
      "",
      ...(e.grade === "wrong" ? [`*Relay previously answered:* ${e.answer}`, ""] : []),
      "---",
      "",
    );
  }

  const saved = await docs.saveDocument(c.env, {
    name: `corrections-${slug(session.customer) || "general"}-${slug(session.name)}.md`,
    body: lines.join("\n"),
    kind: "kb",
  });
  return c.json({ ...saved, taught: teachable.length });
});

app.delete("/api/calls/:id", async (c) => {
  await calls.deleteSession(c.env, c.req.param("id"));
  return c.json({ ok: true });
});

// --- Customers, gaps, stats ----------------------------------------------

app.get("/api/customers", async (c) => c.json(await calls.listCustomers(c.env)));

app.post("/api/customers", async (c) => {
  const body = await c.req.json<{ name?: string }>();
  if (!body.name?.trim()) return c.json(fail("A customer needs a name."), 400);
  return c.json(await calls.saveCustomer(c.env, body as { name: string }));
});

app.get("/api/customers/:name", async (c) => {
  const customer = await calls.getCustomer(c.env, decodeURIComponent(c.req.param("name")));
  if (!customer) return c.json(fail("Customer not found.", 404), 404);
  return c.json({
    customer,
    calls: await calls.listSavedCalls(c.env, { customer: customer.name }),
  });
});

app.get("/api/gaps", async (c) => c.json(await calls.knowledgeGaps(c.env)));

app.get("/api/stats", async (c) => c.json(await calls.stats(c.env)));

app.onError((err, c) => {
  console.error(err);
  const status = err instanceof MissingAPIKey ? 400 : 500;
  return c.json(fail(err.message || "Something went wrong.", status), status);
});

// Anything that isn't /api/* is a static asset or the app shell.
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
