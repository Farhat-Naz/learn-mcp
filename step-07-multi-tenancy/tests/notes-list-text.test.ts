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
// tests/notes-delete-structured.test.ts and the helper's own tests use for
// their own, separate local D1 instances.
beforeAll(async () => {
  await applyAuthSchema(env);
});

// Matches the production key format in src/index.ts's noteKey() exactly —
// not re-derived or guessed, since a mismatch here would just make this
// file's own fixtures invisible to the scoped tools, the same way the old
// global "note:" keys were.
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

// Clears only the given user's own scoped prefix — never a bare "note:"
// prefix that could reach another user's or another test's data.
async function clearAllNotes(orgId: string, userId: string): Promise<void> {
  const prefix = `org:${orgId}:user:${userId}:note:`;
  const listed = await env.NOTES.list({ prefix });
  await Promise.all(listed.keys.map((k) => env.NOTES.delete(k.name)));
}

function textOf(result: { content: unknown }): string {
  return (result.content as Array<{ type: string; text?: string }>)
    .map((block) => block.text ?? "")
    .join("");
}

describe("list_notes text for zero readable notes", () => {
  it('says "No notes yet." when there are no notes at all (skipped = 0)', async () => {
    const { session, orgId } = await authenticatedScope();
    // Defensive, not strictly required: a freshly signed-up user's own
    // scoped prefix is already empty, but clearing it explicitly keeps this
    // test's intent (zero notes) true by construction, not by assumption.
    await clearAllNotes(orgId, session.userId);
    const client = await connectClientForSession(env, session, {
      clientName: "notes-list-text-test-client",
    });

    const result = await client.callTool({ name: "list_notes", arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe("No notes yet. Use create_note to add one.");
    const structured = result.structuredContent as { notes: unknown[]; count: number; skipped: number };
    expect(structured).toEqual({ notes: [], count: 0, skipped: 0 });

    await client.close();
  });

  it('says "No readable notes found." with the skipped count when every note is corrupted', async () => {
    const { session, orgId } = await authenticatedScope();
    await clearAllNotes(orgId, session.userId);
    await env.NOTES.put(noteKey(orgId, session.userId, "only-bad-1"), "not valid json{{{");
    await env.NOTES.put(
      noteKey(orgId, session.userId, "only-bad-2"),
      JSON.stringify({ unrelated: "value" }),
    );
    const client = await connectClientForSession(env, session, {
      clientName: "notes-list-text-test-client",
    });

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
