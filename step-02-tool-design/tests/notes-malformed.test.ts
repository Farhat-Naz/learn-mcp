import { describe, expect, it } from "vitest";
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import worker from "../src/index";

// Same in-process wiring as tests/greet.concurrency.test.ts: routes the MCP
// client straight into our Worker's own fetch handler, no real network socket.
const inProcessFetch: typeof fetch = async (input, init) => {
  const request = input instanceof Request ? input : new Request(input, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
};

async function connectedClient() {
  const client = new Client({ name: "notes-malformed-test-client", version: "0.0.0" });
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

describe("notes tools handle malformed KV records safely", () => {
  it("get_note returns a recoverable error for invalid JSON, instead of throwing", async () => {
    await env.NOTES.put("note:bad-json", "this is not valid json{{{");
    const client = await connectedClient();

    const result = await client.callTool({ name: "get_note", arguments: { id: "bad-json" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("corrupted");
    await client.close();
  });

  it("get_note returns a recoverable error for valid JSON with the wrong shape", async () => {
    await env.NOTES.put("note:wrong-shape", JSON.stringify({ unrelated: "value" }));
    const client = await connectedClient();

    const result = await client.callTool({ name: "get_note", arguments: { id: "wrong-shape" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("corrupted");
    await client.close();
  });

  it("list_notes skips bad records instead of crashing, and reports how many were skipped", async () => {
    await env.NOTES.put("note:good-1", JSON.stringify({
      id: "good-1",
      text: "A real note",
      createdAt: new Date().toISOString(),
    }));
    await env.NOTES.put("note:bad-json-2", "not valid json{{{");
    await env.NOTES.put("note:wrong-shape-2", JSON.stringify({ unrelated: "value" }));
    const client = await connectedClient();

    const result = await client.callTool({ name: "list_notes", arguments: {} });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      notes: Array<{ id: string }>;
      count: number;
      skipped: number;
    };
    expect(structured.notes.some((n) => n.id === "good-1")).toBe(true);
    expect(structured.notes.every((n) => n.id !== "bad-json-2" && n.id !== "wrong-shape-2")).toBe(
      true,
    );
    expect(structured.skipped).toBeGreaterThanOrEqual(2);
    expect(textOf(result)).toContain("could not be read and were skipped");
    await client.close();
  });

  it("delete_note can still delete a note whose stored value is corrupted", async () => {
    await env.NOTES.put("note:deletable-bad-json", "not valid json{{{");
    const client = await connectedClient();

    const result = await client.callTool({
      name: "delete_note",
      arguments: { id: "deletable-bad-json" },
    });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("Deleted note deletable-bad-json");
    await client.close();
  });
});
