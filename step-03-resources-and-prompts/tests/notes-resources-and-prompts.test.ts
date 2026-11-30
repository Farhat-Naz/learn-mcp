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
  const client = new Client({ name: "resources-prompts-test-client", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://local.test/mcp"), {
    fetch: inProcessFetch,
  });
  await client.connect(transport);
  return client;
}

async function clearAllNotes() {
  const listed = await env.NOTES.list({ prefix: "note:" });
  await Promise.all(listed.keys.map((k) => env.NOTES.delete(k.name)));
}

describe("note:// resources", () => {
  it("lists a created note and reads its text by URI", async () => {
    await clearAllNotes();
    const client = await connectedClient();

    const created = await client.callTool({
      name: "create_note",
      arguments: { text: "Called Ali at Karachi Foods, wants a price list on Friday." },
    });
    const { id } = created.structuredContent as { id: string };

    const { resources } = await client.listResources();
    expect(resources.some((r) => r.uri === `note://${id}`)).toBe(true);

    const read = await client.readResource({ uri: `note://${id}` });
    const text = read.contents
      .map((c) => ("text" in c ? c.text : ""))
      .join("");
    expect(text).toBe("Called Ali at Karachi Foods, wants a price list on Friday.");

    await client.close();
  });

  it("rejects reading a note:// URI that doesn't exist, instead of returning something", async () => {
    await clearAllNotes();
    const client = await connectedClient();

    await expect(
      client.readResource({ uri: "note://does-not-exist" }),
    ).rejects.toThrow();

    await client.close();
  });
});

describe("summarize_notes prompt", () => {
  it("is discoverable via listPrompts with its tag argument", async () => {
    const client = await connectedClient();

    const { prompts } = await client.listPrompts();
    const summarize = prompts.find((p) => p.name === "summarize_notes");

    expect(summarize).toBeDefined();
    expect(summarize?.arguments?.some((a) => a.name === "tag" && a.required !== true)).toBe(
      true,
    );

    await client.close();
  });

  it("produces a general summary message with no tag argument", async () => {
    const client = await connectedClient();

    const result = await client.getPrompt({ name: "summarize_notes" });
    const text = result.messages[0]?.content;
    const messageText = text && "text" in text ? text.text : "";

    expect(messageText).toContain("list_notes");
    expect(messageText).toContain("get_note");
    expect(messageText).not.toContain("mention");

    await client.close();
  });

  it("scopes the message to the given tag", async () => {
    const client = await connectedClient();

    const result = await client.getPrompt({
      name: "summarize_notes",
      arguments: { tag: "urgent" },
    });
    const content = result.messages[0]?.content;
    const messageText = content && "text" in content ? content.text : "";

    expect(messageText).toContain("urgent");

    await client.close();
  });
});
