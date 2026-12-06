/**
 * calls.ts — call sessions and the questions asked during them.
 *
 * The local app kept the running call in a module-level dict, which worked
 * because it was one rep on one laptop. A Worker has no memory between
 * requests, so the live call lives in D1 from its first question: open the
 * same URL on a phone mid-call and it's the same call.
 */
import type { Env } from "./env";
import { nowISO, uid } from "./env";
import type { Entry, Session } from "./markdown";

export interface Customer {
  name: string;
  industry: string;
  deal_stage: string;
  pain_points: string;
  notes: string;
  updated_at: string;
}

function hhmmNow(): string {
  return new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

export async function createSession(env: Env, customer = ""): Promise<Session> {
  const id = uid("call_");
  await env.DB
    .prepare(
      `INSERT INTO sessions (id, name, customer, status, started_at)
       VALUES (?1, 'New call', ?2, 'live', ?3)`,
    )
    .bind(id, customer, nowISO())
    .run();
  return (await getSession(env, id))!;
}

export async function getSession(env: Env, id: string): Promise<Session | null> {
  return env.DB.prepare(`SELECT * FROM sessions WHERE id = ?1`).bind(id).first<Session>();
}

/** The call in progress, or a fresh one. Only ever one live call at a time. */
export async function currentSession(env: Env): Promise<Session> {
  const live = await env.DB
    .prepare(`SELECT * FROM sessions WHERE status = 'live' ORDER BY started_at DESC LIMIT 1`)
    .first<Session>();
  return live ?? (await createSession(env));
}

export async function getEntries(env: Env, sessionId: string): Promise<Entry[]> {
  const { results } = await env.DB
    .prepare(`SELECT * FROM entries WHERE session_id = ?1 ORDER BY ord`)
    .bind(sessionId)
    .all<Omit<Entry, "sources"> & { sources: string }>();
  return (results ?? []).map((r) => ({ ...r, sources: safeJson(r.sources) }));
}

function safeJson(text: string): string[] {
  try {
    const parsed = JSON.parse(text || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function addEntry(
  env: Env,
  sessionId: string,
  input: {
    question: string;
    answer: string;
    sources: string[];
    isGap: boolean;
    isPartial: boolean;
  },
): Promise<Entry> {
  const row = await env.DB
    .prepare(`SELECT COALESCE(MAX(ord), -1) AS maxOrd FROM entries WHERE session_id = ?1`)
    .bind(sessionId)
    .first<{ maxOrd: number }>();
  const ord = (row?.maxOrd ?? -1) + 1;
  const id = uid("q_");

  await env.DB
    .prepare(
      `INSERT INTO entries (id, session_id, ord, asked_at, question, answer, sources, is_gap, is_partial)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
    )
    .bind(
      id, sessionId, ord, hhmmNow(),
      input.question, input.answer,
      JSON.stringify(input.sources), input.isGap ? 1 : 0, input.isPartial ? 1 : 0,
    )
    .run();

  return (await env.DB
    .prepare(`SELECT * FROM entries WHERE id = ?1`)
    .bind(id)
    .first<Omit<Entry, "sources"> & { sources: string }>()
    .then((r) => (r ? { ...r, sources: safeJson(r.sources) } : null)))!;
}

export async function gradeEntry(
  env: Env,
  entryId: string,
  patch: { grade?: string | null; correction?: string },
): Promise<Entry | null> {
  if (patch.grade !== undefined) {
    await env.DB
      .prepare(`UPDATE entries SET grade = ?2 WHERE id = ?1`)
      .bind(entryId, patch.grade)
      .run();
  }
  if (patch.correction !== undefined) {
    await env.DB
      .prepare(`UPDATE entries SET correction = ?2 WHERE id = ?1`)
      .bind(entryId, patch.correction)
      .run();
  }
  const row = await env.DB
    .prepare(`SELECT * FROM entries WHERE id = ?1`)
    .bind(entryId)
    .first<Omit<Entry, "sources"> & { sources: string }>();
  return row ? { ...row, sources: safeJson(row.sources) } : null;
}

export async function patchSession(
  env: Env,
  id: string,
  patch: Partial<Pick<Session, "name" | "customer" | "transcript" | "sfdc" | "email" | "status">>,
): Promise<Session | null> {
  const fields = Object.entries(patch).filter(([, v]) => v !== undefined);
  if (!fields.length) return getSession(env, id);

  const set = fields.map(([k], i) => `${k} = ?${i + 2}`).join(", ");
  await env.DB
    .prepare(`UPDATE sessions SET ${set} WHERE id = ?1`)
    .bind(id, ...fields.map(([, v]) => v))
    .run();
  return getSession(env, id);
}

export async function listSavedCalls(
  env: Env,
  opts: { customer?: string; limit?: number } = {},
): Promise<(Session & { questions: number; gaps: number })[]> {
  const limit = opts.limit ?? 50;
  const sql = `
    SELECT s.*,
           (SELECT COUNT(*) FROM entries e WHERE e.session_id = s.id) AS questions,
           (SELECT COUNT(*) FROM entries e WHERE e.session_id = s.id AND e.is_gap = 1) AS gaps
    FROM sessions s
    WHERE s.status = 'saved' ${opts.customer ? "AND s.customer = ?2" : ""}
    ORDER BY s.saved_at DESC
    LIMIT ?1`;
  const stmt = opts.customer
    ? env.DB.prepare(sql).bind(limit, opts.customer)
    : env.DB.prepare(sql).bind(limit);
  const { results } = await stmt.all<Session & { questions: number; gaps: number }>();
  return results ?? [];
}

export async function deleteSession(env: Env, id: string): Promise<void> {
  await env.DB.prepare(`DELETE FROM entries WHERE session_id = ?1`).bind(id).run();
  await env.DB.prepare(`DELETE FROM sessions WHERE id = ?1`).bind(id).run();
}

// ---------------------------------------------------------------------------
// Customers. Typed in by the rep — Relay has no CRM access by design.
// ---------------------------------------------------------------------------

export async function listCustomers(env: Env): Promise<(Customer & { calls: number })[]> {
  const { results } = await env.DB
    .prepare(
      `SELECT c.*,
              (SELECT COUNT(*) FROM sessions s
                WHERE s.customer = c.name AND s.status = 'saved') AS calls
       FROM customers c ORDER BY c.name`,
    )
    .all<Customer & { calls: number }>();
  return results ?? [];
}

export async function getCustomer(env: Env, name: string): Promise<Customer | null> {
  if (!name) return null;
  return env.DB.prepare(`SELECT * FROM customers WHERE name = ?1`).bind(name).first<Customer>();
}

export async function saveCustomer(env: Env, input: Partial<Customer> & { name: string }) {
  const name = input.name.trim();
  if (!name) throw new Error("A customer needs a name.");
  await env.DB
    .prepare(
      `INSERT INTO customers (name, industry, deal_stage, pain_points, notes, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(name) DO UPDATE SET
         industry=excluded.industry, deal_stage=excluded.deal_stage,
         pain_points=excluded.pain_points, notes=excluded.notes,
         updated_at=excluded.updated_at`,
    )
    .bind(
      name, input.industry ?? "", input.deal_stage ?? "",
      input.pain_points ?? "", input.notes ?? "", nowISO(),
    )
    .run();
  return getCustomer(env, name);
}

/** Earlier saved calls for a customer, for the continuity block in prompts. */
export async function priorCalls(env: Env, customer: string, exclude?: string) {
  if (!customer) return [];
  const { results } = await env.DB
    .prepare(
      `SELECT id, name, saved_at, sfdc FROM sessions
       WHERE customer = ?1 AND status = 'saved' AND id != ?2
       ORDER BY saved_at ASC`,
    )
    .bind(customer, exclude ?? "")
    .all<{ id: string; name: string; saved_at: string; sfdc: string }>();
  return (results ?? []).map((r) => ({
    date: (r.saved_at || "").slice(0, 10),
    output: r.sfdc || r.name,
  }));
}

// ---------------------------------------------------------------------------
// Knowledge gaps — questions the documents could not answer. This is the
// list that tells the rep what to go and learn, which is the whole point of
// grading answers in the first place.
// ---------------------------------------------------------------------------

export async function knowledgeGaps(env: Env, limit = 40) {
  const { results } = await env.DB
    .prepare(
      `SELECT e.question, e.answer, e.correction, e.grade, e.asked_at,
              s.customer, s.name AS call_name, s.id AS session_id, s.started_at
       FROM entries e
       JOIN sessions s ON s.id = e.session_id
       WHERE e.is_gap = 1 OR e.grade = 'wrong'
       ORDER BY s.started_at DESC
       LIMIT ?1`,
    )
    .bind(limit)
    .all();
  return results ?? [];
}

export async function stats(env: Env) {
  const one = async (sql: string) =>
    ((await env.DB.prepare(sql).first<{ n: number }>())?.n ?? 0);
  return {
    documents: await one(`SELECT COUNT(*) AS n FROM documents`),
    chunks: await one(`SELECT COUNT(*) AS n FROM chunks`),
    calls: await one(`SELECT COUNT(*) AS n FROM sessions WHERE status='saved'`),
    questions: await one(`SELECT COUNT(*) AS n FROM entries`),
    gaps: await one(`SELECT COUNT(*) AS n FROM entries WHERE is_gap=1`),
    partial: await one(`SELECT COUNT(*) AS n FROM entries WHERE is_partial=1`),
    wrong: await one(`SELECT COUNT(*) AS n FROM entries WHERE grade='wrong'`),
    good: await one(`SELECT COUNT(*) AS n FROM entries WHERE grade='good'`),
  };
}
