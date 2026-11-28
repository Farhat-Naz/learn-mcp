import { describe, expect, it, beforeEach } from "vitest";
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import worker from "../src/index";

// Same in-process wiring as the other test files in this folder.
const inProcessFetch: typeof fetch = async (input, init) => {
  const request = input instanceof Request ? input : new Request(input, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
};

async function connectedClient() {
  const client = new Client({ name: "notes-list-text-test-client", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://local.test/mcp"), {
    fetch: inProcessFetch,
  });
  await client.connect(transport);
  return client;
}

function textOf(result: { content: unknown }): string {
  return (result.content as Array<{ type: string; text?: string }>)
    .map((block) => block.text ?? "")
    .join("");
}

// Guarantees an empty "note:" prefix before each test, regardless of whatever
// isolation the test runner gives between files — explicit, not assumed.
async function clearAllNotes() {
  const listed = await env.NOTES.list({ prefix: "note:" });
  await Promise.all(listed.keys.map((k) => env.NOTES.delete(k.name)));
}

describe("list_notes text for zero readable notes", () => {
  beforeEach(async () => {
    await clearAllNotes();
  });

  it('says "No notes yet." when there are no notes at all (skipped = 0)', async () => {
    const client = await connectedClient();

    const result = await client.callTool({ name: "list_notes", arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe("No notes yet. Use create_note to add one.");
    const structured = result.structuredContent as { notes: unknown[]; count: number; skipped: number };
    expect(structured).toEqual({ notes: [], count: 0, skipped: 0 });

    await client.close();
  });

  it('says "No readable notes found." with the skipped count when every note is corrupted', async () => {
    await env.NOTES.put("note:only-bad-1", "not valid json{{{");
    await env.NOTES.put("note:only-bad-2", JSON.stringify({ unrelated: "value" }));
    const client = await connectedClient();

    const result = await client.callTool({ name: "list_notes", arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(
      "No readable notes found. 2 corrupted or invalid note(s) were skipped. " +
        "You can use delete_note to remove corrupted records.",
    );
    const structured = result.structuredContent as { notes: unknown[]; count: number; skipped: number };
    expect(structured).toEqual({ notes: [], count: 0, skipped: 2 });

    await client.close();
  });
});
