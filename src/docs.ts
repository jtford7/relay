/**
 * docs.ts — the knowledge base: getting text in, chunking it, and keeping
 * the keyword index and the vector index in step with it.
 *
 * One rule runs through this file: D1 is the source of truth and Vectorize
 * is a derived index. Every write deletes the old chunks and their vectors
 * before inserting new ones, so a re-upload can never leave stale passages
 * being cited on a call.
 */
import type { Env } from "./env";
import { nowISO, uid } from "./env";
import { splitIntoChunks } from "./chunk";
import { embed } from "./retrieve";

export interface DocRow {
  id: string;
  name: string;
  kind: string;
  mime: string;
  bytes: number;
  chunk_count: number;
  created_at: string;
  updated_at: string;
}

const EMBED_BATCH = 50;     // bge handles up to 100; 50 keeps requests small
const VECTOR_BATCH = 500;   // Vectorize upsert ceiling

export async function listDocuments(env: Env): Promise<DocRow[]> {
  const { results } = await env.DB
    .prepare(
      `SELECT id, name, kind, mime, bytes, chunk_count, created_at, updated_at
       FROM documents ORDER BY kind, name`,
    )
    .all<DocRow>();
  return results ?? [];
}

export async function getDocument(env: Env, id: string) {
  return env.DB
    .prepare(`SELECT * FROM documents WHERE id = ?1`)
    .bind(id)
    .first<DocRow & { body: string; r2_key: string | null }>();
}

/** Drop a document's chunks from both indexes. Safe to call when there are none. */
async function clearChunks(env: Env, docId: string): Promise<void> {
  const { results } = await env.DB
    .prepare(`SELECT id FROM chunks WHERE doc_id = ?1`)
    .bind(docId)
    .all<{ id: number }>();
  const ids = (results ?? []).map((r) => String(r.id));

  await env.DB.prepare(`DELETE FROM chunks WHERE doc_id = ?1`).bind(docId).run();

  if (ids.length) {
    try {
      for (let i = 0; i < ids.length; i += VECTOR_BATCH) {
        await env.VECTORIZE.deleteByIds(ids.slice(i, i + VECTOR_BATCH));
      }
    } catch {
      // No index yet, or it's mid-creation. The keyword half still works and
      // the next re-index will reconcile; better than refusing the upload.
    }
  }
}

async function indexChunks(
  env: Env,
  doc: { id: string; name: string; kind: string },
  texts: string[],
): Promise<number> {
  if (!texts.length) return 0;

  // RETURNING gives us the autoincrement ids, which are also the FTS rowids
  // and the Vectorize vector ids — one number identifies a chunk everywhere.
  const inserts = texts.map((text, i) =>
    env.DB
      .prepare(
        `INSERT INTO chunks (doc_id, source, kind, ord, text)
         VALUES (?1, ?2, ?3, ?4, ?5) RETURNING id`,
      )
      .bind(doc.id, doc.name, doc.kind, i, text),
  );

  const ids: number[] = [];
  for (let i = 0; i < inserts.length; i += 20) {
    const batch = await env.DB.batch<{ id: number }>(inserts.slice(i, i + 20));
    for (const res of batch) for (const row of res.results ?? []) ids.push(row.id);
  }

  try {
    const vectors: VectorizeVector[] = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
      const slice = texts.slice(i, i + EMBED_BATCH);
      const values = await embed(env, slice);
      values.forEach((v, j) => {
        const id = ids[i + j];
        if (id !== undefined) {
          vectors.push({
            id: String(id),
            values: v,
            metadata: { doc_id: doc.id, source: doc.name, kind: doc.kind },
          });
        }
      });
    }
    for (let i = 0; i < vectors.length; i += VECTOR_BATCH) {
      await env.VECTORIZE.upsert(vectors.slice(i, i + VECTOR_BATCH));
    }
  } catch (e) {
    // Embedding failed (no index, AI unavailable, quota). The document is
    // still searchable by keyword — retrieval degrades, it doesn't break.
    console.warn("vector indexing skipped:", (e as Error).message);
  }

  return ids.length;
}

/**
 * Create or replace a document by name, and reindex it.
 *
 * Upsert-by-name is deliberate: re-uploading a revised battle card should
 * replace the old one, not leave both versions competing to be cited.
 */
