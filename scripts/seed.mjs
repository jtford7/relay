/**
 * seed.mjs — push the files in seed/ into a running Relay.
 *
 *   node scripts/seed.mjs https://relay.example.workers.dev
 *   node scripts/seed.mjs https://relay.example.workers.dev --replace
 *
 * Each file is filed as a document or a knowledge note from its front
 * matter: `content_type: verified_product_facts` is a document (the live
 * prompt ranks those above the knowledge base), and authored guidance,
 * templates, glossaries and indexes are notes. Files with no front matter
 * fall back to the filename.
 *
 * Re-running is safe — Relay upserts a document by name. `--replace`
 * removes every document already in the knowledge base first, for when the
 * corpus is being swapped out rather than added to.
 */
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";


const args = process.argv.slice(2).filter((a) => a !== "--replace");
const replace = process.argv.includes("--replace");
const base = (args[0] || "http://localhost:8787").replace(/\/$/, "");

/**
 * Ask for the passphrase rather than taking it on the command line, so it
 * doesn't end up in shell history. Passing it as argv[3] still works for
 * scripted runs.
 */
async function askPassphrase() {
  // Read the passphrase without echoing it.
  //
  // readline's _writeToOutput override does NOT reliably mute the promises
  // API — it printed the passphrase in plain text, which is how it ended up
  // in a terminal's scrollback. Raw mode and reading stdin byte by byte is
  // the version that actually works: nothing is written back at all.
  const { stdin, stdout } = process;
  if (!stdin.isTTY) {
    // Piped input, e.g. a CI run: read the line as given.
    const chunks = [];
    for await (const chunk of stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8").split("\n")[0].trim();
  }

  stdout.write("Relay passphrase (nothing will appear as you type): ");
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");

  return new Promise((resolve, reject) => {
    let value = "";
    const done = (finish) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      stdout.write("\n");
      finish();
    };
    const onData = (key) => {
      switch (key) {
        case "\r":
        case "\n":
        case "\u0004":                       // Ctrl-D
          return done(() => resolve(value.trim()));
        case "\u0003":                       // Ctrl-C
          return done(() => reject(new Error("Cancelled.")));
        case "\u007f":                       // Backspace
        case "\b":
          value = value.slice(0, -1);
          return;
        default:
          // Ignore the other control characters; take everything else.
          if (key >= " ") value += key;
      }
    };
    stdin.on("data", onData);
  });
}

const password =
  args[1] || process.env.RELAY_PASSWORD || (await askPassphrase());
if (!password) {
  console.error("No passphrase given.");
  process.exit(1);
}

const seedDir = join(dirname(fileURLToPath(import.meta.url)), "..", "seed");

const login = await fetch(`${base}/api/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ password }),
});
if (!login.ok) {
  console.error("Login failed:", (await login.text()).slice(0, 200));
  process.exit(1);
}
const cookie = (login.headers.get("set-cookie") || "").split(";")[0];

/**
 * Decide whether a file is a document or a knowledge note.
 *
 * The live prompt ranks the rep's own product documents above the knowledge
 * base, so this split decides what wins when both have something to say.
 * Verified product facts are documents; anything authored — guidance,
 * templates, playbooks — plus indexes and glossaries are notes.
 */
function classify(name, body) {
  const front = body.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const contentType = front?.[1].match(/^content_type:\s*"?([\w-]+)"?/m)?.[1];

  if (contentType) return contentType === "verified_product_facts" ? "doc" : "kb";
  return name.startsWith("notion-") ? "doc" : "kb";
}

const files = (await readdir(seedDir)).filter((f) => /\.(md|txt)$/i.test(f)).sort();
if (!files.length) {
  console.log("Nothing in seed/ to load.");
  process.exit(0);
}

if (replace) {
  const existing = await fetch(`${base}/api/docs`, { headers: { Cookie: cookie } })
    .then((r) => r.json())
    .catch(() => []);
  for (const doc of existing) {
    const res = await fetch(`${base}/api/docs/${doc.id}`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    console.log(res.ok ? `  removed ${doc.name}` : `  could not remove ${doc.name}`);
  }
  if (existing.length) console.log("");
}

let documents = 0;
let notes = 0;
let passages = 0;
let failed = 0;

for (const name of files) {
  const body = await readFile(join(seedDir, name), "utf8");
  const kind = classify(name, body);
  const res = await fetch(`${base}/api/docs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ name, body, kind }),
  });
  const data = await res.json().catch(() => ({}));

  if (res.ok) {
    kind === "doc" ? documents++ : notes++;
    passages += data.chunks ?? 0;
    console.log(`  ${name} (${kind}) — ${data.chunks} passages`);
  } else {
    failed++;
    console.log(`  ${name} FAILED — ${data.error || res.status}`);
  }
}

console.log(
  `\n${documents} documents, ${notes} notes, ${passages} passages` +
    (failed ? `, ${failed} failed` : ""),
);
