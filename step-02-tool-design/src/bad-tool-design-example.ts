// TEACHING EXAMPLE ONLY — deliberately badly designed tools, for comparison
// against the four well-designed notes tools in src/index.ts.
//
// These are registered on a throwaway McpServer created only in this file.
// Nothing here is imported by src/index.ts, so none of this ever reaches the
// real server — see tool-design-comparison.md for the point-by-point
// comparison this file is meant to support.

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const badExampleServer = new McpServer({ name: "bad-example-only", version: "0.0.0" });

// Problem 1: one mega-tool mixing read AND write (including a destructive
// delete) behind a free-text "action" string, no description at all, and
// every field optional — so a typo'd action silently falls through instead
// of failing with a clear schema error. The build-mcp-server skill's own
// Directory review rules call this out explicitly: read and write operations
// must be separate tools, never combined behind a mode flag.
badExampleServer.registerTool(
  "note",
  {
    // No `description` at all. The model has nothing to read before deciding
    // whether "note" is the right tool for "delete my note about Ali."
    inputSchema: {
      action: z.string().optional(), // should be a closed enum, at minimum — but even an
      // enum wouldn't fix mixing read/write/delete in one tool
      id: z.string().optional(), // required for get/delete, ignored for create/list —
      // the schema can't express that distinction, so bad calls aren't caught early
      text: z.string().optional(), // required for create, meaningless everywhere else,
      // and completely unbounded (no .min()/.max(), unlike create_note's 1-2000 limit)
      limit: z.string().optional(), // a *count*, typed as a free string — "ten" would
      // pass validation just as "10" would
    },
  },
  async ({ action, id, text, limit }) => {
    if (action === "create") {
      // ... pretend to create ...
    } else if (action === "delete") {
      // A DESTRUCTIVE action, indistinguishable from "get" or "list" at the
      // schema/annotation level — there is no destructiveHint here, and
      // there couldn't sensibly be one, since this tool is sometimes
      // destructive and sometimes not depending on a string the model typed.
    } else if (action === "get") {
      void id;
    } else if (action === "list") {
      void limit;
    }
    // A bare "ok" with no ID, no note text, nothing the model can reference
    // in a follow-up call — contrast with create_note returning the new ID.
    return { content: [{ type: "text", text: "ok" }] };
  },
);

// Problem 2: two near-duplicate tools with overlapping purpose and no
// disambiguating text. A model asked to "get a note" has no signal for
// which of these to call — contrast with get_note's real description,
// which explicitly says "If you don't already have the ID, call list_notes
// first," ruling out confusion with any sibling tool.
badExampleServer.registerTool(
  "fetch_note",
  { description: "Gets a note.", inputSchema: { id: z.string() } },
  async ({ id }) => ({ content: [{ type: "text", text: `fetched ${id}` }] }),
);

badExampleServer.registerTool(
  "get_info",
  { description: "Gets information.", inputSchema: { key: z.string() } },
  async ({ key }) => ({ content: [{ type: "text", text: `info for ${key}` }] }),
);

// Problem 3: a meaningless catch-all name, a one-word description that says
// nothing about notes at all, and an input schema that accepts literally
// anything — z.any() provides zero schema-level protection, unlike every
// field in the real notes tools (z.string().min(1).max(2000), etc.).
badExampleServer.registerTool(
  "data",
  { description: "Handles data.", inputSchema: { info: z.any() } },
  async ({ info }) => ({ content: [{ type: "text", text: JSON.stringify(info) }] }),
);

// Exported only so this file has a reason to exist as a module; nothing
// outside this file ever imports or calls this.
export { badExampleServer };
