export interface Env {
  DB: D1Database;
  VECTORIZE: VectorizeIndex;
  /** Optional: absent until R2 is enabled on the account. */
  FILES?: R2Bucket;
  AI: Ai;
  ASSETS: Fetcher;

  GEMINI_MODEL: string;
  EMBED_MODEL: string;

  GEMINI_API_KEY: string;
  RELAY_PASSWORD: string;
  SESSION_SECRET: string;
}

export const nowISO = () => new Date().toISOString();

export function hhmm(d = new Date()): string {
  return d.toISOString().slice(11, 16);
}

export function slug(text: string): string {
  return (text || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "unnamed";
}

export function uid(prefix = ""): string {
  return prefix + crypto.randomUUID().replace(/-/g, "").slice(0, 20);
}
