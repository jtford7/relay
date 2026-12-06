# RELAY

A live-call assistant for sales reps, built on Cloudflare Workers. Ask a question mid-call and RELAY searches your own documents and notes. Gemini answers from those passages and names its sources.

Every answer ends with a "Say it like this" paragraph you can read to the customer. You grade each answer, and your corrections become part of what RELAY searches next time.

**Live:** https://relay.jtford727.workers.dev. This is a **private demo** behind a passphrase, so it isn't open to the public.

## What it does

| Screen | What it does |
| --- | --- |
| **Ask** | Ask a question and get a streamed answer with sources and one-click grading. Has Brief, Standard and Deep modes, plus an optional web search. |
| **Docs** | Holds the `.md`, `.txt` and `.pdf` files RELAY answers from, plus notes written in the app. |
| **Calls** | Keeps saved calls, Salesforce-style notes and follow-up email drafts, with markdown export. A button folds a call's corrections back into the knowledge base. |
| **Gaps** | Lists questions the documents couldn't answer and answers marked wrong. |

**Retrieval is hybrid.** Keyword search runs on SQLite FTS5 (BM25) in D1, and semantic search uses Workers AI embeddings in Vectorize. The two rankings are merged with Reciprocal Rank Fusion. If Vectorize is unavailable, RELAY falls back to keyword search alone. `DESIGN-NOTES.md` has more detail.

**Sample data only.** `seed/` holds a made-up product called "Northwind Access". No company or customer documents are in this repo. To load your own, use `scripts/seed.mjs`.

## Tech stack

TypeScript, Cloudflare Workers, Hono, D1 (SQLite + FTS5), Vectorize, Workers AI embeddings, the Gemini API, `unpdf`, and a plain HTML/CSS/JS front end.

## Run it

```bash
npm install
cp .dev.vars.example .dev.vars      # set GEMINI_API_KEY, RELAY_PASSWORD, SESSION_SECRET
npm run db:local
npm run dev
node scripts/seed.mjs http://localhost:8787
```

To deploy:

1. Set the D1 `database_id` in `wrangler.jsonc`.
2. Add the three secrets with `wrangler secret put`.
3. Run `npm run deploy`.

## How AI was used

AI coding agents (Claude Code) built it. Jacob designed the workflow from his own sales calls. When it runs, RELAY uses Gemini to answer from the retrieved passages.
