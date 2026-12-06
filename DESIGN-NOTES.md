# Relay

The live-call half of the DUO Sales Assistant, running on Cloudflare instead
of a laptop. Ask a question mid-call, Relay searches your own Duo documents
and knowledge notes, and Gemini answers from those passages with the sources
named. Grade the answer, write the correction, and the correction becomes
part of what Relay searches next time.

Nothing here needs company permissions. The pipeline, calendar and Salesforce
screens from the local app aren't in Relay for exactly that reason — they
read data a rep can't get at. Relay reads only what you put in it.

## What's in it

| Screen | What it does |
| --- | --- |
| **Ask** | The live call. Question in, streamed answer out, sources named, one-click grading. Brief / Standard / Deep, and an optional web-search pass. Every answer ends with a customer-ready paragraph you can copy or read aloud. |
| **Docs** | Everything Relay can answer from — uploaded `.md`, `.txt` and `.pdf`, plus notes you write in the app. |
| **Calls** | Saved calls, their Salesforce and follow-up-email drafts, markdown export, and the button that folds a call's corrections back into the knowledge base. |
| **Gaps** | Questions the documents couldn't answer and answers you marked wrong — the list of what to go and find out. An answer that covered most of a question and named what it couldn't is marked "partly covered" on the call instead, and stays out of this list. |

## The customer-ready paragraph

Every answer finishes with **Say it like this** — the same facts reworded
into something you can say to the customer almost verbatim, in its own block
with a copy button. It carries no caveats, no filenames and no edition
shorthand, and it adds nothing the answer above it didn't establish.

When the documents couldn't answer the question, that paragraph becomes what
you can honestly say instead — that you'll confirm and come back — rather
than a guess in customer-ready wording, which would be the worst thing this
tool could produce.

## How retrieval works

Every question runs two searches and fuses the rankings:

- **Keyword** — SQLite FTS5 with BM25 over the chunks in D1. Exact, explainable,
  and the right answer when someone asks about "Trusted Endpoints" by name.
- **Vector** — Workers AI embeddings in Vectorize. Catches the paraphrase:
  "how much does it cost" finding a passage that says "pricing".

The two lists are merged with Reciprocal Rank Fusion, keyword weighted
slightly higher, because mid-call an exact hit beats a plausible near-miss.
Documents and knowledge notes are searched separately and handed to the model
as separate blocks, so the prompt can keep ranking your own documents above
the knowledge base.

If Vectorize or Workers AI is unavailable, retrieval silently falls back to
keyword only rather than failing the question.

## Deploying it

You need a Cloudflare account and a Gemini API key. Nothing from your employer.

```bash
npm install
```

**1. Create the three resources.**

```bash
npx wrangler d1 create relay
```

Put the `database_id` it prints into `wrangler.jsonc`, replacing
`REPLACE_WITH_D1_DATABASE_ID`.

```bash
npx wrangler vectorize create relay-chunks --dimensions=768 --metric=cosine
```

```bash
npx wrangler r2 bucket create relay-files
```

R2 is optional and has to be enabled once on the account in the Cloudflare
dashboard before that command works. Without it Relay keeps the extracted
text and the call in D1 and exports still work — it just doesn't archive the
original file bytes. The binding is commented out in `wrangler.jsonc`;
uncomment it once R2 is on.

**2. Create the schema.**

```bash
npx wrangler d1 execute relay --remote --file=./migrations/0001_init.sql
```

`0002_entry_partial.sql` is only for a database created before `is_partial`
existed. A database built from `0001_init.sql` already has the column and
will reject it.

**3. Set the three secrets.**

```bash
npx wrangler secret put GEMINI_API_KEY
```

```bash
npx wrangler secret put RELAY_PASSWORD
```

```bash
npx wrangler secret put SESSION_SECRET
```

`RELAY_PASSWORD` is the passphrase you'll type to get in. Relay sits on a
public URL with your call notes behind it and one passphrase in front, so
make it long — a few unrelated words beats a short clever one. To change it
later, run the same command again; it takes effect immediately, with no
redeploy.
`SESSION_SECRET` signs the login cookie and is never typed by anyone;
`openssl rand -hex 32` is a good value.

**4. Deploy.**

```bash
npx wrangler deploy
```

Wrangler prints the URL. Open it on a laptop or a phone, type the passphrase,
and add your documents from the Docs screen.

**5. Optionally, load documents from the command line.**

Put `.md` or `.txt` files in `seed/` and push them in one go. Each file is
filed from its front matter: `content_type: verified_product_facts` becomes
a document, and authored guidance, templates, glossaries and indexes become
knowledge notes. A file with no front matter falls back to its filename.
Add `--replace` to clear the knowledge base first, for swapping the corpus
out rather than adding to it.

A note on what not to load: a file that is mostly a link register or an
index of other files matches almost any question on keywords while
containing no answer, so it crowds the retrieval slots that should have
gone to a product file. Prefer files that answer something.

```bash
node scripts/seed.mjs https://relay.<your-subdomain>.workers.dev
```

It asks for the passphrase rather than taking it on the command line, so it
stays out of your shell history.

## Running it locally

```bash
cp .dev.vars.example .dev.vars
```

Fill in the three values, then:

```bash
npx wrangler d1 execute relay --local --file=./migrations/0001_init.sql
```

```bash
npm run dev
```

Vectorize has no local emulator, so local development is keyword-only search.
That's worth knowing when an answer looks thinner locally than it does on the
deployed Worker.

## Adding knowledge

Three ways in, in rough order of how much they're worth:

1. **Corrections from real calls.** Mark an answer wrong, write what the right
   answer was, then open the call under **Calls** and fold the corrections in.
   This is the only source that's grounded in a question a customer actually
   asked.
2. **Knowledge notes.** Write a battle card or an objection-and-answer directly
   in the Docs screen.
3. **Documents.** Drop in product knowledge, FAQs, battle cards.

Folding corrections in is deliberately a button rather than something
automatic. Feeding every call back in unreviewed fills the corpus with text
nobody checked, and the answers get quietly worse.

## Layout

```
migrations/0001_init.sql   D1 schema: documents, chunks, FTS5 index, calls
src/index.ts               every HTTP route
src/retrieve.ts            hybrid search and rank fusion
src/docs.ts                ingest, chunk, index, reindex
src/gemini.ts              the only file that talks to Gemini
src/prompts.ts             the prompts, ported verbatim from the local app
src/calls.ts               sessions, questions, grades, customers
src/markdown.ts            call and teaching write-ups
src/chunk.ts               the chunker, ported from documents.py
src/auth.ts                passphrase and signed cookie
public/                    the front end: one HTML file, one CSS, one JS
```

## What it costs

Workers, D1, Vectorize and R2 all have free tiers this sits comfortably
inside for one rep. Gemini Flash is the only meaningful cost, and a Standard
answer is a fraction of a cent. Workers AI embeddings are billed per call but
only run when a document is added or reindexed, not per question.

## What it deliberately doesn't do

No pipeline, no calendar, no Salesforce read or write, no CRM sync. Those
needed permissions a rep doesn't have, and a tool that half-works because an
API is refusing it is worse than one that never claimed to.
