/**
 * gemini.ts — the only file that talks to Google's Gemini API.
 *
 * The local app used the google-genai Python SDK; a Worker calls the REST
 * endpoint directly, which keeps the bundle small and avoids a Node-only
 * dependency. Behaviour is the same: a list of models tried in order, and
 * a live query of the model list as a last resort, so a retired model name
 * never leaves the rep stuck mid-call.
 */
import type { Env } from "./env";

const API = "https://generativelanguage.googleapis.com/v1beta";

const FALLBACK_MODELS = [
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3-flash",
];

export class MissingAPIKey extends Error {}

/** Remembered for the lifetime of the isolate, so we don't re-probe per question. */
let workingModel: string | null = null;

function requireKey(env: Env): string {
  const key = (env.GEMINI_API_KEY || "").trim();
  if (!key) {
    throw new MissingAPIKey(
      "No Gemini API key configured. Set it with: wrangler secret put GEMINI_API_KEY " +
        "(or add GEMINI_API_KEY to .dev.vars for local development).",
    );
  }
  return key;
}

function candidates(env: Env): string[] {
  const preferred = [workingModel, env.GEMINI_MODEL, ...FALLBACK_MODELS];
  return [...new Set(preferred.filter((m): m is string => !!m))];
}

async function discoverFlashModel(env: Env): Promise<string | null> {
  try {
    const res = await fetch(`${API}/models?key=${requireKey(env)}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { models?: { name?: string }[] };
    const names = (data.models ?? [])
      .map((m) => (m.name ?? "").replace("models/", ""))
      .filter((n) => n && !/image|audio|tts|embedding|vision/.test(n));
    return names.find((n) => n.includes("flash")) ?? names[0] ?? null;
  } catch {
    return null;
  }
}

interface CallOptions {
  system: string;
  prompt: string;
  temperature?: number;
  useWeb?: boolean;
}

function body(opts: CallOptions) {
  const payload: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: opts.system }] },
    contents: [{ role: "user", parts: [{ text: opts.prompt }] }],
    generationConfig: { temperature: opts.temperature ?? 0.2 },
  };
  // Gemini can search Google itself — no separate search API or key.
  if (opts.useWeb) payload.tools = [{ google_search: {} }];
  return JSON.stringify(payload);
}

function rawText(data: unknown): string {
  const parts =
    (data as { candidates?: { content?: { parts?: { text?: string }[] } }[] })
      ?.candidates?.[0]?.content?.parts ?? [];
  return parts.map((p) => p.text ?? "").join("");
}

const textFrom = (data: unknown) => rawText(data).trim();

/** One non-streaming generation, walking the model list until one answers. */
export async function generate(env: Env, opts: CallOptions): Promise<string> {
  const key = requireKey(env);
  let lastError = "no model attempted";

  for (const model of candidates(env)) {
    const res = await fetch(`${API}/models/${model}:generateContent?key=${key}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body(opts),
    });
    if (res.ok) {
      workingModel = model;
      return textFrom(await res.json());
    }
    lastError = `${model}: ${res.status} ${(await res.text()).slice(0, 300)}`;
    // 400/404 usually means a retired or unavailable model — try the next.
    // 401/403 is the key itself, so stop rather than hammering the API.
    if (res.status === 401 || res.status === 403) break;
  }

  const discovered = await discoverFlashModel(env);
  if (discovered) {
    const res = await fetch(`${API}/models/${discovered}:generateContent?key=${key}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body(opts),
    });
    if (res.ok) {
      workingModel = discovered;
      return textFrom(await res.json());
    }
    lastError = `${discovered}: ${res.status}`;
  }

  throw new Error(`Gemini request failed — ${lastError}`);
}

/**
 * Streaming generation, yielding the answer in pieces.
 *
 * Mid-call, the first sentence arriving in a second is worth more than the
 * whole answer arriving in six — the rep starts talking from the first line.
 */
export async function* generateStream(env: Env, opts: CallOptions): AsyncGenerator<string> {
  const key = requireKey(env);
  let response: Response | null = null;
  let lastError = "no model attempted";

  for (const model of candidates(env)) {
    const res = await fetch(`${API}/models/${model}:streamGenerateContent?alt=sse&key=${key}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body(opts),
    });
    if (res.ok && res.body) {
      workingModel = model;
      response = res;
      break;
    }
    lastError = `${model}: ${res.status} ${(await res.text()).slice(0, 300)}`;
    if (res.status === 401 || res.status === 403) break;
  }

  if (!response || !response.body) throw new Error(`Gemini stream failed — ${lastError}`);

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";

  function* frames(text: string): Generator<string> {
    // Gemini separates SSE frames with CRLFCRLF, so the buffer is
    // normalised to LF before looking for the blank line. Searching for
    // "\n\n" in raw CRLF text never matches, which silently yields an
    // empty answer rather than an error.
    buffer = (buffer + text).replace(/\r\n/g, "\n");
    let cut: number;
    while ((cut = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      yield frame;
    }
  }

  function parse(frame: string): string {
    let out = "";
    for (const line of frame.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        // Not textFrom(): trimming each piece would eat the spaces between
        // tokens and run the words together.
        out += rawText(JSON.parse(payload));
      } catch {
        // A partial JSON frame: ignore it, the next read completes it.
      }
    }
    return out;
  }

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    for (const frame of frames(value)) {
      const piece = parse(frame);
      if (piece) yield piece;
    }
  }

  // A final frame with no trailing blank line still carries tokens.
  const tail = parse(buffer);
  if (tail) yield tail;
}

export const activeModel = (env: Env) => workingModel ?? env.GEMINI_MODEL;
