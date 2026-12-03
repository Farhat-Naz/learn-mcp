import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { resolveTenantContext } from "../src/tenant";
import {
  applyAuthSchema,
  getAuthenticatedSession,
  connectClientForSession,
} from "./helpers/authenticated-mcp-client";

// /mcp requires a real, signed-in OAuth session (Step 04). This test file's
// own isolated local D1 starts out unmigrated — same approach every other
// test file in this folder already uses for its own, separate local D1.
beforeAll(async () => {
  await applyAuthSchema(env);
});

function textOf(result: { content: unknown }): string {
  return (result.content as Array<{ type: string; text?: string }>)
    .map((block) => block.text ?? "")
    .join("");
}

describe("cross-user and cross-organization note isolation", () => {
  it("keeps one user's notes completely inaccessible to a different user in a different organization", async () => {
    // Two independent real sign-ups, each through the real OAuth/sign-up
    // chain (tests/helpers/authenticated-mcp-client.ts's getAuthenticatedSession),
    // each with its own real personal organization created by the real
    // production hook (src/auth.ts's ensurePersonalOrganization) — not
    // mocked, not reused, not the same identity. getAuthenticatedSession and
    // connectClientForSession together are exactly how connectedAuthenticatedClient()
    // itself is implemented (tests/helpers/authenticated-mcp-client.ts);
    // using them split here, instead of the single convenience wrapper, is
    // the only way this test can also assert the distinct user/org ids
    // below — connectedAuthenticatedClient() returns only a connected
    // Client, with no way to recover the identity behind it.
    const sessionA = await getAuthenticatedSession(env);
    const sessionB = await getAuthenticatedSession(env);

    expect(sessionA.userId).not.toBe(sessionB.userId);

    const membershipA = await resolveTenantContext(env, sessionA.userId);
    const membershipB = await resolveTenantContext(env, sessionB.userId);
    expect(membershipA).not.toBeNull();
    expect(membershipB).not.toBeNull();
    expect(membershipA!.orgId).not.toBe(membershipB!.orgId);

    const clientA = await connectClientForSession(env, sessionA, {
      clientName: "tenant-isolation-user-a",
    });
    const clientB = await connectClientForSession(env, sessionB, {
      clientName: "tenant-isolation-user-b",
    });

    try {
      // --- 1. User A creates a note, and can read it back ---
      const created = await clientA.callTool({
        name: "create_note",
        arguments: { text: "A's confidential note" },
      });
      expect(created.isError).toBeFalsy();
      const { id: noteIdA } = created.structuredContent as { id: string };
      expect(typeof noteIdA).toBe("string");
      expect(noteIdA.length).toBeGreaterThan(0);

      const readByA = await clientA.callTool({ name: "get_note", arguments: { id: noteIdA } });
      expect(readByA.isError).toBeFalsy();
      expect(textOf(readByA)).toBe("A's confidential note");

      // --- 2. User B cannot list A's note ---
      const listedByB = await clientB.callTool({ name: "list_notes", arguments: {} });
      expect(listedByB.isError).toBeFalsy();
      const listedStructured = listedByB.structuredContent as { notes: Array<{ id: string }> };
      expect(listedStructured.notes.some((n) => n.id === noteIdA)).toBe(false);

      // --- 3. User B cannot read A's note: an error, never the contents ---
      const readByB = await clientB.callTool({ name: "get_note", arguments: { id: noteIdA } });
      expect(readByB.isError).toBe(true);
      expect(textOf(readByB)).not.toBe("A's confidential note");

      // --- 4. User B cannot delete A's note ---
      const deleteByB = await clientB.callTool({
        name: "delete_note",
        arguments: { id: noteIdA },
      });
      expect(deleteByB.isError).toBe(true);

      // --- 5. Resource isolation: same not-found convention already used
      // in tests/notes-resources-and-prompts.test.ts for a missing id,
      // since the server deliberately can't distinguish "exists for
      // someone else" from "doesn't exist" without revealing cross-user
      // information. ---
      const resourcesByB = await clientB.listResources();
      expect(resourcesByB.resources.some((r) => r.uri === `note://${noteIdA}`)).toBe(false);

      await expect(clientB.readResource({ uri: `note://${noteIdA}` })).rejects.toThrow();

      // --- 6. A remains unaffected by everything B just attempted ---
      const readByAAgain = await clientA.callTool({ name: "get_note", arguments: { id: noteIdA } });
      expect(readByAAgain.isError).toBeFalsy();
      expect(textOf(readByAAgain)).toBe("A's confidential note");
    } finally {
      // Each wrapped separately so a close() failure can never mask an
      // assertion failure from the try block above, and one client's close
      // failing can't skip closing the other.
      try {
        await clientA.close();
      } catch {
        // Cleanup-only failure; the real result is whatever the test body
        // above already decided.
      }
      try {
        await clientB.close();
      } catch {
        // Same as above.
      }
    }
  });
});
