import { describe, expect, it, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { createAuth, switchActiveOrganization } from "../src/auth";
import { resolveTenantContext, tenantKey, type TenantContext } from "../src/tenant";
import {
  applyAuthSchema,
  getAuthenticatedSession,
  connectClientForSession,
  type AuthenticatedSession,
} from "./helpers/authenticated-mcp-client";

// list_my_companies, invite_member and remove_member (src/company.ts) only
// ever touch D1 (Better Auth's own tables) and Workers KV — both are real,
// local Miniflare bindings under @cloudflare/vitest-plugin, so every test in
// this file EXCEPT the "get_company_settings / update_company_settings"
// describe block at the bottom runs with no real Neon connection at all.
// Those two tools are the only ones here that read/write app.company_settings,
// which only exists on a real Neon branch — see that block's own comment for
// exactly which of its own tests still don't need one.
beforeAll(async () => {
  await applyAuthSchema(env);
});

interface UserRow {
  id: string;
  name: string;
  email: string;
}

async function findUserRow(userId: string): Promise<UserRow> {
  const context = await createAuth(env).$context;
  const user = await context.adapter.findOne<UserRow>({
    model: "user",
    where: [{ field: "id", value: userId }],
  });
  if (!user) throw new Error(`Test setup failed: no user row for ${userId}.`);
  return user;
}

interface AuthenticatedAdmin {
  session: AuthenticatedSession;
  orgId: string;
  email: string;
}

// Signs up a real user (real personal organization, real admin membership,
// via the real production hook — nothing mocked) and resolves its real
// membership, exactly like list-company-members.test.ts's own helper of the
// same name.
async function authenticatedAdmin(): Promise<AuthenticatedAdmin> {
  const session = await getAuthenticatedSession(env);
  const membership = await resolveTenantContext(env, session.userId);
  if (!membership) {
    throw new Error(`Test setup failed: user ${session.userId} has no resolvable membership.`);
  }
  expect(membership.role).toBe("admin");
  const user = await findUserRow(session.userId);
  return { session, orgId: membership.orgId, email: user.email };
}

function structured<T>(result: { structuredContent?: unknown }): T {
  return result.structuredContent as T;
}

describe("list_my_companies", () => {
  it("lists the caller's sole company, marked active", async () => {
    const admin = await authenticatedAdmin();
    const client = await connectClientForSession(env, admin.session, { clientName: "list-my-companies-sole" });

    try {
      const result = await client.callTool({ name: "list_my_companies", arguments: {} });
      expect(result.isError).toBeFalsy();
      const { companies } = structured<{ companies: { orgId: string; role: string; active: boolean }[] }>(result);
      expect(companies).toEqual([{ orgId: admin.orgId, name: expect.any(String), role: "admin", active: true }]);
    } finally {
      await client.close();
    }
  });

  it("marks no company active while ambiguous, and exactly one after an explicit switch", async () => {
    const admin1 = await authenticatedAdmin();
    const admin2 = await authenticatedAdmin();

    const client2 = await connectClientForSession(env, admin2.session, { clientName: "list-my-companies-inviter" });
    try {
      const invite = await client2.callTool({
        name: "invite_member",
        arguments: { email: admin1.email, role: "member" },
      });
      expect(invite.isError).toBeFalsy();
    } finally {
      await client2.close();
    }

    const auth = createAuth(env);
    const client1 = await connectClientForSession(env, admin1.session, { clientName: "list-my-companies-invitee" });
    try {
      // Genuinely ambiguous right after the invite: admin1 now has 2
      // memberships and this test's own auth helper never fires
      // production's real session-create hook, so no company is recorded
      // as active yet — matching resolveTenantContext's own fail-closed
      // behavior for exactly this state (tests/tenant-context.test.ts).
      // Nothing here is a bug to work around: it's the real reason prompt
      // 5 exists — the user must pick one explicitly via /switch-company.
      const ambiguous = await client1.callTool({ name: "list_my_companies", arguments: {} });
      expect(ambiguous.isError).toBeFalsy();
      const ambiguousCompanies = structured<{ companies: { orgId: string; active: boolean }[] }>(
        ambiguous,
      ).companies;
      expect(ambiguousCompanies).toHaveLength(2);
      expect(ambiguousCompanies.every((c) => c.active === false)).toBe(true);

      await switchActiveOrganization(auth, admin1.session.userId, admin1.orgId);
      const resolved = await client1.callTool({ name: "list_my_companies", arguments: {} });
      const resolvedCompanies = structured<{ companies: { orgId: string; role: string; active: boolean }[] }>(
        resolved,
      ).companies;
      expect(resolvedCompanies.find((c) => c.orgId === admin1.orgId)).toMatchObject({
        role: "admin",
        active: true,
      });
      expect(resolvedCompanies.find((c) => c.orgId === admin2.orgId)).toMatchObject({
        role: "member",
        active: false,
      });
    } finally {
      await client1.close();
    }
  });

  it("returns an empty list, not an error, for a user removed from their only company", async () => {
    const admin = await authenticatedAdmin();
    const context = await createAuth(env).$context;
    await context.adapter.delete({ model: "member", where: [{ field: "userId", value: admin.session.userId }] });

    const client = await connectClientForSession(env, admin.session, { clientName: "list-my-companies-orphan" });
    try {
      const result = await client.callTool({ name: "list_my_companies", arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(structured<{ companies: unknown[] }>(result).companies).toEqual([]);
    } finally {
      await client.close();
    }
  });
});

describe("invite_member", () => {
  it("lets an admin invite an existing account", async () => {
    const admin = await authenticatedAdmin();
    const invitee = await getAuthenticatedSession(env);
    const invitedUser = await findUserRow(invitee.userId);

    const client = await connectClientForSession(env, admin.session, { clientName: "invite-member-admin" });
    try {
      const result = await client.callTool({
        name: "invite_member",
        arguments: { email: invitedUser.email, role: "member" },
      });
      expect(result.isError).toBeFalsy();
      expect(structured(result)).toEqual({ userId: invitee.userId, email: invitedUser.email, role: "member" });

      const context = await createAuth(env).$context;
      const membership = await context.adapter.findOne({
        model: "member",
        where: [
          { field: "userId", value: invitee.userId },
          { field: "organizationId", value: admin.orgId },
        ],
      });
      expect(membership).not.toBeNull();
    } finally {
      await client.close();
    }
  });

  it("denies a non-admin caller", async () => {
    const admin = await authenticatedAdmin();
    const memberSession = await getAuthenticatedSession(env);
    const context = await createAuth(env).$context;
    await context.adapter.update({
      model: "member",
      where: [{ field: "userId", value: memberSession.userId }],
      update: { organizationId: admin.orgId, role: "member" },
    });

    const invitee = await getAuthenticatedSession(env);
    const invitedUser = await findUserRow(invitee.userId);
    const client = await connectClientForSession(env, memberSession, { clientName: "invite-member-non-admin" });
    try {
      const result = await client.callTool({
        name: "invite_member",
        arguments: { email: invitedUser.email },
      });
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("fails clearly when the email has no account", async () => {
    const admin = await authenticatedAdmin();
    const client = await connectClientForSession(env, admin.session, { clientName: "invite-member-no-account" });
    try {
      const result = await client.callTool({
        name: "invite_member",
        arguments: { email: "nobody-with-this-email@example.com" },
      });
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("fails clearly when the email is already a member", async () => {
    const admin = await authenticatedAdmin();
    const client = await connectClientForSession(env, admin.session, { clientName: "invite-member-already" });
    try {
      const result = await client.callTool({ name: "invite_member", arguments: { email: admin.email } });
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
    }
  });
});

describe("remove_member", () => {
  it("lets an admin remove a member, who loses access on their very next call", async () => {
    const admin = await authenticatedAdmin();
    const memberSession = await getAuthenticatedSession(env);
    const memberUser = await findUserRow(memberSession.userId);
    const context = await createAuth(env).$context;
    await context.adapter.update({
      model: "member",
      where: [{ field: "userId", value: memberSession.userId }],
      update: { organizationId: admin.orgId, role: "member" },
    });

    // The removed member's own client, connected BEFORE removal, carrying
    // the same already-issued token they'd still be using afterward — the
    // scenario book lesson 20.14 and this step's README both ask to prove,
    // same pattern as list-company-members.test.ts's "demoted" test.
    const memberClient = await connectClientForSession(env, memberSession, { clientName: "remove-member-victim" });
    const adminClient = await connectClientForSession(env, admin.session, { clientName: "remove-member-admin" });

    try {
      const before = await memberClient.callTool({ name: "list_my_companies", arguments: {} });
      expect(before.isError).toBeFalsy();
      expect(structured<{ companies: unknown[] }>(before).companies).toHaveLength(1);

      const removal = await adminClient.callTool({ name: "remove_member", arguments: { email: memberUser.email } });
      expect(removal.isError).toBeFalsy();
      expect(structured(removal)).toEqual({ userId: memberSession.userId, email: memberUser.email });

      // Confirmed two ways: list_my_companies (no scope needed) now reports
      // zero companies, and resolveTenantContext — what every scoped tool
      // actually gates on — now fails closed for this exact session.
      const after = await memberClient.callTool({ name: "list_my_companies", arguments: {} });
      expect(after.isError).toBeFalsy();
      expect(structured<{ companies: unknown[] }>(after).companies).toEqual([]);
      expect(await resolveTenantContext(env, memberSession.userId)).toBeNull();
    } finally {
      await memberClient.close();
      await adminClient.close();
    }
  });

  it("denies a non-admin caller", async () => {
    const admin = await authenticatedAdmin();
    const memberSession = await getAuthenticatedSession(env);
    const context = await createAuth(env).$context;
    await context.adapter.update({
      model: "member",
      where: [{ field: "userId", value: memberSession.userId }],
      update: { organizationId: admin.orgId, role: "member" },
    });

    const client = await connectClientForSession(env, memberSession, { clientName: "remove-member-non-admin" });
    try {
      const result = await client.callTool({ name: "remove_member", arguments: { email: admin.email } });
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("fails clearly when the email is not a member of the caller's company", async () => {
    const admin = await authenticatedAdmin();
    const outsider = await getAuthenticatedSession(env);
    const outsiderUser = await findUserRow(outsider.userId);

    const client = await connectClientForSession(env, admin.session, { clientName: "remove-member-not-a-member" });
    try {
      const result = await client.callTool({ name: "remove_member", arguments: { email: outsiderUser.email } });
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("fails clearly when the email has no account", async () => {
    const admin = await authenticatedAdmin();
    const client = await connectClientForSession(env, admin.session, { clientName: "remove-member-no-account" });
    try {
      const result = await client.callTool({
        name: "remove_member",
        arguments: { email: "nobody-with-this-email@example.com" },
      });
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
    }
  });
});

describe("switching companies (switchActiveOrganization + resolveTenantContext)", () => {
  it("takes effect on the very next tool call over the SAME connection — no new token needed", async () => {
    const admin1 = await authenticatedAdmin();
    const admin2 = await authenticatedAdmin();
    const auth = createAuth(env);
    const context = await auth.$context;

    const client = await connectClientForSession(env, admin1.session, { clientName: "switch-company-same-conn" });
    try {
      // Checked BEFORE the second membership exists: admin1 still has
      // exactly one membership here, so this resolves unambiguously via
      // resolveTenantContext's legacy-fallback path even with no active
      // company column set (this test's own auth helper never fires
      // production's real session-create hook — see the top-of-file
      // comment).
      const before = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(before.isError).toBeFalsy();
      expect(structured<{ count: number }>(before).count).toBe(1); // still org1, admin1 alone

      await context.adapter.create({
        model: "member",
        data: { organizationId: admin2.orgId, userId: admin1.session.userId, role: "member", createdAt: new Date() },
      });

      await switchActiveOrganization(auth, admin1.session.userId, admin2.orgId);

      // Same client, same already-issued bearer token, no reconnect at all:
      // list_company_members now denies, because admin1's role in org2 is
      // "member", not "admin" — proof the switch is read live per call, not
      // baked into the token or cached anywhere.
      const afterSwitch = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(afterSwitch.isError).toBe(true);

      await switchActiveOrganization(auth, admin1.session.userId, admin1.orgId);
      const afterSwitchBack = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(afterSwitchBack.isError).toBeFalsy();
      expect(structured<{ count: number }>(afterSwitchBack).count).toBe(1);
    } finally {
      await client.close();
    }
  });

  it("refuses to switch into a company the user is not a member of", async () => {
    const admin1 = await authenticatedAdmin();
    const admin2 = await authenticatedAdmin();
    const auth = createAuth(env);

    await expect(switchActiveOrganization(auth, admin1.session.userId, admin2.orgId)).rejects.toThrow(
      /not a member/,
    );
  });
});

// get_company_settings and update_company_settings (src/company.ts) are the
// only two tools in this file that read or write app.company_settings in
// Neon, via forTenantRouted — everything else above runs against D1/KV
// only. Of the tests below, only the ones explicitly marked "(no Neon
// needed)" actually avoid a real Neon connection; the rest require one and
// are expected to fail or hang against this step's current .dev.vars
// placeholder DATABASE_URL (see NOTES.md / the report after this task).
describe("get_company_settings / update_company_settings", () => {
  it("(no Neon needed) returns a cached value straight from KV, without touching Neon", async () => {
    const admin = await authenticatedAdmin();
    const cacheKey = tenantKey({ orgId: admin.orgId } as TenantContext, "settings");
    const seeded = { currency: "PKR", fiscalYearStart: "2026-07-01", salesThreshold: 5000 };
    await env.NOTES.put(cacheKey, JSON.stringify(seeded));

    const client = await connectClientForSession(env, admin.session, { clientName: "get-settings-cache-hit" });
    try {
      const result = await client.callTool({ name: "get_company_settings", arguments: {} });
      expect(result.isError).toBeFalsy();
      // Neon's defaults (USD / 2026-01-01 / 0) are different from every
      // field seeded above — if this matches `seeded` exactly, the cache
      // was genuinely what answered the call, not a database default.
      expect(structured(result)).toEqual(seeded);
    } finally {
      await client.close();
    }
  });

  it("(no Neon needed) denies update_company_settings to a non-admin before ever reaching Neon", async () => {
    const admin = await authenticatedAdmin();
    const memberSession = await getAuthenticatedSession(env);
    const context = await createAuth(env).$context;
    await context.adapter.update({
      model: "member",
      where: [{ field: "userId", value: memberSession.userId }],
      update: { organizationId: admin.orgId, role: "member" },
    });

    const client = await connectClientForSession(env, memberSession, { clientName: "update-settings-non-admin" });
    try {
      const result = await client.callTool({
        name: "update_company_settings",
        arguments: { currency: "EUR" },
      });
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("(no Neon needed) rejects a call with no fields to update before ever reaching Neon", async () => {
    const admin = await authenticatedAdmin();
    const client = await connectClientForSession(env, admin.session, { clientName: "update-settings-empty" });
    try {
      const result = await client.callTool({ name: "update_company_settings", arguments: {} });
      expect(result.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("creates default settings on first read, then an admin update is reflected and the cache is cleared", async () => {
    const admin = await authenticatedAdmin();
    const client = await connectClientForSession(env, admin.session, { clientName: "settings-round-trip" });
    try {
      const initial = await client.callTool({ name: "get_company_settings", arguments: {} });
      expect(initial.isError).toBeFalsy();
      expect(structured(initial)).toEqual({ currency: "USD", fiscalYearStart: "2026-01-01", salesThreshold: 0 });

      const update = await client.callTool({
        name: "update_company_settings",
        arguments: { currency: "EUR", salesThreshold: 1000 },
      });
      expect(update.isError).toBeFalsy();
      expect(structured(update)).toEqual({ currency: "EUR", fiscalYearStart: "2026-01-01", salesThreshold: 1000 });

      const cacheKey = tenantKey({ orgId: admin.orgId } as TenantContext, "settings");
      expect(await env.NOTES.get(cacheKey)).toBeNull();

      const after = await client.callTool({ name: "get_company_settings", arguments: {} });
      expect(structured(after)).toEqual({ currency: "EUR", fiscalYearStart: "2026-01-01", salesThreshold: 1000 });
    } finally {
      await client.close();
    }
  });
});
