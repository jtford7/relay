/**
 * retrieve.ts — hybrid retrieval: BM25 keyword search and vector search,
 * merged with Reciprocal Rank Fusion.
 *
 * Why both. The local app's keyword ranker is exact and explainable — ask
 * about "Trusted Endpoints" and you get the passage that says Trusted
 * Endpoints. It misses paraphrases: "how much does it cost" never matches a
 * passage that says "pricing". Embeddings catch the paraphrase but will
 * happily return something vaguely on-topic when the exact passage exists.
 * Running both and fusing the two rankings keeps the exact hit at the top
 * while still surfacing the paraphrase match.
 *
 * RRF is used instead of mixing the raw scores because BM25 and cosine
 * similarity aren't on a comparable scale — rank position is the only thing
 * the two lists agree on.
 */
import type { Env } from "./env";

export interface Hit {
  id: number;
  source: string;
  kind: string;
  text: string;
}

const RRF_K = 60;

// Same stopword list as documents.py, so a question reduces to the same terms.
const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "but", "if", "then", "of", "to", "in", "on",
  "for", "with", "is", "are", "was", "were", "be", "been", "it", "this",
  "that", "these", "those", "as", "at", "by", "from", "we", "our", "you",
  "your", "they", "their", "how", "what", "when", "which", "does", "do",
  "can", "will", "would", "should", "there", "about", "into", "than",
]);

export function keywords(text: string): string[] {
  const words = (text.toLowerCase().match(/[a-z0-9][a-z0-9-]+/g) || []);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of words) {
    if (w.length <= 2 || STOPWORDS.has(w) || seen.has(w)) continue;
    seen.add(w);
    out.push(w);
  }
  return out;
}

/**
 * Turn a spoken question into an FTS5 MATCH expression. Every term is
 * double-quoted so FTS5 treats it as a bare string rather than one of its
 * operators (NEAR, OR, ^, *) — a question containing "AND" or a hyphen
 * would otherwise be a syntax error mid-call.
 */
function ftsQuery(question: string): string | null {
  const terms = keywords(question);
  if (!terms.length) return null;
  return terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
}

async function keywordSearch(env: Env, question: string, kind: string | null, limit: number): Promise<Hit[]> {
  const match = ftsQuery(question);
  if (!match) return [];

  const sql = `
    SELECT c.id, c.source, c.kind, c.text
    FROM chunks_fts f
    JOIN chunks c ON c.id = f.rowid
    WHERE chunks_fts MATCH ?1
      ${kind ? "AND c.kind = ?3" : ""}
    ORDER BY bm25(chunks_fts) ASC
    LIMIT ?2`;

  const stmt = kind
    ? env.DB.prepare(sql).bind(match, limit, kind)
    : env.DB.prepare(sql).bind(match, limit);

  try {
    const { results } = await stmt.all<Hit>();
    return results ?? [];
  } catch {
    // A malformed MATCH shouldn't take the answer down with it.
    return [];
  }
}

export async function embed(env: Env, texts: string[]): Promise<number[][]> {
  if (!texts.length) return [];
  const res = (await env.AI.run(env.EMBED_MODEL as never, { text: texts } as never)) as unknown as {
    data: number[][];
  };
  return res.data;
}

async function vectorSearch(env: Env, question: string, kind: string | null, limit: number): Promise<Hit[]> {
  try {
    const [vector] = await embed(env, [question]);
    if (!vector) return [];

    // Over-fetch, then filter by kind in JS: it keeps the Vectorize index
    // free of a metadata index we'd have to create and backfill.
    const matches = await env.VECTORIZE.query(vector, {
      topK: Math.min(limit * 4, 50),
      returnMetadata: "none",
    });

    const ids = matches.matches.map((m) => Number(m.id)).filter(Number.isFinite);
    if (!ids.length) return [];

    const placeholders = ids.map(() => "?").join(",");
    const { results } = await env.DB
      .prepare(`SELECT id, source, kind, text FROM chunks WHERE id IN (${placeholders})`)
      .bind(...ids)
      .all<Hit>();

    // Restore Vectorize's ordering, which the IN query does not preserve.
    const byId = new Map((results ?? []).map((r) => [r.id, r]));
    const ordered: Hit[] = [];
    for (const id of ids) {
      const hit = byId.get(id);
      if (hit && (!kind || hit.kind === kind)) ordered.push(hit);
      if (ordered.length >= limit) break;
    }
    return ordered;
  } catch {
    // No Vectorize index yet, or Workers AI unavailable: degrade to keyword
    // only rather than failing the question.
    return [];
  }
}

/** Hybrid search over one slice of the corpus ('doc', 'kb', or everything). */
export async function search(
  env: Env,
  question: string,
  opts: { kind?: "doc" | "kb" | null; topN?: number } = {},
): Promise<Hit[]> {
  const kind = opts.kind ?? null;
  const topN = opts.topN ?? 6;
  if (!question.trim()) return [];

  const [kw, vec] = await Promise.all([
    keywordSearch(env, question, kind, topN * 2),
    vectorSearch(env, question, kind, topN * 2),
  ]);

  const scores = new Map<number, { hit: Hit; score: number }>();
  const fuse = (list: Hit[], weight: number) => {
    list.forEach((hit, i) => {
      const prev = scores.get(hit.id);
      const add = weight / (RRF_K + i + 1);
      if (prev) prev.score += add;
      else scores.set(hit.id, { hit, score: add });
    });
  };

  // Keyword is weighted a little higher: in a sales call the exact feature
  // name is usually what was asked, and a near-miss paraphrase read aloud
  // to a customer is worse than no answer.
  fuse(kw, 1.2);
  fuse(vec, 1.0);

  return [...scores.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, topN)
    .map((s) => s.hit);
}
