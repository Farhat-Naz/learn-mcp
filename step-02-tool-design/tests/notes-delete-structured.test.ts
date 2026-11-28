import { describe, expect, it } from "vitest";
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
  const client = new Client({ name: "notes-delete-structured-test-client", version: "0.0.0" });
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

describe("delete_note structured content", () => {
  it("returns both the human-readable confirmation and structuredContent.id on success", async () => {
    const client = await connectedClient();

    const created = await client.callTool({
      name: "create_note",
      arguments: { text: "Note to be deleted" },
    });
    const { id } = created.structuredContent as { id: string };

    const deleted = await client.callTool({ name: "delete_note", arguments: { id } });

    expect(deleted.isError).toBeFalsy();
    expect(textOf(deleted)).toBe(`Deleted note ${id}.`);
    expect(deleted.structuredContent).toEqual({ id });

    await client.close();
  });
});
