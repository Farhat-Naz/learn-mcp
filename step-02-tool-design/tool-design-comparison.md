# Tool design: bad vs. good

A short comparison between `src/bad-tool-design-example.ts` (never registered on
the real server) and the four real notes tools in `src/index.ts`.

| Problem | Bad example | Good (real) design |
|---|---|---|
| **Name** | `note`, `data` — vague, say nothing about what happens | `list_notes`, `get_note`, `create_note`, `delete_note` — the verb says exactly what each one does |
| **Description** | `note` has none at all; `data` says "Handles data." | Each real tool's description says what it returns and, for `get_note`/`delete_note`, what to call first if you don't have an ID |
| **Read/write split** | `note` mixes list, get, create **and delete** behind one `action` string | Reads (`list_notes`, `get_note`) and writes (`create_note`, `delete_note`) are always separate tools |
| **Destructive actions** | `note`'s delete path is indistinguishable from its read paths — no annotation is even possible | `delete_note` alone carries `destructiveHint: true`; the two read tools carry `readOnlyHint: true` |
| **Overlapping tools** | `fetch_note` and `get_info` both "get" something, with no text telling a model which to use | Only one tool exists per responsibility; no ambiguous siblings |
| **Input validation** | `id`, `text`, `limit` are all optional strings (`limit` is a count typed as free text); `data`'s `info` is `z.any()` — accepts anything | `create_note`'s `text` is `z.string().min(1).max(2000)`; `list_notes`'s `limit` is `z.number().int().min(1).max(100)`; every field required where it must be |
| **Return value** | A bare `"ok"` with no ID — nothing to reference in a follow-up call | `create_note` returns the new note's ID in both text and `structuredContent`, ready for the next call |
| **Errors** | None of the bad tools validate input or report failure clearly | Missing/corrupted notes return a recoverable `isError: true` with a concrete next step |

## Why this makes the model pick correctly more often

A model chooses a tool from its name, description and schema alone — it never reads the implementation. `list_notes`/`get_note`/`create_note`/`delete_note` each announce one unambiguous job, so "delete the note about Ali" maps cleanly to `delete_note` with no other tool competing for that call. `note`'s single name has to cover four very different actions, so the model has to guess the right `action` string from nothing but the field name — and `fetch_note` vs. `get_info` forces a guess between two tools that look equally plausible for "get a note." Every extra guess is a chance to call the wrong tool, pass a malformed argument that the schema should have rejected, or — worst case — accidentally trigger `note`'s delete path while trying to read.
