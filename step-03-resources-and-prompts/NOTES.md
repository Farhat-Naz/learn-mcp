https://learn-mcp-step-03.faronaz786.workers.dev/mcp

# Step 03: Resources and Prompts — Notes

## The three primitives, and who controls each

- **Tools** are **model-controlled**: Claude or ChatGPT decides when to call `greet`, `get_time`, `list_notes`, `get_note`, `create_note`, and `delete_note`, based on their names, descriptions and schemas.
- **Resources** are **app/user-controlled**: the host app or the person using it decides whether to attach a `note://{id}` resource to the conversation. The model never calls a resource the way it calls a tool.
- **Prompts** are **user-controlled**: a person picks `summarize_notes` from a menu (where the client shows one) and fills in its optional `tag` argument; it isn't something the model reaches for on its own.

## Implementation decisions

- **`note://{id}` is a resource template, not a static resource per note.** One `ResourceTemplate` registration covers every note; its `list` callback enumerates current notes from KV, and its read callback resolves one `{id}` to that note's text.
- **Resource and prompt callbacks reuse the existing `currentEnv()` (`AsyncLocalStorage`) helper.** The SDK's `ServerContext`, passed to these callbacks, does not carry Workers bindings — the same mechanism already used for tools was needed here too, for the same reason: `createMcpHandler`'s factory never receives `env`.
- **A missing or corrupted note read via `note://` throws `ResourceNotFoundError`, not an `isError` result.** Resources and tools fail differently by design: a tool reports failure *in* a successful result (`isError: true`), but the spec says a missing resource should be a real protocol-level error. The `note://` read callback and the `get_note` tool therefore handle the same underlying problem (a bad note ID) two different correct ways, matching how their callers differ.
- **`list_notes`'s KV-listing-and-validation logic is shared** (`listValidNotes()`) with the resource template's `list` callback, so a corrupted KV record is skipped consistently in both places rather than maintained as two implementations.
- **`summarize_notes` has no logic of its own.** Its message just tells the model to use `list_notes`/`get_note` and, if a `tag` was given, to scope its own reading to notes mentioning it. Notes have no structured tag field — adding one would be new tool logic, which doesn't belong in a prompt.
- **`handler.notify.resourcesChanged()` fires after `create_note`/`delete_note`.** This only reaches a client with an open `subscriptions/listen` stream on the *same* handler instance — not a durable, cross-copy broadcast, since Cloudflare can run many copies of this Worker, each with its own `handler`. That's fine here: nothing's correctness depends on the notification arriving, since `resources/list` always reflects current KV on every call regardless of whether a push was seen.

## Why MCP prompts are rarely used today, and how a skill differs

Prompts are still in the spec and not deprecated, but in practice they've mostly fallen out of use. A prompt is a fixed message template a person must find and pick from a client's own menu — client support for even showing that menu varies, the person has to know the prompt exists, and the server can't adapt what the prompt says based on anything the model has already figured out in the conversation.

A **skill served over MCP** (step 10) differs on exactly those points:
- **Who picks it:** a prompt is picked by the *person*, from a menu the client has to build. A skill is picked by the *model*, the same way it picks a tool — no menu, no client-specific UI required at all.
- **When it loads:** a prompt's content is fixed the moment it's registered. A skill is read by the model only when it decides the task needs it (via `resources/read` on a `skill://` URI), so it costs nothing in context until that moment.
- **Why it works better across clients:** since a skill is just a resource the model reads for itself, it needs no client-side menu support — it works anywhere tools and resources already work, which prompts, in practice, do not reliably get across every client today.

## Tool, resource, or prompt? — reviewing the whole server

