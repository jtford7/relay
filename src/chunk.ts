/**
 * chunk.ts — a direct port of the chunker in documents.py.
 *
 * Same chunk size, same overlap, same "don't cut mid-sentence" backtracking,
 * so passages Relay cites look like the ones the local app cited. The
 * keyword ranking that used to live here now runs in SQLite (FTS5/BM25),
 * which scales as the knowledge base grows; see retrieve.ts.
 */

export const CHUNK_SIZE = 1400;
export const CHUNK_OVERLAP = 200;

export function splitIntoChunks(raw: string): string[] {
  const text = raw.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!text) return [];

  const chunks: string[] = [];
  let start = 0;

  while (start < text.length) {
    let end = start + CHUNK_SIZE;
    let piece = text.slice(start, end);

    // Back up to the last paragraph break or sentence end, but only if that
    // still leaves at least half a chunk — otherwise we'd make tiny pieces.
    if (end < text.length) {
      for (const breakpoint of ["\n\n", ". ", "\n"]) {
        const cut = piece.lastIndexOf(breakpoint);
        if (cut > CHUNK_SIZE / 2) {
          piece = piece.slice(0, cut + breakpoint.length);
          end = start + cut + breakpoint.length;
          break;
        }
      }
    }

    const trimmed = piece.trim();
    if (trimmed.length > 60) chunks.push(trimmed);

    // max(..., start + 1) guarantees forward progress — without it a short
    // piece could leave start unchanged and loop forever.
    start = Math.max(end - CHUNK_OVERLAP, start + 1);
  }

  return chunks;
}

/** Label retrieved passages the way the model is told to cite them. */
export function formatForPrompt(results: { source: string; text: string }[]): string {
  if (!results.length) return "No relevant passages found in your uploaded documents.";
  return results.map((r) => `[from: ${r.source}]\n${r.text}`).join("\n\n");
}
