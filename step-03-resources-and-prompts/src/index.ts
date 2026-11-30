import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, ResourceTemplate, ResourceNotFoundError } from "@modelcontextprotocol/server";
import { z } from "zod";

// createMcpHandler's factory is called with only { era, authInfo?, requestInfo? } —
// it never receives `env` (confirmed by reading agents' own wrapper source, which
// names the fetch() parameter `_env` and never forwards it). A module-level
// mutable variable reassigned per request would race against concurrent requests,
// the same hazard step 01's concurrency test guards against for McpServer itself.
// AsyncLocalStorage scopes a value to one request's whole async call chain with no
// such risk, and it's the same primitive createMcpHandler itself relies on.
const envStorage = new AsyncLocalStorage<Env>();

function currentEnv(): Env {
  const env = envStorage.getStore();
  if (!env) throw new Error("currentEnv() called outside of a request");
  return env;
}

const noteFields = {
  id: z.string(),
  text: z.string(),
  createdAt: z.string(),
};
const NoteSchema = z.object(noteFields);
type Note = z.infer<typeof NoteSchema>;

function noteKey(id: string): string {
  return `note:${id}`;
}

// A stored value is "missing" if the key doesn't exist, "invalid" if KV can't
// even parse it as JSON (get(key, "json") throws on malformed JSON), or
// "shape-mismatch" if it parses but doesn't match NoteSchema (e.g. written by
// something other than create_note). Every caller needs to tell these apart
// to give a useful error, so this returns a tagged result instead of null.
type ReadNoteResult =
  | { status: "ok"; note: Note }
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "shape-mismatch" };

async function readNote(env: Env, key: string): Promise<ReadNoteResult> {
  let raw: unknown;
  try {
    raw = await env.NOTES.get(key, "json");
  } catch {
    return { status: "invalid" };
  }
  if (raw === null) return { status: "missing" };
  const parsed = NoteSchema.safeParse(raw);
  if (!parsed.success) return { status: "shape-mismatch" };
  return { status: "ok", note: parsed.data };
}

