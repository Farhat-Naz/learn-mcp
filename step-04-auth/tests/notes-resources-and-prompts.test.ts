import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { applyAuthSchema, connectedAuthenticatedClient } from "./helpers/authenticated-mcp-client";

// /mcp now requires a real, signed-in OAuth session (Step 04). This test
// file's own isolated local D1 starts out unmigrated, so the Better Auth
// schema is applied once before any test runs — same approach the other
// migrated test files already use for their own, separate local D1
// instances.
beforeAll(async () => {
  await applyAuthSchema(env);
});

async function connectedClient() {
  // Genuinely authenticated: a real signed-in user, a real OAuth token
  // exchange, and a real requireMcpAuth check on every call below — not a
  // mock and not a bypass.
  return connectedAuthenticatedClient(env, { clientName: "resources-prompts-test-client" });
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
