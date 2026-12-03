// Step 7, prompt 7 — the parts of the cross-tenant isolation suite that need
// only Workers KV (no Neon). tests/notes-tenant-isolation.test.ts already
// proves that company B can't read, list, or delete company A's notes by
// guessing a real note ID; this file covers two angles that one doesn't:
// (1) a DESTRUCTIVE cross-tenant attempt (delete_note) actually leaves the
// victim's data untouched, not just denied, and (2) the settings cache
// under tenantKey(ctx, "settings") never serves one company's cached value
// to another, proven by seeding both companies' cache entries directly and
// confirming each company's own call returns only its own entry.
import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { resolveTenantContext, tenantKey, type TenantContext } from "../../src/tenant";
import { getAuthenticatedSession, connectClientForSession, applyAuthSchema } from "../helpers/authenticated-mcp-client";

beforeAll(async () => {
  await applyAuthSchema(env);
});

interface Company {
  session: Awaited<ReturnType<typeof getAuthenticatedSession>>;
  orgId: string;
}

async function company(): Promise<Company> {
  const session = await getAuthenticatedSession(env);
  const membership = await resolveTenantContext(env, session.userId);
  if (!membership) throw new Error("Test setup failed: no resolvable membership.");
  return { session, orgId: membership.orgId };
}

function structured<T>(result: { structuredContent?: unknown }): T {
  return result.structuredContent as T;
}

describe("a destructive cross-tenant attempt leaves the victim's data untouched", () => {
  it("company A's delete_note on company B's real note ID fails, and B's note still exists afterward", async () => {
    const a = await company();
    const b = await company();
    const clientA = await connectClientForSession(env, a.session, { clientName: "tenancy-kv-delete-attacker" });
    const clientB = await connectClientForSession(env, b.session, { clientName: "tenancy-kv-delete-victim" });

    try {
      const created = await clientB.callTool({ name: "create_note", arguments: { text: "B's note" } });
      expect(created.isError).toBeFalsy();
      const { id: noteIdB } = structured<{ id: string }>(created);

      const deleteByA = await clientA.callTool({ name: "delete_note", arguments: { id: noteIdB } });
      expect(deleteByA.isError).toBe(true);

      const readByB = await clientB.callTool({ name: "get_note", arguments: { id: noteIdB } });
      expect(readByB.isError).toBeFalsy();
      expect((readByB.content as { text?: string }[])[0]?.text).toBe("B's note");
    } finally {
      await clientA.close();
      await clientB.close();
    }
  });
});

describe("the settings cache (tenantKey(ctx, \"settings\")) never crosses companies", () => {
  it("each company's get_company_settings returns only its own seeded cache entry, never the other's", async () => {
    const a = await company();
    const b = await company();

    const settingsA = { currency: "PKR", fiscalYearStart: "2026-07-01", salesThreshold: 1111 };
    const settingsB = { currency: "JPY", fiscalYearStart: "2026-04-01", salesThreshold: 2222 };
    await env.NOTES.put(tenantKey({ orgId: a.orgId } as TenantContext, "settings"), JSON.stringify(settingsA));
    await env.NOTES.put(tenantKey({ orgId: b.orgId } as TenantContext, "settings"), JSON.stringify(settingsB));

    const clientA = await connectClientForSession(env, a.session, { clientName: "tenancy-kv-settings-a" });
    const clientB = await connectClientForSession(env, b.session, { clientName: "tenancy-kv-settings-b" });

    try {
      const resultA = await clientA.callTool({ name: "get_company_settings", arguments: {} });
      const resultB = await clientB.callTool({ name: "get_company_settings", arguments: {} });

      expect(resultA.isError).toBeFalsy();
      expect(resultB.isError).toBeFalsy();
      expect(structured(resultA)).toEqual(settingsA);
      expect(structured(resultB)).toEqual(settingsB);
    } finally {
      await clientA.close();
      await clientB.close();
    }
  });

  it("an injected organizationId in the tool call can't redirect which company's cache entry is read", async () => {
    const a = await company();
    const b = await company();

    const settingsA = { currency: "AUD", fiscalYearStart: "2026-01-01", salesThreshold: 0 };
    const settingsB = { currency: "GBP", fiscalYearStart: "2026-10-01", salesThreshold: 9999 };
    // A's own entry is seeded too so this call hits cache (not Neon,
    // unreachable in this environment) regardless of which company the
    // injected field tries to redirect it to.
    await env.NOTES.put(tenantKey({ orgId: a.orgId } as TenantContext, "settings"), JSON.stringify(settingsA));
    await env.NOTES.put(tenantKey({ orgId: b.orgId } as TenantContext, "settings"), JSON.stringify(settingsB));

    const clientA = await connectClientForSession(env, a.session, { clientName: "tenancy-kv-settings-inject" });
    try {
      const result = await clientA.callTool({
        name: "get_company_settings",
        // get_company_settings's inputSchema is {} — this field doesn't
        // exist on it at all, simulating a client that tries to smuggle one
        // past validation anyway.
        arguments: { organizationId: b.orgId } as Record<string, unknown>,
      });
      expect(result.isError).toBeFalsy();
      expect(structured(result)).toEqual(settingsA);
      expect(structured(result)).not.toEqual(settingsB);
    } finally {
      await clientA.close();
    }
  });
});
