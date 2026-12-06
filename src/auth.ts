/**
 * auth.ts — one shared passphrase, exchanged for a signed cookie.
 *
 * Relay holds a rep's own documents and call notes, so it can't be open to
 * the internet, but it also has no company identity provider to lean on.
 * A single passphrase plus an HMAC-signed cookie is the smallest thing that
 * is actually safe: the cookie carries an expiry and a signature, so it
 * can't be forged or extended without SESSION_SECRET.
 */
import type { Env } from "./env";

const COOKIE = "relay_session";
const TTL_SECONDS = 60 * 60 * 24 * 30; // a month; it's a personal tool

const enc = new TextEncoder();

async function key(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(text: string): Uint8Array {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** Constant-time string compare, so a wrong password can't be timed out. */
export function sameSecret(a: string, b: string): boolean {
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

export async function mintCookie(env: Env): Promise<string> {
  const expires = Math.floor(Date.now() / 1000) + TTL_SECONDS;
  const payload = `v1.${expires}`;
  const sig = await crypto.subtle.sign("HMAC", await key(env.SESSION_SECRET), enc.encode(payload));
  const value = `${payload}.${b64url(sig)}`;
  return `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${TTL_SECONDS}`;
}

export function clearCookie(): string {
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export async function isSignedIn(req: Request, env: Env): Promise<boolean> {
  if (!env.SESSION_SECRET) return false;
  const header = req.headers.get("Cookie") || "";
  const match = header.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!match) return false;

  const parts = match[1].split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;

  const expires = Number(parts[1]);
  if (!Number.isFinite(expires) || expires < Math.floor(Date.now() / 1000)) return false;

  try {
    return await crypto.subtle.verify(
      "HMAC",
      await key(env.SESSION_SECRET),
      unb64url(parts[2]),
      enc.encode(`v1.${expires}`),
    );
  } catch {
    return false;
  }
}
