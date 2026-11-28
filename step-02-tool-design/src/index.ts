import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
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

// Called fresh for every request by createMcpHandler. Nothing created here
// may be kept outside this function, because no session is kept between
// requests on this stateless transport (MCP spec 2026-07-28). Notes themselves
// live in Workers KV (env.NOTES), never in memory here, because Cloudflare may
// run many copies of this Worker and none of them share module-level state.
function createServer() {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "0.1.0" });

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
      const listed = await env.NOTES.list({ prefix: "note:", limit });
      // Each key is read and validated independently, so one corrupted or
      // wrongly-shaped record can only be skipped — it can never throw and
      // take down the whole listing (Promise.all would otherwise reject on
      // the first readNote() that threw).
      const results = await Promise.all(listed.keys.map((k) => readNote(env, k.name)));
      const notes = results
        .filter((r): r is { status: "ok"; note: Note } => r.status === "ok")
        .map((r) => r.note);
      const skipped = results.length - notes.length;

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
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id },
      };
    },
  );

  return server;
}

// Created once, at module level. createMcpHandler's default route is "/mcp",
// matching this step's required endpoint.
const handler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return envStorage.run(env, () => handler(request, env, ctx));
  },
};
