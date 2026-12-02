import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { applyAuthSchema, connectedAuthenticatedClient } from "./helpers/authenticated-mcp-client";

// /mcp now requires a real, signed-in OAuth session (Step 04). This test
// file's own isolated local D1 starts out unmigrated, so the Better Auth
// schema is applied once before any test runs — same approach
// tests/auth-routes.test.ts and tests/helpers/authenticated-mcp-client.ts
// already use for their own, separate local D1 instances.
beforeAll(async () => {
  await applyAuthSchema(env);
});

function textOf(result: { content: unknown }): string {
  return (result.content as Array<{ type: string; text?: string }>)
    .map((block) => block.text ?? "")
    .join("");
}

describe("delete_note structured content", () => {
  it("returns both the human-readable confirmation and structuredContent.id on success", async () => {
    // Genuinely authenticated: a real signed-in user, a real OAuth token
    // exchange, and a real requireMcpAuth check on every call below — not a
    // mock and not a bypass.
    const client = await connectedAuthenticatedClient(env, { clientName: "notes-delete-structured-test-client" });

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