// Short, single-line preview so list_notes stays small even with many notes.
function preview(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// Shared by the list_notes tool and the note:// resource template's list
// callback, so both enumerate and validate notes the same way.
async function listValidNotes(
  env: Env,
  limit?: number,
): Promise<{ notes: Note[]; skipped: number }> {
  const listed = await env.NOTES.list({ prefix: "note:", limit });
  const results = await Promise.all(listed.keys.map((k) => readNote(env, k.name)));
  const notes = results
    .filter((r): r is { status: "ok"; note: Note } => r.status === "ok")
    .map((r) => r.note);
  return { notes, skipped: results.length - notes.length };
}

// Called fresh for every request by createMcpHandler. Nothing created here
// may be kept outside this function, because no session is kept between
// requests on this stateless transport (MCP spec 2026-07-28). Notes themselves
// live in Workers KV (env.NOTES), never in memory here, because Cloudflare may
// run many copies of this Worker and none of them share module-level state.
function createServer() {
  const server = new McpServer({ name: "learn-mcp-step-03", version: "0.1.0" });

  server.registerTool(
    "greet",
    {
      description: "Return a friendly greeting for the given name.",
      inputSchema: {
        name: z.string().min(1).describe("The name to greet"),
      },
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `Hello, ${name}! Welcome to Stockroom's MCP server.` }],
    }),
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Return the current date and time, optionally in a given IANA timezone " +
        "(for example 'Asia/Karachi'). Defaults to UTC if no timezone is given.",
      inputSchema: {
        timezone: z
          .string()
          .optional()
          .describe("IANA timezone name, e.g. 'Asia/Karachi'. Defaults to UTC."),
      },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      try {
        const formatted = new Intl.DateTimeFormat("en-US", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone: tz,
        }).format(new Date());
        return { content: [{ type: "text", text: `${formatted} (${tz})` }] };
      } catch {
        return {
          content: [
            { type: "text", text: `Unknown timezone "${tz}". Use an IANA name, e.g. "Asia/Karachi".` },
          ],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "list_notes",
    {
      description:
        "List existing notes, newest first, with a short text preview of each. " +
        "Use get_note afterward for a note's full text.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe("Max notes to return (1-100). Defaults to 20."),
      },
      outputSchema: {
        notes: z.array(NoteSchema),
        count: z.number().int(),
        skipped: z.number().int(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ limit }) => {
      const env = currentEnv();
      // Each key is read and validated independently, so one corrupted or
      // wrongly-shaped record can only be skipped — it can never throw and
      // take down the whole listing.
      const { notes, skipped } = await listValidNotes(env, limit);

      let text: string;
      if (notes.length === 0) {
        text =
          skipped === 0
            ? "No notes yet. Use create_note to add one."
            : `No readable notes found. ${skipped} corrupted or invalid note(s) were skipped. ` +
              "You can use delete_note to remove corrupted records.";
      } else {
        text =
          `${notes.length} note(s):\n` +
          notes.map((note) => `- ${note.id}: ${preview(note.text)}`).join("\n");
        if (skipped > 0) {
          text += `\n(${skipped} note(s) could not be read and were skipped.)`;
        }
      }

      return {
        content: [{ type: "text", text }],
        structuredContent: { notes, count: notes.length, skipped },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      description:
        "Get a note's full text by its ID. If you don't already have the ID, call " +
        "list_notes first.",
      inputSchema: {
        id: z.string().min(1).describe("The note's ID, as returned by list_notes or create_note."),
      },
      outputSchema: noteFields,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ id }) => {
      const env = currentEnv();
      const result = await readNote(env, noteKey(id));
      switch (result.status) {
        case "missing":
          return {
            isError: true,
            content: [
              { type: "text", text: `No note found with ID "${id}". Use list_notes to see valid IDs.` },
            ],
          };
        case "invalid":
        case "shape-mismatch":
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Note "${id}" exists but its stored data is corrupted. Delete it with ` +
                  "delete_note and create a fresh one with create_note.",
              },
            ],
          };
        case "ok":
          return {
            content: [{ type: "text", text: result.note.text }],
            structuredContent: result.note,
          };
      }
    },
  );

  server.registerTool(
    "create_note",
    {
      description:
        "Create a new note with the given text. Returns the new note's ID, needed " +
        "for later calls to get_note or delete_note.",
      inputSchema: {
        text: z.string().min(1).max(2000).describe("The note's text, 1-2000 characters."),
      },
      outputSchema: noteFields,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ text }) => {
      const env = currentEnv();
      const note: Note = { id: crypto.randomUUID(), text, createdAt: new Date().toISOString() };
      await env.NOTES.put(noteKey(note.id), JSON.stringify(note));
      // See the comment on `handler.notify` near the bottom of this file for
      // what this notification does and does not reach.
      await handler.notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Created note ${note.id}.` }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      description:
        "Permanently delete a note by its ID. This cannot be undone. If you don't " +
        "already have the ID, call list_notes first.",
      inputSchema: {
        id: z.string().min(1).describe("The note's ID to delete."),
      },
      outputSchema: { id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id }) => {
      const env = currentEnv();
      const key = noteKey(id);
      // Plain text read, not "json": deletion only needs to know the key
      // exists, never its content, so a corrupted note can still be deleted
      // instead of this check itself throwing on invalid JSON.
      const existing = await env.NOTES.get(key);
      if (existing === null) {
        return {
          isError: true,
          content: [
            { type: "text", text: `No note found with ID "${id}". Use list_notes to see valid IDs.` },
          ],
        };
      }
      await env.NOTES.delete(key);
      await handler.notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id },
      };
    },
  );

  // --- Resources: each note, addressable as note://{id} ---
  //
  // Unlike the tools above, resources are picked by the host app or user,
  // not the model (book lesson 17.1 / this step's README). A note's text is
  // reference data someone might want to attach to a chat, which is exactly
  // what a resource is for.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // Lists every readable note as a resource. Reuses the same
      // validated-read path as list_notes, so a corrupted record is
      // skipped here too rather than breaking the whole listing.
      list: async () => {
        const env = currentEnv();
        const { notes } = await listValidNotes(env, 100);
        return {
          resources: notes.map((note) => ({
            uri: `note://${note.id}`,
            name: note.id,
            title: preview(note.text),
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Note",
      description: "A single note's full text, addressable as note://{id}.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const env = currentEnv();
      const id = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const result = await readNote(env, noteKey(id));
      if (result.status !== "ok") {
        // The MCP spec says servers SHOULD return an error for a resource
        // that doesn't exist — unlike a tool call, this is not an
        // isError-flagged success, it's a real protocol-level error.
        throw new ResourceNotFoundError(
          uri.href,
          `No note found with ID "${id}". Use list_notes or the note:// resource list to see valid IDs.`,
        );
      }
      return {
        contents: [{ uri: uri.href, mimeType: "text/plain", text: result.note.text }],
      };
    },
  );

  // --- Prompts: one ready-made template, picked by the user ---
  //
  // Notes have no structured "tag" field (step 2 never added one), so this
  // prompt doesn't filter anything itself — it just tells the model to use
  // the existing tools and scope its own reading to a tag mentioned in the
  // notes' text. That's intentional: a prompt is a message template, not a
  // place to add new server logic.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize notes",
      description:
        "Ask the model to summarize your notes, optionally scoped to notes mentioning a tag.",
      argsSchema: z.object({
        tag: z
          .string()
          .optional()
          .describe("Only summarize notes whose text mentions this tag or topic."),
      }),
    },
    ({ tag }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: tag
              ? `Use the list_notes and get_note tools to read all my notes, then write a ` +
                `short summary of only the notes that mention "${tag}".`
              : "Use the list_notes and get_note tools to read all my notes, then write a " +
                "short summary of them.",
          },
        },
      ],
    }),
  );

  return server;
}

// Created once, at module level. createMcpHandler's default route is "/mcp",
// matching this step's required endpoint.
//
// `handler.notify.resourcesChanged()` (called from create_note/delete_note
// above) only reaches a client that currently has an open
// subscriptions/listen stream against THIS SAME handler instance — it is not
// a durable, cross-copy broadcast. Cloudflare can run many copies of this
// Worker, each with its own `handler`, and a notification never crosses
// between them; a client connected to a different copy, or one with no open
// stream at all, never sees it. That is fine for this step: nothing here
// depends on the notification arriving. A client that misses it simply sees
// the current notes the next time it calls resources/list or a notes tool —
// correctness never relies on the push succeeding, only on resources/list
// always reflecting KV, which it does on every call.
const handler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return envStorage.run(env, () => handler(request, env, ctx));
  },
};
