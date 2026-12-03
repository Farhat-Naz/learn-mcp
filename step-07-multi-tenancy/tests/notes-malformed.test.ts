import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { resolveTenantContext } from "../src/tenant";
import {
  applyAuthSchema,
  getAuthenticatedSession,
  connectClientForSession,
  type AuthenticatedSession,
} from "./helpers/authenticated-mcp-client";

// /mcp now requires a real, signed-in OAuth session (Step 04). This test
// file's own isolated local D1 starts out unmigrated, so the Better Auth
// schema is applied once before any test runs — same approach
// tests/notes-delete-structured.test.ts and tests/notes-list-text.test.ts
// already use for their own, separate local D1 instances.
beforeAll(async () => {
  await applyAuthSchema(env);
});

// Matches the production key format in src/index.ts's noteKey() exactly —
// not re-derived or guessed, since a mismatch here would just make these
// fixtures invisible to the scoped tools, the same way the old global
// "note:" keys were.
function noteKey(orgId: string, userId: string, id: string): string {
  return `org:${orgId}:user:${userId}:note:${id}`;
}

// Signs up one real, unique user (via the real OAuth/sign-up chain) and
// resolves its real organization membership from D1 — the same
// resolveTenantContext production code itself uses, not a re-implementation.
// Fails the test setup clearly (not silently) if membership can't be
// resolved, since every fixture and assertion below depends on it.
async function authenticatedScope(): Promise<{ session: AuthenticatedSession; orgId: string }> {
  const session = await getAuthenticatedSession(env);
  const membership = await resolveTenantContext(env, session.userId);
  if (!membership) {
    throw new Error(
      `Test setup failed: signed-up user ${session.userId} has no resolvable organization membership.`,
    );
  }
  return { session, orgId: membership.orgId };
}

function textOf(result: { content: unknown }): string {
  return (result.content as Array<{ type: string; text?: string }>)
    .map((block) => block.text ?? "")
    .join("");
}

describe("notes tools handle malformed KV records safely", () => {
  it("get_note returns a recoverable error for invalid JSON, instead of throwing", async () => {
    const { session, orgId } = await authenticatedScope();
    await env.NOTES.put(noteKey(orgId, session.userId, "bad-json"), "this is not valid json{{{");
    const client = await connectClientForSession(env, session, {
      clientName: "notes-malformed-test-client",
    });

    const result = await client.callTool({ name: "get_note", arguments: { id: "bad-json" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("corrupted");
    await client.close();
  });

  it("get_note returns a recoverable error for valid JSON with the wrong shape", async () => {
    const { session, orgId } = await authenticatedScope();
    await env.NOTES.put(
      noteKey(orgId, session.userId, "wrong-shape"),
      JSON.stringify({ unrelated: "value" }),
    );
    const client = await connectClientForSession(env, session, {
      clientName: "notes-malformed-test-client",
    });

    const result = await client.callTool({ name: "get_note", arguments: { id: "wrong-shape" } });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("corrupted");
    await client.close();
  });

  it("list_notes skips bad records instead of crashing, and reports how many were skipped", async () => {
    const { session, orgId } = await authenticatedScope();
    await env.NOTES.put(
      noteKey(orgId, session.userId, "good-1"),
      JSON.stringify({
        id: "good-1",
        text: "A real note",
        createdAt: new Date().toISOString(),
      }),
    );
    await env.NOTES.put(noteKey(orgId, session.userId, "bad-json-2"), "not valid json{{{");
    await env.NOTES.put(
      noteKey(orgId, session.userId, "wrong-shape-2"),
      JSON.stringify({ unrelated: "value" }),
    );
    const client = await connectClientForSession(env, session, {
      clientName: "notes-malformed-test-client",
    });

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
    const { session, orgId } = await authenticatedScope();
    await env.NOTES.put(noteKey(orgId, session.userId, "deletable-bad-json"), "not valid json{{{");
    const client = await connectClientForSession(env, session, {
      clientName: "notes-malformed-test-client",
    });

    const result = await client.callTool({
      name: "delete_note",
      arguments: { id: "deletable-bad-json" },
    });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("Deleted note deletable-bad-json");
    await client.close();
  });
});