| Feature | Primitive | Why |
|---|---|---|
| `greet` | Tool | A parameterized, side-effect-free computation the model decides to call. No reason to be anything else. |
| `get_time` | Tool | Same reasoning as `greet` — a computed result from a model-chosen parameter. |
| `list_notes` | Tool | The *model* decides when it needs an overview of notes (e.g. to answer "what have I noted about Ali?"), with a parameter (`limit`) it chooses. |
| `get_note` | Tool | The model fetches one note's text by an ID it already has, as part of reasoning about a request — model-controlled, not app/user-controlled. |
| `create_note`/`delete_note` | Tool | Both have side effects (write/delete), which rules out a resource outright (resources are read-only) and a prompt (prompts have no side effects). |
| `note://{id}` | Resource | Read-only reference data (a note's text) that the *host app or person* — not the model — decides to attach to a conversation. The textbook resource case. |
| `summarize_notes` | Prompt | A canned, user-picked workflow with an argument, no side effects. Fits the definition exactly, though see below. |

**Nothing needs to change primitive right now** — each feature sits where its own controller (model vs. app/user vs. person) actually matches. The one candidate worth flagging for the future: **`summarize_notes` is exactly the kind of reusable procedure the README says skills (step 10) now do better.** Once this server reaches step 10, `summarize_notes` is a good candidate to become a skill instead of a prompt — same job, model-loaded instead of user-picked, and not dependent on a client's prompt-menu support.

One near-duplication worth naming, not fixing: `list_notes`/`get_note` (tools) and `note://` (resource) both let someone "see a note," but they're not actually redundant — the tools exist for the *model* to read notes while reasoning about a request, and the resource exists for the *person* to deliberately attach a note's text to the conversation. Removing either would take away a capability a different controller needs.

## Tests and typecheck

```
npm run typecheck (src/)   → clean, 0 errors
npx tsc --noEmit -p tests/tsconfig.json → clean, 0 errors
npm test:
  Test Files  5 passed (5)
       Tests  13 passed (13)
```

Test files: the four carried over from step 2, plus `tests/notes-resources-and-prompts.test.ts` (resource listing/reading, the not-found error path, prompt discovery, and both prompt-argument variants).

## Deployment

Deployed successfully to Cloudflare Workers. Live MCP URL: `https://learn-mcp-step-03.faronaz786.workers.dev/mcp`.

## Real-client testing results

### Claude.ai

- Custom connector connected successfully, no auth required.
- Created a note and read it back as a `note://{id}` resource.
- Ran the `summarize_notes` prompt, which correctly summarized the stored note.

### ChatGPT (custom MCP server)

- Connector connected successfully.
- All six tools were available and callable; `list_notes` and `get_note` were specifically tested and worked correctly.
- **Resources and Prompts were not shown as separate, discoverable options in the ChatGPT interface during this testing.** This is a client-side UI limitation, not a server defect — the server's `resources/list`, `resources/read`, `prompts/list` and `prompts/get` all work correctly, verified independently via the MCP Inspector below. Client support for resources and prompts varies (this step's README notes this explicitly), and ChatGPT's current interface is one place that gap shows up.

### MCP Inspector

Used to verify resources and prompts at the protocol level, independent of any client's UI support for them:

- Connected to the server successfully.
- `tools/list` succeeded, listing all six tools.
- `resources/templates/list` returned the `note://{id}` template.
- `resources/list` showed one resource (the created note).
- Reading that resource returned its exact stored text.
- `prompts/list` returned `summarize_notes` with its optional `tag` argument.
- `prompts/get` with no `tag` succeeded, producing the general summarize instruction.
- `prompts/get` with `tag: "MCP"` succeeded, producing the correctly scoped instruction (summarizing only notes mentioning "MCP").

### A note on Workers KV and timing

Right after creating a note, `resources/list` (and `list_notes`) can briefly not show it yet, even though reading that same note directly already succeeds — Workers KV's `list()` operations are eventually consistent, separately from direct key reads. This was observed during this step's own deployment verification and resolved within a few seconds on retry. It is a property of Workers KV, not a bug in this server, and is worth knowing if a note doesn't appear immediately after creating it.
