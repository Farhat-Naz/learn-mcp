https://learn-mcp-step-02.faronaz786.workers.dev/mcp

# Step 02: Designing Good Tools — Notes

## What this is

A refactor of the step 01 hello-world server into a Stockroom notes toolset, plus the original `greet`/`get_time` tools unchanged. Six tools total, served over Streamable HTTP at `/mcp` via Cloudflare's stateless `createMcpHandler`.

## The four notes tools

- **`list_notes`** — lists existing notes, newest first, with a short preview of each. Optional `limit` (1-100, default 20). `readOnlyHint: true`. Returns text plus `structuredContent: { notes, count, skipped }`.
- **`get_note`** — gets a note's full text by `id`. `readOnlyHint: true`. Returns text plus `structuredContent` matching the note. Missing or corrupted IDs return a recoverable `isError: true`, not a crash.
- **`create_note`** — creates a note from `text` (1-2000 characters). Returns the new note's `id` in both text and `structuredContent`, so it can be used in a follow-up `get_note`/`delete_note` call.
- **`delete_note`** — permanently deletes a note by `id`. `destructiveHint: true`, `idempotentHint: true`. Returns the confirmation text plus `structuredContent: { id }`. Missing IDs return a recoverable error.

Each tool has a precise Zod input schema (required fields, length limits, bounded numbers) and a declared `outputSchema` matching its `structuredContent`.

## Workers KV binding and key decisions

- **Binding:** `NOTES` (namespace id `92a8b5dc79b742db988dd58d38ced407`), declared in `wrangler.jsonc`. All notes are stored in Workers KV under keys of the form `note:<uuid>` — never in the Worker's memory, since Cloudflare may run many copies of this Worker.
- **Passing `env` to tool handlers:** `createMcpHandler`'s factory is only ever called with `{ era, authInfo?, requestInfo? }` — it never receives `env`. `env.NOTES` is threaded into each tool handler via `AsyncLocalStorage`, scoped per request, instead of a shared module-level variable that could race across concurrent requests.
- **Malformed KV data is handled, not trusted blindly:** every stored value is validated against a Zod `NoteSchema` before use. A key that's missing, unparseable JSON, or valid JSON with the wrong shape is treated distinctly: `get_note` reports a specific recoverable error for each case, and `list_notes` skips bad records (reporting a `skipped` count) instead of letting one corrupted record crash the whole listing.
- **`delete_note`'s existence check reads KV as plain text, not JSON** — deleting a note only needs to know the key exists, not interpret its content, so a corrupted note can still be deleted.

## Tests and typecheck

```
npm run typecheck → clean, 0 errors
npm test:
  Test Files  4 passed (4)
       Tests  8 passed (8)
```

Test files: `tests/greet.concurrency.test.ts` (step 01's statelessness test, still passing), `tests/notes-malformed.test.ts`, `tests/notes-list-text.test.ts`, `tests/notes-delete-structured.test.ts` (malformed KV data, zero-notes text variants, and delete_note's structured content).

## Deployment

```
npx wrangler deploy
```

```
Uploaded learn-mcp-step-02 (10.03 sec)
Deployed learn-mcp-step-02 triggers (2.22 sec)
https://learn-mcp-step-02.faronaz786.workers.dev
Current Version ID: a3c96e10-0e99-4cf0-9dac-ba264880d054
```

Bindings confirmed live: `env.NOTES (92a8b5dc79b742db988dd58d38ced407)`.

## Bad tool design comparison

`src/bad-tool-design-example.ts` (never registered on the real server) and `tool-design-comparison.md` demonstrate and explain poor tool design (vague names, missing descriptions, mixed read/write responsibilities, unvalidated input) against the four real tools above.