export async function saveDocument(
  env: Env,
  input: {
    name: string;
    body: string;
    kind?: "doc" | "kb";
    mime?: string;
    r2Key?: string | null;
    bytes?: number;
  },
): Promise<{ doc: DocRow; chunks: number }> {
  const name = input.name.trim();
  if (!name) throw new Error("A document needs a name.");

  const kind = input.kind ?? "doc";
  const mime = input.mime ?? "text/markdown";
  const body = input.body ?? "";
  const stamp = nowISO();

  const existing = await env.DB
    .prepare(`SELECT id, created_at, r2_key FROM documents WHERE name = ?1`)
    .bind(name)
    .first<{ id: string; created_at: string; r2_key: string | null }>();

  const id = existing?.id ?? uid("doc_");
  const r2Key = input.r2Key ?? existing?.r2_key ?? null;
  const bytes = input.bytes ?? new TextEncoder().encode(body).length;

  if (existing) {
    await clearChunks(env, id);
    await env.DB
      .prepare(
        `UPDATE documents SET kind=?2, mime=?3, body=?4, r2_key=?5, bytes=?6, updated_at=?7
         WHERE id=?1`,
      )
      .bind(id, kind, mime, body, r2Key, bytes, stamp)
      .run();
  } else {
    await env.DB
      .prepare(
        `INSERT INTO documents (id, name, kind, mime, body, r2_key, bytes, chunk_count, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?8)`,
      )
      .bind(id, name, kind, mime, body, r2Key, bytes, stamp)
      .run();
  }

  const texts = splitIntoChunks(body);
  const count = await indexChunks(env, { id, name, kind }, texts);

  await env.DB
    .prepare(`UPDATE documents SET chunk_count = ?2 WHERE id = ?1`)
    .bind(id, count)
    .run();

  const doc = (await env.DB
    .prepare(
      `SELECT id, name, kind, mime, bytes, chunk_count, created_at, updated_at
       FROM documents WHERE id = ?1`,
    )
    .bind(id)
    .first<DocRow>())!;

  return { doc, chunks: count };
}

export async function deleteDocument(env: Env, id: string): Promise<boolean> {
  const doc = await getDocument(env, id);
  if (!doc) return false;

  await clearChunks(env, id);
  await env.DB.prepare(`DELETE FROM documents WHERE id = ?1`).bind(id).run();
  if (doc.r2_key && env.FILES) {
    try {
      await env.FILES.delete(doc.r2_key);
    } catch {
      // An orphaned object in R2 costs a fraction of a cent; a failed delete
      // shouldn't stop the document leaving the knowledge base.
    }
  }
  return true;
}

/** Rebuild every chunk and vector from the stored document bodies. */
export async function reindexAll(env: Env): Promise<{ documents: number; chunks: number }> {
  const docs = await listDocuments(env);
  let chunks = 0;
  for (const d of docs) {
    const full = await getDocument(env, d.id);
    if (!full) continue;
    await clearChunks(env, d.id);
    const texts = splitIntoChunks(full.body);
    const count = await indexChunks(env, { id: d.id, name: d.name, kind: d.kind }, texts);
    await env.DB.prepare(`UPDATE documents SET chunk_count=?2 WHERE id=?1`).bind(d.id, count).run();
    chunks += count;
  }
  return { documents: docs.length, chunks };
}

/**
 * Pull plain text out of an uploaded file.
 *
 * .md/.txt are read as-is. PDFs go through unpdf, which runs in a Worker.
 * A scanned PDF with no text layer comes back empty — the caller tells the
 * rep rather than silently storing nothing, because an empty document that
 * looks uploaded is worse than a rejected one.
 */
export async function extractText(name: string, mime: string, data: ArrayBuffer): Promise<string> {
  const lower = name.toLowerCase();

  if (lower.endsWith(".pdf") || mime === "application/pdf") {
    const { extractText: pdfText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(new Uint8Array(data));
    const { text } = await pdfText(pdf, { mergePages: true });
    return typeof text === "string" ? text : (text as string[]).join("\n");
  }

  if (lower.endsWith(".md") || lower.endsWith(".txt") || mime.startsWith("text/")) {
    return new TextDecoder().decode(data);
  }

  throw new Error(
    `Relay can read .md, .txt and .pdf. "${name}" isn't one of those — ` +
      "paste its text in as a knowledge note instead.",
  );
}
